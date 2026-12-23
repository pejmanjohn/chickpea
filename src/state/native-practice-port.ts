import { createHash, randomUUID } from 'node:crypto';
import * as v from 'valibot';

import { practiceSession, runNativePracticeTurn, type PracticeAccess, type PrivateTurn } from '../agents/native-practice.ts';
import { parseRuntimePlanV2, type RuntimePlanV2 } from '../agents/runtime-plan.ts';
import { parseTestTurnInitialData } from '../agents/test-turn.ts';
import type { CreditBackReason } from '../config/platform-funding.ts';
import type { TestRunRow } from '../management/test-run-types.ts';
import { liveTestRun, type TestRunStoreLogic } from '../management/test-runs.ts';
import type { StateDb } from './state-db.ts';
import type { TestRunDispatch, TestRunInstancePort, TestRunInstanceSettlement, TestRunStepMode } from './test-run-lifecycle.ts';

export interface PracticeRoute {
  readonly hostId: string;
  readonly harness: string;
  readonly model: string;
  readonly fundingId: string;
}

export interface PracticeJob extends PracticeRoute {
  readonly instanceId: string;
  readonly submissionId: string;
  readonly generation: number;
  readonly expiresAt: number;
}

export interface PracticeDriver {
  readonly route: PracticeRoute;
  managedModel?: {
    sealAnswer(job: PracticeJob, answer: string): string;
    matchesReadyAnswer(job: PracticeJob, answer: string): boolean;
  };
  authorize(plan: RuntimePlanV2, memoryBlock?: string): Promise<boolean>;
  execute(job: PracticeJob, turn: PrivateTurn, mayRequest: () => Promise<boolean>): Promise<string>;
  connection?: {
    attach(job: PracticeJob, signal: AbortSignal, current: () => boolean): Promise<void>;
    resume(job: PracticeJob, access: PracticeAccess, mayRequest: () => Promise<boolean>): Promise<{ text: string; earlier: string[] }>;
  };
  /** Revoke the job and confirm exit, including when a previous stop lost its receipt. */
  endExecution(job: PracticeJob): Promise<boolean>;
  erase(job: PracticeJob): Promise<void>;
  /** The funding service deduplicates by submission ID, even after a lost acknowledgement. */
  creditBack(job: PracticeJob, reason: CreditBackReason): Promise<void>;
  waitUntil(work: Promise<void>): void;
}

const StoredJob = v.object({
  generation: v.number(), expiresAt: v.number(),
  instanceId: v.string(), submissionId: v.pipe(v.string(), v.uuid()), runId: v.string(),
  hostId: v.string(), harness: v.string(), model: v.string(), fundingId: v.string(),
  digest: v.string(), state: v.picklist(['reserved', 'running', 'stopping', 'stopped', 'ready']),
  abortReason: v.nullable(v.picklist(['cancelled', 'deadline'])), credited: v.picklist([0, 1]), answer: v.nullable(v.string()),
});
type StoredJob = v.InferOutput<typeof StoredJob>;

const Answer = v.strictObject({
  reply: v.pipe(v.string(), v.minLength(1)),
  replyTruncated: v.exactOptional(v.literal(true)),
  read: v.array(v.string()),
  steps: v.array(v.strictObject({
    kind: v.literal('tool'), service: v.exactOptional(v.string()), tool: v.string(),
    outcome: v.picklist(['ok', 'refused', 'failed']),
  })),
  moreSteps: v.exactOptional(v.number()),
});

function matches(stored: string | null, plan: RuntimePlanV2): boolean {
  return stored !== null && JSON.stringify(parseRuntimePlanV2(JSON.parse(stored))) === JSON.stringify(plan);
}

function creditReason(job: StoredJob, row: TestRunRow | undefined): CreditBackReason | undefined {
  if (row?.status !== 'failed' || row.instanceId !== job.instanceId || row.submissionId !== job.submissionId) return;
  // Retention clears the result, including creditedBack, even while host cleanup is pending.
  const textCleared = row.result === null && row.question === null && row.questionDigest === null;
  if (!row.result?.creditedBack && !textCleared) return;
  if (row.failure === 'deadline') return 'timeout';
  if (row.failure === 'failed') return 'evicted';
}

