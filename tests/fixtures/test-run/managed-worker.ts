import { DurableObject, type DurableObjectState } from 'cloudflare:workers';
import { runWithCloudflareContext } from '@flue/runtime/cloudflare/internal';

import { parseTestTurnInitialData } from '../../../src/agents/test-turn.ts';
import { TagStateStore } from '../../../src/cloudflare.ts';
import { objectInstallationEnv, requireInstallationScope } from '../../../src/config/installation-scope.ts';
import { getConfigStore, getIdentityStore, getMemoryStateStore, type PlatformEnv } from '../../../src/config/state-backend.ts';
import { tagStateStub } from '../../../src/config/state-rpc.ts';
import type { TestRunStartRequest } from '../../../src/management/test-run-types.ts';
import { installTestRunSchema, TestRunStoreLogic } from '../../../src/management/test-runs.ts';
import { DoSqlStateDb } from '../../../src/state/do-state-db.ts';
import { PracticeModelProxy, PracticeRequestLimitError } from '../../../src/state/practice-model-proxy.ts';
import type { PracticeJob } from '../../../src/state/native-practice-port.ts';
import { PracticePlacement } from '../../../src/state/practice-placement.ts';
import { testRunSettlement } from '../../../src/state/test-run-instance.ts';
import type { TestRunInstancePort, TestRunInstanceSettlement } from '../../../src/state/test-run-lifecycle.ts';
import { UsageStoreLogic } from '../../../src/usage/store.ts';
import { CODEX_CONTEXT_DIGEST, practiceAuthorized, privateQuestion } from '../../helpers/private-practice.ts';
import { createSlackOwner } from '../../helpers/slack-owner.ts';
import { AGENT, MCP_URL, MODEL, seedTestRunLane, SLACK_USER, WORKSPACE } from '../../helpers/test-run-lane.ts';

export class AccountsWithoutAlarms extends TagStateStore {
  override async alarm() {}
}

type Binding = { fetch(request: Request): Promise<Response> };
type Env = PlatformEnv & { WORKER: Binding; OBSERVER: Binding; PROVIDER: Binding; ALARM?: Binding; FLUE?: Binding };
type State = DurableObjectState & { waitUntil(work: Promise<void>): void };

const engine = { harness: 'codex', model: 'openai/gpt-5.4', fundingId: 'fixture-cloud' };
const noFlue = async (): Promise<never> => { throw new Error('Unexpected Flue dispatch.'); };

async function send(binding: Binding, path: string, body: unknown) {
  const response = await binding.fetch(new Request('https://fixture.invalid/' + path, {
    method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  }));
  if (response.status === 503) return undefined;
  if (!response.ok) throw new Error('Managed worker fixture failed.');
  return response.json();
}

function fluePort(env: Env, runs: TestRunStoreLogic): TestRunInstancePort {
  const flue = env.FLUE;
  if (!flue) return { dispatch: noFlue, abort: noFlue, erase: noFlue, settlement: noFlue, creditBack: noFlue };
  return {
    async dispatch(id, sent) {
      const { runtimePlan, memoryBlock } = parseTestTurnInitialData(sent.initialData);
      const submissionId = crypto.randomUUID();
      if (runtimePlan.model !== MODEL || !await practiceAuthorized(runtimePlan, memoryBlock, env) ||
          !runs.bindModelAccess(id, submissionId)?.runtimePlan) throw new Error('Pi turn not authorized.');
      if (await send(flue, 'dispatch', { id, submissionId, sent }) !== true) throw new Error('Missing Pi submission.');
      return { submissionId };
    },
    async settlement(id, submissionId) {
      const result = await send(flue, 'settlement', { id, submissionId }) as TestRunInstanceSettlement | { kind: 'aborted' };
      return result.kind === 'aborted' ? testRunSettlement({ outcome: 'aborted' }, submissionId, undefined) : result;
    },
    async abort(id, mode) {
      if (await send(flue, 'abort', { id, mode }) !== true) throw new Error('Missing Pi abort acknowledgement.');
    },
    async erase(id) {
      if (await send(flue, 'erase', { id }) !== true) throw new Error('Missing Pi erase acknowledgement.');
    },
    creditBack: noFlue,
  };
}

async function delayEof(response: Response, requestId: string, observer: Binding) {
  const bytes = new Uint8Array(await response.arrayBuffer());
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(bytes);
        return;
      }
      // With no read-ahead the next pull comes from the proxy after it processed the final event.
      await send(observer, 'eof', { requestId, bytes: bytes.length });
      controller.close();
    },
  }, { highWaterMark: 0 });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

class FixtureProxy extends PracticeModelProxy {
  refusedPermit?: number;

  override permit(job: PracticeJob, seq: number) {
    try {
      super.permit(job, seq);
    } catch (error) {
      if (error instanceof PracticeRequestLimitError) this.refusedPermit = seq;
      throw error;
    }
  }
}

