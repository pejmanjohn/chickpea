import { randomUUID } from 'node:crypto';
import * as v from 'valibot';

import { parseRuntimePlanV2, type RuntimePlanV2 } from '../agents/runtime-plan.ts';
import { parseTestTurnInitialData } from '../agents/test-turn.ts';
import type { TestRunStartRequest } from '../management/test-run-types.ts';
import type { LinkRequest } from '../sandbox/native/practice-worker.ts';
import type { PracticeModelProxy } from './practice-model-proxy.ts';
import { answerDigest } from './practice-read-history.ts';
import { linkedPracticeDriver } from './linked-practice-driver.ts';
import { NativePracticePort, type PracticeDriver, type PracticeJob, type PracticeRoute } from './native-practice-port.ts';
import { PracticeHosts } from './practice-hosts.ts';
import type { StateDb } from './state-db.ts';
import { TestRunLifecycle, type TestRunInstancePort, type TestRunLifecycleDependencies } from './test-run-lifecycle.ts';

type Choice = { kind: 'flue' } | { kind: 'managed' } | { kind: 'paired'; hostId: string };
type Backends = Pick<PracticeDriver, 'authorize' | 'creditBack' | 'waitUntil'> & {
  flue: TestRunInstancePort;
  engine: Omit<PracticeRoute, 'hostId'>;
  managed(request: LinkRequest): Promise<unknown>;
  managedModel?: PracticeModelProxy;
  removed?(job: PracticeJob): Promise<boolean>;
};

const StoredRoute = v.union([
  v.strictObject({ kind: v.literal('flue') }),
  v.strictObject({
    kind: v.picklist(['managed', 'paired']), hostId: v.string(), harness: v.string(),
    model: v.string(), fundingId: v.string(),
  }),
]);
type Route = v.InferOutput<typeof StoredRoute>;
type WorkerRoute = Exclude<Route, { kind: 'flue' }>;

function owner(plan: RuntimePlanV2) {
  if (!plan.installation || !plan.actorMembershipId) throw new Error('Practice owner unavailable.');
  return {
    installationId: plan.installation.installationId, workspaceId: plan.conversation.workspaceId,
    actorMembershipId: plan.actorMembershipId,
  };
}

/** Experimental coordinator. An explicit choice applies to one admission, never to its follow-ups. */
export class PracticePlacement {
  readonly lifecycle: TestRunLifecycle;
  readonly hosts: PracticeHosts;
  private readonly pending = new Map<string, Choice>();
  private readonly workers = new Map<string, NativePracticePort>();
  private readonly claimed = new Set<string>();
  private readonly now: () => number;

  constructor(
    private readonly db: StateDb,
    private readonly deps: Omit<TestRunLifecycleDependencies, 'port'>,
    private readonly backends: Backends,
  ) {
    this.now = deps.now ?? Date.now;
    this.hosts = new PracticeHosts(db, this.now);
    db.exec(`CREATE TABLE IF NOT EXISTS practice_routes (
      instanceId TEXT PRIMARY KEY, runId TEXT UNIQUE NOT NULL, route TEXT NOT NULL
    )`);
    this.lifecycle = new TestRunLifecycle({ ...deps, port: async () => this.port });
  }

  async start(request: TestRunStartRequest, choice: Choice = { kind: 'flue' }) {
    const { run } = request;
    if (this.deps.stores().testRuns.replay(run, this.now())) return this.lifecycle.start(request);
    if (this.pending.has(run.testRunId)) throw new Error('Practice admission already pending.');
    this.validate(choice, parseRuntimePlanV2(request.initialData.runtimePlan));
    this.pending.set(run.testRunId, { ...choice });
    try {
      return await this.lifecycle.start(request);
    } finally {
      this.pending.delete(run.testRunId);
    }
  }

  private validate(choice: Choice, plan: RuntimePlanV2) {
    if (choice.kind === 'flue') return;
    if (choice.kind === 'managed' && !this.backends.managedModel) throw new Error('Practice verification unavailable.');
    if (plan.model !== this.backends.engine.model) throw new Error('Practice model unavailable.');
    if (choice.kind === 'paired') this.hosts.requireAvailable(choice.hostId, owner(plan));
  }

  private reserve(instanceId: string, runId: string, plan: RuntimePlanV2): Route {
    const choice = this.pending.get(runId);
    if (!choice) throw new Error('Missing practice selection.');
    return this.db.transaction(() => {
      this.validate(choice, plan);
      const route: Route = choice.kind === 'flue' ? choice : {
        kind: choice.kind, ...this.backends.engine, hostId: choice.kind === 'paired' ? choice.hostId : randomUUID(),
      };
      if (route.kind === 'paired') this.hosts.reserve(route.hostId, owner(plan), instanceId);
      this.db.run('INSERT INTO practice_routes (instanceId, runId, route) VALUES (?, ?, ?)',
        instanceId, runId, JSON.stringify(route));
      return route;
    });
  }

