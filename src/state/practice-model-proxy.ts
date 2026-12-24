import { CoreError } from '../core-error.ts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as v from 'valibot';

import { parseRuntimePlanV2, type RuntimePlanV2 } from '../agents/runtime-plan.ts';
import type { TestRunStoreLogic } from '../management/test-runs.ts';
import type { LinkProgress } from '../sandbox/native/practice-worker.ts';
import { mediaType, NO_PROVIDER_REPORT, type ModelRequestRecord } from '../usage/model-requests.ts';
import type { ChickpeaResponseMetadata } from '../usage/response-metadata.ts';
import type { UsageStoreLogic } from '../usage/store.ts';
import type { PracticeJob } from './native-practice-port.ts';
import { practiceModelRequest, type PracticeModelRequest, type RequestRejection } from './practice-model-request.ts';
import { bindResult, completionProof, matchesAnswer, matchesHistory, openingProof, readyProof } from './practice-read-history.ts';
import { practiceResponseStream, providerReceipt, type ProviderReceipt, type StreamEnd } from './practice-response-stream.ts';
import type { StateDb } from './state-db.ts';

const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const sequence = v.pipe(count, v.minValue(1));
const MAX_REQUESTS = 4;
const RETRYABLE_STATUSES = new Set([429, 503]);
export class PracticeRequestLimitError extends CoreError {}

const attempt = v.object({
  submissionId: v.string(), seq: sequence, requestId: v.string(), generation: sequence,
  installationId: v.string(), agentId: v.string(), model: v.string(),
  claimedAt: v.nullable(count), status: v.nullable(count),
  reportedModel: v.nullable(v.string()), endedAs: v.nullable(v.string()), finishedAt: v.nullable(count),
  pendingReceipt: v.nullable(v.string()),
  readCount: v.nullable(count), retryOf: v.nullable(sequence), denial: v.nullable(v.string()),
  requestBytes: v.nullable(count), outputLimit: v.nullable(count),
});
type Attempt = v.InferOutput<typeof attempt>;

type Dependencies = {
  testRuns: TestRunStoreLogic;
  usage: Pick<UsageStoreLogic, 'getModelRequest' | 'recordModelRequest'>;
  installationId: string;
  codexContextDigest: string;
  authorize(plan: RuntimePlanV2): Promise<boolean>;
  snapshots?: ReadonlyMap<string, string>;
  idleMs?: number;
  waitUntil(work: Promise<void>): void;
  provider(requestId: string, wire: string, signal: AbortSignal): Promise<Response>;
};

