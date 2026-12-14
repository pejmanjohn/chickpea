import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as v from 'valibot';

import { parseRuntimePlanV2, type RuntimePlanV2 } from '../agents/runtime-plan.ts';
import type { TestRunStoreLogic } from '../management/test-runs.ts';
import { mediaType, NO_PROVIDER_REPORT, type ModelRequestRecord } from '../usage/model-requests.ts';
import type { ChickpeaResponseMetadata } from '../usage/response-metadata.ts';
import type { UsageStoreLogic } from '../usage/store.ts';
import type { PracticeJob } from './native-practice-port.ts';
import { practiceResponseStream, providerReceipt, type ProviderReceipt, type StreamEnd } from './practice-response-stream.ts';
import type { StateDb } from './state-db.ts';

const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const sequence = v.pipe(count, v.minValue(1));
const attempt = v.object({
  submissionId: v.string(), seq: sequence, requestId: v.string(), generation: sequence,
  installationId: v.string(), agentId: v.string(), model: v.string(),
  claimedAt: v.nullable(count), status: v.nullable(count),
  reportedModel: v.nullable(v.string()), endedAs: v.nullable(v.string()), finishedAt: v.nullable(count),
  pendingReceipt: v.nullable(v.string()),
});
type Attempt = v.InferOutput<typeof attempt>;

type Dependencies = {
  testRuns: TestRunStoreLogic;
  usage: Pick<UsageStoreLogic, 'getModelRequest' | 'recordModelRequest'>;
  installationId: string;
  authorize(plan: RuntimePlanV2): Promise<boolean>;
  snapshots?: ReadonlyMap<string, string>;
  idleMs?: number;
  waitUntil(work: Promise<void>): void;
  provider(requestId: string, body: unknown, signal: AbortSignal): Promise<Response>;
};

export class PracticeModelProxy {
  private readonly consumers = new Map<string, { submissionId: string; removed: AbortController }>();

  workerRemoved(submissionId: string) {
    for (const consumer of this.consumers.values()) {
      if (consumer.submissionId === submissionId) consumer.removed.abort();
    }
  }

  constructor(private readonly db: StateDb, private readonly deps: Dependencies) {
    db.exec(`CREATE TABLE IF NOT EXISTS native_practice_attempts (
      submissionId TEXT NOT NULL, seq INTEGER NOT NULL, requestId TEXT UNIQUE NOT NULL,
      installationId TEXT NOT NULL, agentId TEXT NOT NULL, model TEXT NOT NULL,
      generation INTEGER NOT NULL, claimedAt INTEGER, status INTEGER,
      PRIMARY KEY (submissionId, seq)
    )`);
    const columns = db.all('PRAGMA table_info(native_practice_attempts)').map((row) => row.name);
    for (const column of ['reportedModel TEXT', 'endedAs TEXT', 'finishedAt INTEGER', 'pendingReceipt TEXT']) {
      if (!columns.includes(column.split(' ')[0])) db.exec('ALTER TABLE native_practice_attempts ADD COLUMN ' + column);
    }
  }

  recover() {
    this.db.run(`UPDATE native_practice_attempts SET endedAs = 'interrupted', finishedAt = ?
      WHERE installationId = ? AND claimedAt IS NOT NULL AND endedAs IS NULL
        AND NOT EXISTS (SELECT 1 FROM usage_model_requests WHERE request_id = native_practice_attempts.requestId)`,
    Date.now(), this.deps.installationId);
    const rows = this.db.all(`SELECT * FROM native_practice_attempts
      WHERE installationId = ? AND pendingReceipt IS NOT NULL`, this.deps.installationId);
    for (const row of rows) {
      const saved = v.parse(attempt, row);
      try {
        this.write(saved, v.parse(providerReceipt, JSON.parse(saved.pendingReceipt!)));
      } catch {
        console.warn('[chickpea] managed practice receipt still pending');
      }
    }
  }

