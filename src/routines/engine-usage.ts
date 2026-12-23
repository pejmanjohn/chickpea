import type { PlatformEnv } from '../config/state-backend.ts';
import type { occurrenceHost } from '../sandbox/native/engine-host.ts';
import { UsageStoreLogic } from '../usage/store.ts';
import { usageInstallationId } from '../usage/model-requests.ts';
import { recordRoutineTerminalWithoutRecorder } from '../usage/runtime-recorder.ts';
import type { runningEngine } from './engine-execution.ts';
import type { RoutineStoreLogic } from './store.ts';

export async function recordCleanupUsage(
  store: RoutineStoreLogic, env: PlatformEnv, current: NonNullable<ReturnType<typeof runningEngine>>,
  host: ReturnType<typeof occurrenceHost>, outcome: 'stopped' | 'error',
) {
  const { target, admission, run } = current;
  // The spend count survives replacement. Permit numbers start over.
  const report = host.takeReport();
  if (outcome === 'error' && (!report || report.state === 'unknown')) return report?.refusal;
  const usage = new UsageStoreLogic(store.db);
  if (!usage.getOperation(run.id)) return;
  const at = store.now();
  if (report && report.state !== 'unknown') {
    const { input, output, cacheRead, cacheWrite } = report.usage;
    usage.recordModelRequest({
      requestId: host.requestId, attemptId: target.firstJobId, runId: target.submissionId, agentId: target.agentId,
      installationId: usageInstallationId(env), provider: target.engine, model: host.turn.apiModel,
      purpose: 'reply', fundingSource: 'customer', outcome, finishedAt: at,
      inputTokens: input, outputTokens: { total: output, reasoning: null }, cacheReadTokens: cacheRead,
      cacheWriteTokens: { total: cacheWrite, oneHour: null }, priceUnknownReason: 'price_unknown',
      priceVersionId: null, listPriceUsdMicros: null, providerCostUsdMicros: null,
      providerResponseId: report.responseId || null, providerServiceTier: null, providerInferenceGeo: null,
    });
  }
  // A failed execution will write its own terminal from the saved settlement.
  if (outcome === 'error') return;
  await recordRoutineTerminalWithoutRecorder({
    store: usage, operationId: run.id, executionId: `exec:${run.id}:${admission.attemptId}`,
    billingRunId: target.submissionId, status: 'interrupted', unknownReason: 'stream_interrupted', at,
  });
}