export class ManagedPractice extends DurableObject<Env> {
  private readonly db: DoSqlStateDb;
  private readonly testRuns: TestRunStoreLogic;
  private readonly usage: UsageStoreLogic;
  private readonly placement: PracticePlacement;
  private readonly proxy: FixtureProxy;
  private readonly provider: Binding;
  private denied = false;
  private loseWrite?: string;

  constructor(ctx: State, bindings: Env) {
    const env = objectInstallationEnv(ctx, bindings);
    super(ctx, env);
    this.db = new DoSqlStateDb(ctx.storage);
    installTestRunSchema(this.db);
    this.usage = new UsageStoreLogic(this.db);
    this.testRuns = new TestRunStoreLogic(this.db, this.usage);
    const { installationId } = requireInstallationScope(env)!;
    const scoped = (binding: Binding): Binding => installationId.startsWith('inst_isolation-') ? {
      fetch(request) {
        request.headers.set('x-fixture-installation', installationId);
        return binding.fetch(request);
      },
    } : binding;
    const worker = scoped(env.WORKER);
    const observer = scoped(env.OBSERVER);
    this.provider = scoped(env.PROVIDER);
    this.proxy = new FixtureProxy(this.db, {
      usage: {
        getModelRequest: (id) => this.usage.getModelRequest(id),
        recordModelRequest: (record) => {
          if (this.loseWrite && record.attemptId?.endsWith(':' + this.loseWrite)) {
            delete this.loseWrite;
            throw new Error('Simulated usage write failure.');
          }
          return this.usage.recordModelRequest(record);
        },
      },
      testRuns: this.testRuns, installationId,
      codexContextDigest: CODEX_CONTEXT_DIGEST,
      idleMs: installationId === 'inst_stall' ? 2500 : 10_000,
      authorize: (plan) => practiceAuthorized(plan, undefined, env),
      waitUntil: (work) => ctx.waitUntil(work),
      snapshots: new Map([['gpt-5.4-2026-03-05', 'gpt-5.4']]),
      provider: async (requestId, wire, signal) => {
        const result = await this.provider.fetch(new Request('https://provider.invalid/v1/responses', {
          method: 'POST', body: wire, headers: { 'content-type': 'application/json', 'x-request-id': requestId },
          signal,
        }));
        return result.headers.has('x-fixture-delay-eof') ? delayEof(result, requestId, observer) : result;
      },
    });
    this.proxy.recover();
    this.placement = new PracticePlacement(this.db, {
      stores: () => ({ testRuns: this.testRuns, usage: this.usage }),
      platformEnv: env,
      armAlarm: async (at) => {
        if (!installationId.startsWith('inst_ready-') && installationId !== 'inst_independent') await ctx.storage.setAlarm(at);
      },
    }, {
      engine,
      flue: fluePort(env, this.testRuns),
      managed: (message) => send(worker, 'command', message),
      managedModel: this.proxy,
      removed: async (job) => {
        if (await send(observer, 'removed', job) !== true) return false;
        this.proxy.workerRemoved(job.submissionId);
        return true;
      },
      authorize: async (plan, memory) => {
        const allowed = await practiceAuthorized(plan, memory, env);
        if (!allowed) this.denied = true;
        return allowed;
      },
      async creditBack({ submissionId }, reason) {
        if (await send(observer, 'credit', { submissionId, reason }) !== true) throw new Error('Credit unavailable.');
      },
      waitUntil: (work) => ctx.waitUntil(work),
    });
    void ctx.blockConcurrencyWhile(() => this.inContext(() => this.placement.recover()));
  }

  private inContext<T>(fn: () => T) {
    return runWithCloudflareContext({ env: this.env, storage: this.ctx.storage }, fn);
  }

  private async setup() {
    const { installationId } = requireInstallationScope(this.env)!;
    const organizationId = 'org_' + installationId;
    const bound = await tagStateStub(this.env).bindInstallation({ installationId, organizationId });
    if (!bound.ok) throw new Error('Could not bind fixture installation.');
    const owner = await createSlackOwner(getIdentityStore(this.env), {
      teamId: WORKSPACE, userId: SLACK_USER, organizationId,
    });
    const actorMembershipId = owner.membership.id;
    const isolated = installationId.startsWith('inst_isolation-');
    const parts = await seedTestRunLane(actorMembershipId, this.env, isolated ? MCP_URL + '/' + installationId : MCP_URL);
    const withMemory = installationId.startsWith('inst_opening-');
    if (withMemory || isolated) {
      await getMemoryStateStore(this.env).putAgentMemory({
        agentId: AGENT.id, body: isolated ? 'Shipping desk ' + installationId : 'Order cut-off 137.\nCafé 語',
        expectedRevision: 0,
      }, 'system');
    }
    const prompt = installationId === 'inst_provider-check'
      ? 'When will order 42 ship? Look up order "42" once, then reply with only its ship date in YYYY-MM-DD format.'
      : withMemory ? '  When will order 42 ship? 🎈\r\nCafe\u0301  ' : 'When will order 42 ship?';
    const installation = { env: this.env, organizationId };
    // Only workerd owns the order account. The external Pi runner receives no connection grants.
    const pi = { actorMembershipId, parts: async () => ({ ...await parts(), connections: [] }) };
    const independent = installationId === 'inst_independent';
    const first = this.env.FLUE && await privateQuestion(installation, pi, MODEL,
      independent ? 'Remember order 17.' : 'Remember order 42.');
    const question = await privateQuestion(installation, { actorMembershipId, parts }, engine.model, prompt,
      independent ? undefined : first?.run.newPracticeId);
    const last = first && await privateQuestion(installation, pi, MODEL, 'What can I tell the customer?', first.run.newPracticeId);
    return { runtime: navigator.userAgent, installationId, question, first, last };
  }

