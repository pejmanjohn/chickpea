import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as v from 'valibot';

import { parseRuntimePlanV2, type RuntimePlanV2 } from '../agents/runtime-plan.ts';
import type { TestRunStoreLogic } from '../management/test-runs.ts';
import { mediaType, NO_PROVIDER_REPORT, readEventData, type ModelRequestRecord } from '../usage/model-requests.ts';
import type { ChickpeaResponseMetadata } from '../usage/response-metadata.ts';
import type { UsageStoreLogic } from '../usage/store.ts';
import type { PracticeJob } from './native-practice-port.ts';
import type { StateDb } from './state-db.ts';

const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const sequence = v.pipe(count, v.minValue(1));
const attempt = v.object({
  submissionId: v.string(), seq: sequence, requestId: v.string(), generation: sequence,
  installationId: v.string(), agentId: v.string(), model: v.string(),
  claimedAt: v.nullable(count), status: v.nullable(count),
});
const completed = v.object({
  id: v.pipe(v.string(), v.regex(/^resp_[a-zA-Z0-9_-]{1,200}$/)),
  status: v.literal('completed'),
  model: v.string(),
  usage: v.object({
    input_tokens: count, output_tokens: count, total_tokens: count,
    input_tokens_details: v.optional(v.object({ cached_tokens: count })),
    output_tokens_details: v.optional(v.object({ reasoning_tokens: count })),
  }),
});

async function completion(response: Response) {
  if (response.status !== 200 || !response.body || mediaType(response.headers) !== 'text/event-stream') return;
  let result: v.InferOutput<typeof completed> | undefined;
  let invalid = false;
  await readEventData(response.body, (data) => {
    if (data === '[DONE]') return false;
    try {
      const event = JSON.parse(data);
      if (event.type === 'response.completed') {
        if (result) invalid = true;
        result = v.parse(completed, event.response);
      }
      if (event.type === 'response.failed' || event.type === 'response.incomplete') invalid = true;
    } catch {
      invalid = true;
    }
    return false;
  });
  if (!result || invalid) return;
  const { input_tokens, output_tokens, total_tokens, input_tokens_details, output_tokens_details } = result.usage;
  if (input_tokens + output_tokens !== total_tokens || (input_tokens_details?.cached_tokens ?? 0) > input_tokens ||
      (output_tokens_details?.reasoning_tokens ?? 0) > output_tokens) return;
  return result;
}

type Dependencies = {
  testRuns: TestRunStoreLogic;
  usage: Pick<UsageStoreLogic, 'getModelRequest' | 'recordModelRequest'>;
  installationId: string;
  authorize(plan: RuntimePlanV2): Promise<boolean>;
  provider(requestId: string, body: unknown): Promise<Response>;
};

export class PracticeModelProxy {
  constructor(private readonly db: StateDb, private readonly deps: Dependencies) {
    db.exec(`CREATE TABLE IF NOT EXISTS native_practice_attempts (
      submissionId TEXT NOT NULL, seq INTEGER NOT NULL, requestId TEXT UNIQUE NOT NULL,
      installationId TEXT NOT NULL, agentId TEXT NOT NULL, model TEXT NOT NULL,
      generation INTEGER NOT NULL, claimedAt INTEGER, status INTEGER,
      PRIMARY KEY (submissionId, seq)
    )`);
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
    const { requestId } = v.parse(attempt, row);
    const response = await this.deps.provider(requestId, body);
    try {
      await this.observe(requestId, response.clone());
    } catch {
      console.warn('[chickpea] managed practice receipt unavailable');
    }
    return response;
  }

  async observe(requestId: string, response: Response) {
    const row = this.db.get(`UPDATE native_practice_attempts SET status = ?
      WHERE requestId = ? AND installationId = ? AND claimedAt IS NOT NULL
        AND (status IS NULL OR status = ?) RETURNING *`,
    response.status, requestId, this.deps.installationId, response.status);
    if (!row) throw new Error('Unknown or conflicting practice receipt.');
    const saved = v.parse(attempt, row);
    const report = await completion(response);
    if (!report || report.model !== saved.model) return;
    const { usage } = report;
    const cacheReadTokens = usage.input_tokens_details?.cached_tokens ?? 0;
    const record: ModelRequestRecord = {
      requestId, installationId: saved.installationId, runId: saved.submissionId,
      attemptId: saved.submissionId + ':' + saved.seq, agentId: saved.agentId, purpose: 'reply',
      provider: 'openai', model: saved.model, fundingSource: 'customer', outcome: 'completed',
      inputTokens: usage.input_tokens - cacheReadTokens, cacheReadTokens,
      outputTokens: { total: usage.output_tokens, reasoning: usage.output_tokens_details?.reasoning_tokens ?? null },
      cacheWriteTokens: { total: 0, oneHour: null },
      priceVersionId: null, listPriceUsdMicros: null, priceUnknownReason: 'pricing_dimension_unknown',
      ...NO_PROVIDER_REPORT, providerResponseId: report.id, finishedAt: Date.now(),
    };
    const stored = this.deps.usage.recordModelRequest(record);
    if (!isDeepStrictEqual(stored, { ...record, finishedAt: stored.finishedAt })) {
      throw new Error('Conflicting practice usage.');
    }
  }

  report(submissionId: string) {
    const rows = this.db.all(`SELECT * FROM native_practice_attempts
      WHERE submissionId = ? AND installationId = ? ORDER BY seq`, submissionId, this.deps.installationId);
    return rows.map((row) => {
      const item = v.parse(attempt, row);
      const receipt = this.deps.usage.getModelRequest(item.requestId);
      const outcome = receipt ? 'recorded' : item.claimedAt === null ? 'permitted'
        : item.status !== null && item.status >= 400 ? 'refused' : 'unresolved';
      return { ...item, outcome, receipt };
    });
  }

  metadata(submissionId: string): ChickpeaResponseMetadata | undefined {
    const attempts = this.report(submissionId);
    if (!attempts.length) return;
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
    for (const { receipt } of attempts) {
      if (!receipt) return;
      usage.input += receipt.inputTokens;
      usage.cacheRead += receipt.cacheReadTokens;
      usage.output += receipt.outputTokens.total;
    }
    usage.totalTokens = usage.input + usage.cacheRead + usage.output;
    if (!Number.isSafeInteger(usage.totalTokens)) return;
    return { schemaVersion: 1, requestedModel: 'openai/' + attempts[0]!.model, usage };
  }
}