  private current(job: PracticeJob) {
    const live = this.db.get(`SELECT 1 FROM native_practice_jobs j JOIN practice_routes r USING (instanceId)
      WHERE j.instanceId = ? AND j.submissionId = ? AND j.generation = ? AND j.hostId = ?
        AND j.harness = ? AND j.model = ? AND j.fundingId = ? AND j.expiresAt = ?
        AND j.state = 'running' AND j.expiresAt > ? AND json_extract(r.route, '$.kind') = 'managed'`,
    job.instanceId, job.submissionId, job.generation, job.hostId, job.harness, job.model, job.fundingId, job.expiresAt, Date.now());
    if (!live) throw new Error('Inactive managed worker.');
    const binding = this.deps.testRuns.bindModelAccess(job.instanceId, job.submissionId);
    if (!binding?.runtimePlan) throw new Error('Inactive practice submission.');
    const plan = parseRuntimePlanV2(binding.runtimePlan);
    if (plan.installation?.installationId !== this.deps.installationId || plan.model !== job.model ||
        !plan.model.startsWith('openai/')) throw new Error('Unexpected managed route.');
    return plan;
  }

  permit(job: PracticeJob, seq: number) {
    const plan = this.current(job);
    v.parse(sequence, seq);
    if (this.db.get('SELECT 1 FROM native_practice_reads WHERE submissionId = ? AND seq = ?', job.submissionId, seq)) {
      throw new Error('Sequence already used for a read.');
    }
    this.db.run(`INSERT INTO native_practice_attempts
      (submissionId, seq, requestId, installationId, agentId, model, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (submissionId, seq) DO UPDATE SET generation = excluded.generation
      WHERE claimedAt IS NULL`,
    job.submissionId, seq, randomUUID(), this.deps.installationId, plan.agentId, plan.model.slice('openai/'.length), job.generation);
  }

