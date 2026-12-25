import { prompt } from '../observability/prompt.ts';
import type { FlueExecutionInterceptor, FlueObservation } from '@flue/runtime';

import { CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME, CHICKPEA_SLACK_AGENT_NAME } from '../agents/names.ts';
import { takeProviderStreamErrorCode } from '../model-compat/provider-stream-errors.ts';
import { opaqueId } from '../work/admission.ts';

import { closedProviderFacts, settlementFailureFacts } from '../observability/error-facts.ts';

// Exact structured codes only. Never infer a code from provider error prose.
const MODEL_ERROR_CODES = new Set([
  'cloudflare_ai_binding_error', 'operation_failed', 'AbortError', 'TimeoutError',
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
  'context_length_exceeded', 'rate_limit_exceeded',
]);

/** Keep the Agent's diagnostics on the step itself, including steps Flue later retries. */
export function modelStepFacts(event: Extract<FlueObservation, { type: 'turn' }>) {
  const { error, finishReason, output } = event.response;
  if (!event.isError && finishReason !== 'error' && finishReason !== 'aborted') {
    return event.purpose === 'agent' && !output?.content.some(part =>
      (part.type === 'text' && part.text.length) || part.type === 'toolCall') ? { blank: true } : {};
  }
  const code = error?.code ?? error?.type;
  const stream = takeProviderStreamErrorCode(event.turnId);
  const facts = error ? settlementFailureFacts(error, true)[0] ?? {} : {};
  return {
    ...(code && MODEL_ERROR_CODES.has(code) ? { errorCode: code } : {}),
    ...closedProviderFacts(!facts.providerFailureKind && stream
      ? { providerFailureKind: 'provider_stream_error', providerErrorCode: stream } : facts),
  };
}

// Catch before Flue serializes unexpected errors to a generic internal_error.
// Observe only the root prompt, not every failed/retried model or tool call.
export const agentFailureDiagnosticsInterceptor: FlueExecutionInterceptor = async (
  operation,
  context,
  next,
) => {
  const routine = context.agentName === CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME;
  if ((!routine && context.agentName !== CHICKPEA_SLACK_AGENT_NAME) ||
      operation.type !== 'agent' || operation.operationKind !== 'prompt') return next();
  let checking: Promise<boolean> | undefined;
  const current = prompt.getStore() ?? {
    stopped: false, pending: [],
    check: () => routine ? Promise.resolve(false) : checking ??= import('./prompt-failure.ts')
      .then(m => m.stoppedSubmission(context.instanceId, context.submissionId)).catch(() => false)
      .finally(() => { checking = undefined; }),
  };
  try {
    return await prompt.run(current, next);
  } catch (error) {
    if (current.stopped || await current.check()) throw error;
    try {
      const submissionRef = context.submissionId ? opaqueId('fluesubmission', context.submissionId) : null;
      const causes = (await import('./prompt-failure.ts')).failureDiagnostics(error);
      console.error({ component: 'runtime', event: 'agent.execution_failed', flueSubmissionRef: submissionRef, causes });
    } catch {
      // Diagnostics must never replace the execution failure or affect retries.
    }
    throw error;
  } finally {
    await Promise.all(current.pending);
  }
};