  // Pi can settle before a native backend has ever created its job tables.
  private inspectRun(testRunId: string) {
    const row = this.testRuns.get(testRunId)!;
    const usage = this.usage.getOperation(row.usageOperationId);
    return {
      status: row.status, failure: row.failure, result: row.result, erasedAt: row.erasedAt,
      denied: this.denied,
      refusedPermit: this.proxy.refusedPermit,
      submissionId: row.submissionId, instanceId: row.instanceId,
      measurements: usage?.measurements,
    };
  }

  private inspect(testRunId: string) {
    const row = this.inspectRun(testRunId);
    return {
      ...row,
      attempts: row.submissionId ? this.proxy.report(row.submissionId) : [],
      routes: this.db.all('SELECT route FROM practice_routes').map(({ route }) => JSON.parse(String(route))),
      jobs: this.db.all("SELECT state, submissionId, expiresAt, json_extract(readHistory, '$.kind') AS proof FROM native_practice_jobs"),
      links: this.db.all('SELECT submissionId FROM native_practice_links'),
      reads: this.db.all('SELECT seq FROM native_practice_reads'),
      paired: this.db.all('SELECT 1 FROM practice_hosts'),
    };
  }

  async fetch(request: Request) {
    return this.inContext(async () => {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === '/setup') return Response.json(await this.setup());
      if (pathname === '/model') {
        const job = JSON.parse(request.headers.get('x-practice-job')!) as PracticeJob;
        return this.proxy.forward(job, Number(request.headers.get('x-practice-seq')), request);
      }
      if (pathname === '/restart') this.ctx.abort('Restart managed coordinator');
      if (pathname === '/alarm' || pathname === '/disarm') {
        if (pathname === '/disarm') await this.ctx.storage.deleteAlarm();
        return Response.json(await this.ctx.storage.getAlarm());
      }
      if (pathname === '/lose-write') {
        this.loseWrite = searchParams.get('seq')!;
        return Response.json(true);
      }
      if (pathname === '/start' || (this.env.FLUE && pathname === '/pi')) {
        const question = await request.json() as TestRunStartRequest;
        return Response.json(await this.placement.start(question, pathname === '/pi' ? undefined : { kind: 'managed' }));
      }
      if (pathname === '/disable') {
        const config = getConfigStore(this.env);
        const agent = await config.getAgent(AGENT.id);
        return Response.json((await config.updateAgent(agent.id, { enabled: false }, agent.revision, 'system')).enabled);
      }
      const id = searchParams.get('id')!;
      if (pathname === '/run') return Response.json(this.inspectRun(id));
      if (pathname === '/cancel-pi') {
        await this.placement.lifecycle.pass('cancel');
        return Response.json(this.inspectRun(id));
      }
      if (pathname === '/change-memory') {
        await getMemoryStateStore(this.env).putAgentMemory({
          agentId: AGENT.id, body: 'Use the revised shipping policy.', expectedRevision: 0,
        }, 'system');
        return Response.json(true);
      }
      if (pathname === '/change-answer') {
        const changed = this.db.run(`UPDATE native_practice_jobs SET answer = json_set(answer, '$.reply', 'Wednesday.')
          WHERE runId = ? AND state = 'ready'`, id);
        return Response.json(changed.changes);
      }
      if (pathname === '/cancel') await this.placement.lifecycle.pass('cancel');
      if (pathname === '/reconcile') {
        const seq = Number(searchParams.get('seq'));
        const attempt = this.inspect(id).attempts.find((item) => item.seq === seq);
        if (!attempt?.claimedAt) throw new Error('Missing provider request.');
        const receipt = await this.provider.fetch(new Request('https://provider.invalid/receipt', {
          headers: { 'x-request-id': attempt.requestId },
        }));
        if (receipt.ok) await this.proxy.observe(attempt.requestId, receipt);
      }
      if (pathname === '/pass') await this.placement.lifecycle.pass();
      return Response.json(this.inspect(id));
    });
  }

  override async alarm() {
    await this.inContext(() => this.placement.lifecycle.pass());
    const due = this.placement.lifecycle.nextDueAt();
    if (due !== undefined) await this.ctx.storage.setAlarm(due);
    if (this.env.ALARM) {
      await send(this.env.ALARM, 'alarm', {
        installationId: requireInstallationScope(this.env)!.installationId,
        pending: this.testRuns.hasUnerased(),
      });
    }
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