  private route(instanceId: string) {
    const row = this.db.get('SELECT route FROM practice_routes WHERE instanceId = ?', instanceId);
    return row && v.parse(StoredRoute, JSON.parse(v.parse(v.string(), row.route)));
  }

  private backend(instanceId: string, route = this.route(instanceId)) {
    if (!route) throw new Error('Missing practice route.');
    return route.kind === 'flue' ? this.backends.flue : this.worker(instanceId, route);
  }

  private worker(instanceId: string, route: WorkerRoute) {
    const cached = this.workers.get(instanceId);
    if (cached) return cached;
    const { kind, ...pinned } = route;
    const { authorize, creditBack, waitUntil, managed, managedModel, removed } = this.backends;
    const active = () => kind === 'managed' ? !!managedModel : this.hosts.active(pinned.hostId, instanceId);
    const driver = linkedPracticeDriver(this.db, {
      route: pinned, creditBack, waitUntil,
      authorize: async (plan, memory) => active() && await authorize(plan, memory) && active(),
      exchange: kind === 'managed' ? managed : (message) => this.hosts.exchange(message),
      ...(kind === 'managed' && managedModel ? { managedModel } : {}),
      ...(removed ? { removed } : {}),
    });
    const port = new NativePracticePort(this.db, this.deps.stores().testRuns, driver, this.now);
    this.workers.set(instanceId, port);
    return port;
  }

  /** Run once on a replacement coordinator after surviving workers have had a chance to reconnect. */
  async recover() {
    this.hosts.prune();
    for (const { instanceId, submissionId, status } of this.deps.stores().testRuns.unerased()) {
      if (!submissionId || status !== 'running' || this.claimed.has(instanceId)) continue;
      const route = this.route(instanceId);
      if (!route || route.kind === 'flue') continue;
      if (route.kind === 'managed' && !this.backends.managedModel) continue;
      const port = this.worker(instanceId, route);
      const job = this.db.get('SELECT state, generation FROM native_practice_jobs WHERE submissionId = ?', submissionId);
      if ((job?.state === 'running' || job?.state === 'stopping') && route.kind === 'paired') {
        this.hosts.withdrawIfOffline(route.hostId, instanceId);
        if (!this.hosts.active(route.hostId, instanceId)) continue;
      }
      if (typeof job?.generation === 'number' && (job.state === 'running' || job.state === 'reserved')) {
        this.claimed.add(instanceId);
        try {
          await port.reattach(instanceId, submissionId, job.generation);
        } catch (error) {
          this.claimed.delete(instanceId);
          throw error;
        }
      }
    }
    return this.lifecycle.pass();
  }

  private readonly port: TestRunInstancePort = {
    dispatch: async (id, sent) => {
      const route = this.route(id) ?? this.reserve(id, sent.idempotencyKey, parseTestTurnInitialData(sent.initialData).runtimePlan);
      if (route.kind !== 'flue') this.claimed.add(id);
      return this.backend(id, route).dispatch(id, sent);
    },
    abort: async (id, mode) => {
      const route = this.route(id);
      if (route) await this.backend(id, route).abort(id, mode);
    },
    settlement: async (id, submission, plan, carried) => {
      const route = this.route(id);
      if ((route?.kind === 'paired' && !this.hosts.active(route.hostId, id)) ||
          (route?.kind === 'managed' && !this.backends.managedModel)) {
        return this.worker(id, route).withdraw(id, submission);
      }
      const result = await this.backend(id, route).settlement(id, submission, plan, carried);
      if (route?.kind === 'managed' && result.kind === 'answered') {
        const job = this.db.get('SELECT readHistory FROM native_practice_jobs WHERE submissionId = ?', submission);
        if (!answerDigest(job?.readHistory)) return this.worker(id, route).withdraw(id, submission);
        const metadata = this.backends.managedModel?.metadata(submission);
        if (metadata) return { ...result, metadata };
      }
      return result;
    },
    creditBack: async (submission, reason) => {
      const matches = this.deps.stores().testRuns.unerased().filter((row) => row.submissionId === submission);
      if (matches.length !== 1) throw new Error('Unknown practice credit.');
      await this.backend(matches[0]!.instanceId).creditBack(submission, reason);
    },
    erase: async (id) => {
      const route = this.route(id);
      if (!route) return;
      await this.backend(id, route).erase(id);
      this.db.transaction(() => {
        if (route.kind === 'paired') this.hosts.erase(route.hostId, id);
        this.db.run('DELETE FROM practice_routes WHERE instanceId = ?', id);
      });
      this.workers.delete(id);
      this.claimed.delete(id);
    },
  };
}