export class PracticeModelProxy {
  private readonly consumers = new Map<string, { submissionId: string; removed: AbortController }>();
  private readonly verified = new WeakMap<PracticeJob, { requests: string; readHistory: string }>();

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
    for (const column of [
      'reportedModel TEXT', 'endedAs TEXT', 'finishedAt INTEGER', 'pendingReceipt TEXT',
      'readCount INTEGER', 'retryOf INTEGER', 'denial TEXT', 'requestBytes INTEGER', 'outputLimit INTEGER',
    ]) {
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

  private readCount(id: string) {
    return Number(this.db.get('SELECT COUNT(*) AS n FROM native_practice_reads WHERE submissionId = ?', id)!.n);
  }

  bindOpening(job: PracticeJob, turn: { instructions: string; message: string }) {
    this.current(job);
    if (job.harness !== 'codex') throw new Error('Unsupported managed harness.');
    const saved = this.db.run(`UPDATE native_practice_jobs SET readHistory = ?
      WHERE submissionId = ? AND generation = ? AND state = 'running' AND readHistory IS NULL`,
    openingProof(job.submissionId, turn.instructions, turn.message, this.deps.codexContextDigest), job.submissionId, job.generation);
    if (!saved.changes) throw new Error('Managed opening already bound.');
  }

  bindRead(job: PracticeJob, read: Extract<LinkProgress, { kind: 'read' }>) {
    this.current(job);
    const { submissionId, generation } = job;
    const stored = this.db.get('SELECT readHistory FROM native_practice_jobs WHERE submissionId = ?', submissionId)?.readHistory;
    if (typeof stored !== 'string' || !read.callId) throw new Error('Missing practice call.');
    const bind = bindResult(submissionId, stored, this.readCount(submissionId), read.seq, read.callId, read.name, read.args);
    return (output: string) => {
      const updated = this.db.run(`UPDATE native_practice_jobs SET readHistory = ?
        WHERE submissionId = ? AND generation = ? AND state = 'running' AND readHistory = ?
          AND EXISTS (SELECT 1 FROM native_practice_reads WHERE submissionId = ? AND seq = ?)`,
      bind(output), submissionId, generation, stored, submissionId, read.seq);
      if (!updated.changes) throw new Error('Displaced practice read.');
    };
  }

  private answerContext(job: PracticeJob) {
    const saved = this.db.get(`SELECT readHistory, answer FROM native_practice_jobs
      WHERE submissionId = ? AND generation = ?`, job.submissionId, job.generation);
    if (typeof saved?.readHistory !== 'string') return;
    const rows = this.db.all(`SELECT seq, requestId, installationId, model, claimedAt FROM native_practice_attempts
      WHERE submissionId = ? ORDER BY seq`, job.submissionId);
    const requestId = rows.at(-1)?.requestId;
    if (typeof requestId !== 'string' || rows.some((row) => row.claimedAt === null ||
        row.installationId !== this.deps.installationId || 'openai/' + row.model !== job.model)) return;
    const requests = JSON.stringify(rows.map((row) => [row.seq, row.requestId]));
    return { requestId, requests, readHistory: saved.readHistory, answer: saved.answer };
  }

  verifyAnswer(job: PracticeJob, text: string) {
    this.current(job);
    this.verified.delete(job);
    const latest = this.answerContext(job);
    if (!latest || !matchesAnswer(job.submissionId, latest.requestId, latest.readHistory, text)) {
      throw new Error('Unverified practice answer.');
    }
    this.verified.set(job, latest);
  }

  sealAnswer(job: PracticeJob, answer: string) {
    this.current(job);
    const verified = this.verified.get(job);
    const latest = this.answerContext(job);
    if (!verified || latest?.requests !== verified.requests || latest.readHistory !== verified.readHistory) {
      throw new Error('Practice answer verification changed.');
    }
    return readyProof(job.submissionId, verified.requests, answer);
  }

  matchesReadyAnswer(job: PracticeJob, answer: string) {
    const latest = this.answerContext(job);
    return latest?.answer === answer && latest.readHistory === readyProof(job.submissionId, latest.requests, answer);
  }

  permit(job: PracticeJob, seq: number) {
    const { submissionId, generation } = job;
    v.parse(sequence, seq);
    this.db.transaction(() => {
      const plan = this.current(job);
      if (this.db.get('SELECT 1 FROM native_practice_reads WHERE submissionId = ? AND seq = ?', submissionId, seq)) {
        throw new Error('Sequence already used for a read.');
      }
      const rows = this.db.all('SELECT seq FROM native_practice_attempts WHERE submissionId = ?', submissionId);
      if (!rows.some((row) => row.seq === seq)) {
        if (rows.length >= MAX_REQUESTS) throw new PracticeRequestLimitError('Practice request limit reached.');
        if (rows.some((row) => Number(row.seq) > seq)) throw new Error('Out-of-order practice sequence.');
      }
      this.db.run(`INSERT INTO native_practice_attempts
        (submissionId, seq, requestId, installationId, agentId, model, generation, readCount)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (submissionId, seq) DO UPDATE SET generation = excluded.generation
        WHERE claimedAt IS NULL AND endedAs IS NULL`,
      submissionId, seq, randomUUID(), this.deps.installationId, plan.agentId, plan.model.slice('openai/'.length),
      generation, this.readCount(submissionId));
    });
  }

  private claim(job: PracticeJob, seq: number, payload: PracticeModelRequest | RequestRejection) {
    const plan = this.current(job);
    const { submissionId } = job;
    const attempts = this.db.all('SELECT * FROM native_practice_attempts WHERE submissionId = ? ORDER BY seq', submissionId)
      .map((row) => v.parse(attempt, row));
    const permit = attempts.find((item) => item.seq === seq);
    if (!permit || permit.claimedAt !== null || permit.endedAs !== null || permit.generation !== job.generation ||
        permit.installationId !== this.deps.installationId || 'openai/' + permit.model !== plan.model) {
      throw new Error('Missing or consumed practice permit.');
    }
    const deny = (reason: RequestRejection) => {
      this.db.run(`UPDATE native_practice_attempts SET denial = ?, endedAs = 'denied', finishedAt = ?
        WHERE requestId = ?`, reason, Date.now(), permit.requestId);
      return new Response(null, { status: reason === 'bytes' ? 413 : 403 });
    };
    if (typeof payload === 'string') return deny(payload);
    const link = this.db.get('SELECT tools FROM native_practice_links WHERE submissionId = ?', submissionId);
    if (payload.model !== permit.model || payload.effort !== (plan.effort ?? 'medium') || payload.toolsDigest !== link?.tools) {
      return deny('settings');
    }
    if (attempts.length > MAX_REQUESTS || permit.readCount !== this.readCount(submissionId)) return deny('step');
    const live = this.db.get('SELECT requestDigest, readHistory FROM native_practice_jobs WHERE submissionId = ?', submissionId);
    if (!matchesHistory(submissionId, live?.readHistory, permit.readCount, payload.input, this.deps.codexContextDigest)) {
      return deny(permit.readCount === 0 ? 'opening' : 'history');
    }
    const prior = attempts.filter((item) => item.claimedAt !== null || item.endedAs !== null);
    const last = prior.at(-1);
    let retryOf = null;
    if (last) {
      if (last.seq >= seq || last.readCount === null || last.readCount > permit.readCount) return deny('step');
      if (last.readCount === permit.readCount) {
        if (last.endedAs !== 'refused' || !last.status || !RETRYABLE_STATUSES.has(last.status)) return deny('outcome');
        if (prior.some((item) => item.retryOf !== null)) return deny('retry_limit');
        if (payload.digest !== live?.requestDigest) return deny('changed_retry');
        retryOf = last.seq;
      } else if (last.endedAs !== 'completed') return deny('outcome');
    }
    this.db.run('UPDATE native_practice_jobs SET requestDigest = ? WHERE submissionId = ?', payload.digest, submissionId);
    const row = this.db.get(`UPDATE native_practice_attempts SET claimedAt = ?, retryOf = ?, requestBytes = ?, outputLimit = ?
      WHERE requestId = ? RETURNING *`, Date.now(), retryOf, payload.requestBytes, payload.outputLimit, permit.requestId);
    return { claimed: v.parse(attempt, row), wire: payload.wire, input: payload.input };
  }

  async forward(job: PracticeJob, seq: number, request: Request) {
    const plan = this.current(job);
    v.parse(sequence, seq);
    let payload = await practiceModelRequest(request);
    if (typeof payload !== 'string' && !await this.deps.authorize(plan)) payload = 'authority';
    const result = this.db.transaction(() => this.claim(job, seq, payload));
    if (result instanceof Response) return result;
    const { claimed, wire, input } = result;
    const deadline = Math.min(job.expiresAt, Date.now() + 25_000);
    const removed = new AbortController();
    this.consumers.set(claimed.requestId, { submissionId: job.submissionId, removed });
    let response: Response;
    try {
      const budget = deadline - Date.now();
      if (budget <= 0) throw new Error('Expired practice permit.');
      response = await this.deps.provider(claimed.requestId, wire, AbortSignal.timeout(budget));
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
      finish: (end, completed) => {
        this.consumers.delete(claimed.requestId);
        try {
          this.end(saved, end);
        } catch {
          console.warn('[chickpea] managed practice receipt unavailable');
        }
        if (!completed || !this.matchesModel(saved, completed)) return;
        try {
          const proof = completionProof(job.submissionId, saved.requestId, seq, claimed.readCount!, input, completed.output);
          if (!proof || (proof.kind === 'requested' && typeof end === 'string')) return;
          this.db.run(`UPDATE native_practice_jobs SET readHistory = ?
            WHERE submissionId = ? AND generation = ? AND state = 'running'
              AND EXISTS (SELECT 1 FROM native_practice_attempts WHERE requestId = ? AND endedAs = ?)`,
          JSON.stringify(proof), job.submissionId, job.generation, saved.requestId, typeof end === 'string' ? end : end.status);
        } catch {
          console.warn('[chickpea] managed practice completion unavailable');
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

  private matchesModel(saved: Attempt, report: Pick<ProviderReceipt, 'model'>) {
    return report.model === saved.model || this.deps.snapshots?.get(report.model) === saved.model;
  }

  private end(saved: Attempt, end: StreamEnd | 'refused') {
    const now = Date.now();
    if (typeof end === 'string' || !this.matchesModel(saved, end)) {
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
      const outcome = receipt ? 'recorded' : item.denial ? 'denied' : item.claimedAt === null ? 'permitted'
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