  async forward(job: PracticeJob, seq: number, body: unknown) {
    const plan = this.current(job);
    const payload = v.parse(v.object({ model: v.string(), stream: v.literal(true) }), body);
    if ('openai/' + payload.model !== plan.model || !await this.deps.authorize(plan)) {
      throw new Error('Managed model access denied.');
    }
    this.current(job);
    const row = this.db.get(`UPDATE native_practice_attempts SET claimedAt = ?
      WHERE submissionId = ? AND seq = ? AND generation = ? AND installationId = ? AND model = ?
        AND claimedAt IS NULL RETURNING *`,
    Date.now(), job.submissionId, v.parse(sequence, seq), job.generation, this.deps.installationId, payload.model);
    if (!row) throw new Error('Missing or consumed practice permit.');
    const claimed = v.parse(attempt, row);
    const deadline = Math.min(job.expiresAt, Date.now() + 25_000);
    const removed = new AbortController();
    this.consumers.set(claimed.requestId, { submissionId: job.submissionId, removed });
    let response: Response;
    try {
      const budget = deadline - Date.now();
      if (budget <= 0) throw new Error('Expired practice permit.');
      response = await this.deps.provider(claimed.requestId, body, AbortSignal.timeout(budget));
    } catch (error) {
      this.consumers.delete(claimed.requestId);
      this.end(claimed, Date.now() >= deadline ? 'stalled' : 'interrupted');
      throw error;
    }
    const saved = this.status(claimed.requestId, response.status);
    if (!response.body || response.status !== 200 || mediaType(response.headers) !== 'text/event-stream') {
      this.consumers.delete(claimed.requestId);
      void response.body?.cancel().catch(() => undefined);
      this.end(saved, response.status >= 400 ? 'refused' : 'invalid');
      return new Response(null, { status: response.status });
    }
    const stream = practiceResponseStream(response.body, {
      deadline, idleMs: this.deps.idleMs ?? 10_000, waitUntil: this.deps.waitUntil, removed: removed.signal,
      finish: (end) => {
        this.consumers.delete(claimed.requestId);
        try {
          this.end(saved, end);
        } catch {
          console.warn('[chickpea] managed practice receipt unavailable');
        }
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  }

  private status(requestId: string, status: number) {
    const row = this.db.get(`UPDATE native_practice_attempts SET status = ?
      WHERE requestId = ? AND installationId = ? AND claimedAt IS NOT NULL
        AND (status IS NULL OR status = ?) RETURNING *`,
    status, requestId, this.deps.installationId, status);
    if (!row) throw new Error('Unknown or conflicting practice receipt.');
    return v.parse(attempt, row);
  }

  async observe(requestId: string, response: Response) {
    const saved = this.status(requestId, response.status);
    if (!response.body || response.status !== 200 || mediaType(response.headers) !== 'text/event-stream') return;
    let result: StreamEnd | undefined;
    const stream = practiceResponseStream(response.body, {
      deadline: Date.now() + 25_000, idleMs: 10_000, waitUntil: this.deps.waitUntil,
      finish: (end) => { result = end; },
    });
    await new Response(stream).arrayBuffer();
    if (result && typeof result !== 'string') this.end(saved, result);
  }

  private end(saved: Attempt, end: StreamEnd | 'refused') {
    const now = Date.now();
    if (typeof end === 'string' || (end.model !== saved.model && this.deps.snapshots?.get(end.model) !== saved.model)) {
      this.db.run(`UPDATE native_practice_attempts SET endedAs = ?, finishedAt = ?
        WHERE requestId = ? AND endedAs IS NULL`, typeof end === 'string' ? end : 'model_mismatch', now, saved.requestId);
      return;
    }
    const row = this.db.get(`UPDATE native_practice_attempts
      SET pendingReceipt = ?, reportedModel = ?, endedAs = ?, finishedAt = ?
      WHERE requestId = ? AND pendingReceipt IS NULL
        AND NOT EXISTS (SELECT 1 FROM usage_model_requests WHERE request_id = ?) RETURNING *`,
    JSON.stringify(end), end.model, end.status, now, saved.requestId, saved.requestId);
    const active = row ? v.parse(attempt, row) : v.parse(attempt,
      this.db.get('SELECT * FROM native_practice_attempts WHERE requestId = ?', saved.requestId));
    if ((active.reportedModel ?? active.model) !== end.model ||
        (active.pendingReceipt && !isDeepStrictEqual(JSON.parse(active.pendingReceipt), end))) {
      throw new Error('Conflicting practice usage.');
    }
    this.write(active, end);
  }

  private write(saved: Attempt, report: ProviderReceipt) {
    const { requestId } = saved;
    const { usage } = report;
    const cacheReadTokens = usage.input_tokens_details?.cached_tokens ?? 0;
    const record: ModelRequestRecord = {
      requestId, installationId: saved.installationId, runId: saved.submissionId,
      attemptId: saved.submissionId + ':' + saved.seq, agentId: saved.agentId, purpose: 'reply',
      provider: 'openai', model: saved.model, fundingSource: 'customer',
      outcome: report.status === 'completed' ? 'completed' : 'stopped',
      inputTokens: usage.input_tokens - cacheReadTokens, cacheReadTokens,
      outputTokens: { total: usage.output_tokens, reasoning: usage.output_tokens_details?.reasoning_tokens ?? null },
      cacheWriteTokens: { total: 0, oneHour: null },
      priceVersionId: null, listPriceUsdMicros: null, priceUnknownReason: 'pricing_dimension_unknown',
      ...NO_PROVIDER_REPORT, providerResponseId: report.id, finishedAt: saved.finishedAt ?? Date.now(),
    };
    const stored = this.deps.usage.recordModelRequest(record);
    if (!isDeepStrictEqual(stored, { ...record, finishedAt: stored.finishedAt })) {
      throw new Error('Conflicting practice usage.');
    }
    this.db.run('UPDATE native_practice_attempts SET pendingReceipt = NULL WHERE requestId = ?', requestId);
  }

  report(submissionId: string) {
    const rows = this.db.all(`SELECT * FROM native_practice_attempts
      WHERE submissionId = ? AND installationId = ? ORDER BY seq`, submissionId, this.deps.installationId);
    return rows.map((row) => {
      const { pendingReceipt, ...item } = v.parse(attempt, row);
      const receipt = this.deps.usage.getModelRequest(item.requestId);
      const outcome = receipt ? 'recorded' : item.claimedAt === null ? 'permitted'
        : item.status !== null && item.status >= 400 ? 'refused' : 'unresolved';
      return { ...item, outcome, pending: pendingReceipt !== null, receipt };
    });
  }

  metadata(submissionId: string): ChickpeaResponseMetadata | undefined {
    const attempts = this.report(submissionId);
    if (!attempts.length) return;
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
    for (const { receipt } of attempts) {
      if (receipt?.outcome !== 'completed') return;
      usage.input += receipt.inputTokens;
      usage.cacheRead += receipt.cacheReadTokens;
      usage.output += receipt.outputTokens.total;
    }
    usage.totalTokens = usage.input + usage.cacheRead + usage.output;
    if (!Number.isSafeInteger(usage.totalTokens)) return;
    const id = attempts.at(-1)!.reportedModel;
    return {
      schemaVersion: 1, requestedModel: 'openai/' + attempts[0]!.model, usage,
      ...(id ? { returnedModel: { provider: 'openai', id } } : {}),
    };
  }
}