/** Offline only. The journal and the practice store share one installation transaction. */
export class NativePracticePort implements TestRunInstancePort {
  constructor(
    private readonly db: StateDb,
    private readonly runs: TestRunStoreLogic,
    private readonly driver: PracticeDriver,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS native_practice_jobs (
      instanceId TEXT PRIMARY KEY, submissionId TEXT UNIQUE NOT NULL, runId TEXT UNIQUE NOT NULL,
      hostId TEXT NOT NULL, harness TEXT NOT NULL, model TEXT NOT NULL, fundingId TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 1, expiresAt INTEGER NOT NULL,
      digest TEXT NOT NULL, state TEXT NOT NULL, abortReason TEXT,
      credited INTEGER NOT NULL DEFAULT 0, answer TEXT,
      CHECK ((state = 'ready') = (answer IS NOT NULL))
    )`);
    const columns = db.all('PRAGMA table_info(native_practice_jobs)').map((column) => column.name);
    if (!columns.includes('generation')) db.exec('ALTER TABLE native_practice_jobs ADD COLUMN generation INTEGER NOT NULL DEFAULT 1');
    if (!columns.includes('expiresAt')) db.exec('ALTER TABLE native_practice_jobs ADD COLUMN expiresAt INTEGER NOT NULL DEFAULT 0');
    if (!columns.includes('requestDigest')) db.exec('ALTER TABLE native_practice_jobs ADD COLUMN requestDigest TEXT');
    if (!columns.includes('readHistory')) db.exec('ALTER TABLE native_practice_jobs ADD COLUMN readHistory TEXT');
  }

  private job(instanceId: string): StoredJob | undefined {
    const row = this.db.get('SELECT * FROM native_practice_jobs WHERE instanceId = ?', instanceId);
    if (!row) return undefined;
    const job = v.parse(StoredJob, row);
    const { hostId, harness, model, fundingId } = this.driver.route;
    if (job.hostId !== hostId || job.harness !== harness || job.model !== model || job.fundingId !== fundingId) {
      throw new Error('Practice execution route changed.');
    }
    return job;
  }

  async dispatch(instanceId: string, dispatch: TestRunDispatch) {
    const runId = dispatch.idempotencyKey;
    const data = parseTestTurnInitialData(dispatch.initialData);
    const digest = createHash('sha256').update(JSON.stringify([dispatch.message, data])).digest('hex');
    const { job, launch } = this.db.transaction(() => {
      const run = this.runs.get(runId);
      const { hostId, harness, model, fundingId } = this.driver.route;
      if (!run || !liveTestRun(run) || run.instanceId !== instanceId || !matches(run.planJson, data.runtimePlan) ||
          data.runtimePlan.model !== model || !fundingId || !hostId || !harness) {
        throw new Error('Practice dispatch does not match admission.');
      }
      const existing = this.job(instanceId);
      if (existing) {
        if (existing.runId !== runId || existing.digest !== digest || run.submissionId !== existing.submissionId) {
          throw new Error('Conflicting practice dispatch.');
        }
        return { job: existing, launch: false };
      }
      if (run.submissionId !== null) throw new Error('Practice submission already bound.');
      const submissionId = randomUUID();
      this.db.run(`INSERT INTO native_practice_jobs
        (instanceId, submissionId, runId, hostId, harness, model, fundingId, digest, state, expiresAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?)`,
      instanceId, submissionId, runId, hostId, harness, model, fundingId, digest, this.now() + 90_000);
      this.runs.recordSubmission(runId, submissionId);
      const job = this.job(instanceId);
      if (!job || this.runs.get(runId)?.submissionId !== submissionId) throw new Error('Practice reservation failed.');
      return { job, launch: true };
    });
    if (launch) this.driver.waitUntil(this.execute(job, dispatch, data.runtimePlan, data.memoryBlock));
    return { submissionId: job.submissionId };
  }

  private current(job: StoredJob, state: StoredJob['state'], plan: RuntimePlanV2): boolean {
    const row = this.runs.get(job.runId);
    const held = this.job(job.instanceId);
    return held?.submissionId === job.submissionId && held.generation === job.generation && held.state === state &&
      row?.status === 'running' && row.instanceId === job.instanceId &&
      row.submissionId === job.submissionId && matches(row.planJson, plan);
  }

  /** Take over an existing connection once. An attachment never dispatches a new turn. */
  async reattach(instanceId: string, submissionId: string, previousGeneration: number) {
    if (!this.driver.connection) throw new Error('This practice driver cannot reattach.');
    const job = this.job(instanceId);
    if (!job || job.submissionId !== submissionId) throw new Error('Unknown practice submission.');
    if (job.generation !== previousGeneration) return false;
    if (job.state === 'reserved') {
      this.revoke(job, this.now() >= job.expiresAt ? 'deadline' : null);
      return false;
    }
    if (job.state !== 'running') return false;
    const stored = this.runs.get(job.runId)?.planJson;
    if (!stored) throw new Error('Practice plan unavailable.');
    const plan = parseRuntimePlanV2(JSON.parse(stored));
    const claimed = this.db.run(`UPDATE native_practice_jobs SET generation = generation + 1
      WHERE submissionId = ? AND generation = ? AND state = 'running'`, submissionId, previousGeneration);
    if (!claimed.changes) return false;
    const claimedJob = { ...job, generation: previousGeneration + 1 };
    if (this.now() >= job.expiresAt) {
      this.revoke(claimedJob, 'deadline');
      return false;
    }
    this.driver.waitUntil(this.execute(claimedJob, this.driver.connection, plan));
    return true;
  }

  private async execute(job: StoredJob, source: TestRunDispatch | NonNullable<PracticeDriver['connection']>,
    plan: RuntimePlanV2, memoryBlock?: string) {
    const signal = AbortSignal.timeout(Math.max(0, job.expiresAt - this.now()));
    let phase: 'reserved' | 'running' = 'attach' in source ? 'running' : 'reserved';
    const authorize = async () => await this.driver.authorize(plan, memoryBlock) &&
      !signal.aborted && this.now() < job.expiresAt && this.current(job, phase, plan);
    const endExecution = async () => this.current(job, 'running', plan) && this.driver.endExecution(job);
    try {
      if ('attach' in source) await source.attach(job, signal, () => this.current(job, 'running', plan));
      const result = 'attach' in source ? await practiceSession(plan, signal, authorize,
        (access) => source.resume(job, access, authorize), endExecution) : await runNativePracticeTurn(job.instanceId, source, {
        authorize,
        execute: (turn) => {
          signal.throwIfAborted();
          this.db.transaction(() => {
            if (!this.current(job, 'reserved', plan)) throw new Error('Practice launch revoked.');
            this.db.run("UPDATE native_practice_jobs SET state = 'running' WHERE submissionId = ?", job.submissionId);
          });
          phase = 'running';
          return this.driver.execute(job, turn, authorize);
        },
        endExecution,
      }, signal);
      if (result.kind === 'answered') {
        const answer = v.parse(Answer, {
          reply: result.reply, read: result.read,
          steps: result.steps.map(({ kind, service, tool, outcome }) => ({ kind, ...(service ? { service } : {}), tool, outcome })),
          ...(result.replyTruncated ? { replyTruncated: true } : {}),
          ...(result.moreSteps ? { moreSteps: result.moreSteps } : {}),
        });
        const saved = this.db.transaction(() => {
          if (!this.current(job, 'running', plan)) return false;
          const serialized = JSON.stringify(answer);
          const proof = this.driver.managedModel?.sealAnswer(job, serialized) ?? null;
          this.db.run("UPDATE native_practice_jobs SET state = 'ready', answer = ?, readHistory = ? WHERE submissionId = ?",
            serialized, proof, job.submissionId);
          return true;
        });
        if (saved) return;
      }
    } catch {
      // A failed turn can still have a live process. Only a confirmed stop permits cleanup.
    }
    await this.stop(job, signal.aborted || this.now() >= job.expiresAt ? 'deadline' : null);
  }

  /** Only a confirmed host death permits stopping a running job without an explicit abort. */
  async recover(instanceId: string, submissionId: string) {
    const job = this.job(instanceId);
    if (!job || job.submissionId !== submissionId) throw new Error('Unknown practice submission.');
    if (job.state !== 'ready' && job.state !== 'stopped') await this.stop(job, null);
  }

  async abort(instanceId: string, mode: TestRunStepMode = 'due') {
    const job = this.job(instanceId);
    if (job) await this.stop(job, mode === 'cancel' ? 'cancelled' : 'deadline');
  }

  /** Discard even a sealed answer. Credit and release the turn before the original host confirms cleanup. */
  async withdraw(instanceId: string, submissionId: string): Promise<TestRunInstanceSettlement> {
    const job = this.job(instanceId);
    if (!job || job.submissionId !== submissionId) throw new Error('Unknown practice submission.');
    const revoked = this.revoke(job, null);
    return revoked ? this.failure(revoked) : { kind: 'unsettled' };
  }

  private revoke(job: StoredJob, reason: StoredJob['abortReason']) {
    const held = this.db.get(`UPDATE native_practice_jobs SET
      state = CASE WHEN state IN ('running', 'stopping') THEN 'stopping' ELSE 'stopped' END,
      abortReason = coalesce(abortReason, ?), answer = NULL WHERE submissionId = ? AND generation = ? RETURNING *`,
    reason, job.submissionId, job.generation);
    return held && v.parse(StoredJob, held);
  }

  private async stop(job: StoredJob, reason: StoredJob['abortReason']) {
    const held = this.revoke(job, reason);
    if (held?.state === 'stopping') await this.confirmStop(job);
  }

  private async confirmStop(job: StoredJob) {
    if (!await this.driver.endExecution(job)) return false;
    return this.db.run(`UPDATE native_practice_jobs SET state = 'stopped'
      WHERE submissionId = ? AND generation = ? AND state = 'stopping'`, job.submissionId, job.generation).changes === 1;
  }

  async settlement(instanceId: string, submissionId: string, plan: unknown): Promise<TestRunInstanceSettlement> {
    const job = this.job(instanceId);
    if (!job) return { kind: 'not_found' };
    if (job.submissionId !== submissionId) throw new Error('Unknown practice submission.');
    // Expiry ends the turn. Erasure still needs independent confirmation of exit.
    if (this.now() >= job.expiresAt) {
      if (job.state === 'stopping') return this.failure(job);
      if (job.state === 'running' || job.state === 'reserved') {
        const expired = this.revoke(job, 'deadline');
        return expired ? this.failure(expired) : { kind: 'unsettled' };
      }
    }
    if (job.state === 'reserved' || job.state === 'running') return { kind: 'unsettled' };
    if (job.state === 'stopping' && !await this.confirmStop(job)) return { kind: 'unsettled' };
    if (job.state === 'ready' && job.answer !== null && plan) {
      const frozen = parseRuntimePlanV2(plan);
      if (await this.driver.authorize(frozen) && this.current(job, 'ready', frozen) &&
          (!this.driver.managedModel || this.driver.managedModel.matchesReadyAnswer(job, job.answer))) {
        return { kind: 'answered', ...v.parse(Answer, JSON.parse(job.answer)) };
      }
    }
    return this.failure(job);
  }

  private failure(job: StoredJob): TestRunInstanceSettlement {
    if (job.abortReason === 'cancelled') return { kind: 'failed', failure: 'cancelled', creditBack: null };
    return job.abortReason === 'deadline'
      ? { kind: 'failed', failure: 'deadline', creditBack: 'timeout' }
      : { kind: 'failed', failure: 'failed', creditBack: 'evicted' };
  }

  async creditBack(submissionId: string, reason: CreditBackReason) {
    const row = this.db.get('SELECT instanceId FROM native_practice_jobs WHERE submissionId = ?', submissionId);
    if (typeof row?.instanceId !== 'string') throw new Error('Unknown practice submission.');
    const job = this.job(row.instanceId);
    if (!job || job.submissionId !== submissionId || creditReason(job, this.runs.get(job.runId)) !== reason) {
      throw new Error('No credit owed for this submission.');
    }
    if (!job.credited) {
      await this.driver.creditBack(job, reason);
      this.db.run('UPDATE native_practice_jobs SET credited = 1 WHERE submissionId = ?', submissionId);
    }
  }

  async erase(instanceId: string) {
    let job = this.job(instanceId);
    if (!job) return;
    const row = this.runs.get(job.runId);
    if (!row || liveTestRun(row) || row.submissionId !== job.submissionId) throw new Error('Practice cleanup pending.');
    // The run owns the settled reply. A missing erase acknowledgement must not extend its retention.
    if (job.state === 'ready') job = this.revoke(job, null);
    if (!job || (job.state !== 'stopping' && job.state !== 'stopped')) throw new Error('Practice cleanup pending.');
    // Each service can be unavailable while the other can still acknowledge its request.
    const reason = creditReason(job, row);
    const [credit, exit] = await Promise.allSettled([
      reason && !job.credited ? this.creditBack(job.submissionId, reason) : undefined,
      job.state === 'stopped' || this.confirmStop(job),
    ]);
    if (credit.status === 'rejected') throw credit.reason;
    if (exit.status === 'rejected') throw exit.reason;
    if (!exit.value) throw new Error('Practice cleanup pending.');
    await this.driver.erase(job);
    this.db.run('DELETE FROM native_practice_jobs WHERE submissionId = ?', job.submissionId);
  }
}
