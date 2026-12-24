import { classifyPromptFailure, prompt } from '../observability/prompt.ts';
import type { FlueEventContext, FlueExecutionInterceptor, FlueObservation } from '@flue/runtime';

import { CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME, CHICKPEA_SLACK_AGENT_NAME } from '../agents/names.ts';
import { takeProviderStreamErrorCode } from '../model-compat/provider-stream-errors.ts';
import { opaqueId } from '../work/admission.ts';

import { ERROR_KINDS, closedProviderFacts, serializedProviderFailure, settlementFailureFacts } from '../observability/error-facts.ts';

export { closedProviderFacts, isPlatformReset, knownErrorKind, knownPlatformReset, settlementFailureFacts } from '../observability/error-facts.ts';

const FINISH_REASONS = new Set([
  'stop', 'length', 'toolUse', 'error', 'aborted', 'tool_calls', 'function_call', 'eos',
]);

// Exact structured codes only. Never infer a code from provider error prose.
const MODEL_ERROR_CODES = new Set([
  'cloudflare_ai_binding_error', 'operation_failed', 'AbortError', 'TimeoutError',
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
  'context_length_exceeded', 'rate_limit_exceeded',
]);

/** Keep a routine's diagnostics on the step itself, including steps Flue later retries. */
export function routineModelStepFacts(event: Extract<FlueObservation, { type: 'turn' }>) {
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

/** Retain failed/empty model-turn facts, including attempts later recovered by Flue. */
export function observeAgentResultDiagnostics(
  event: FlueObservation,
  context: Pick<FlueEventContext, 'agentName'>,
): void {
  if (context.agentName !== CHICKPEA_SLACK_AGENT_NAME || event.type !== 'turn' ||
      event.purpose !== 'agent') return;
  try {
    if (prompt.getStore()?.stopped) return;
    const content = event.response.output?.content ?? [];
    const hasText = content.some((block) => block.type === 'text' && block.text.length > 0);
    const hasToolCalls = content.some((block) => block.type === 'toolCall');
    const failed = event.isError || event.response.finishReason === 'error' ||
      event.response.finishReason === 'aborted';
    if (!failed && (hasText || (event.response.finishReason === 'toolUse' && hasToolCalls))) return;
    const finishReason = (value: string | undefined) =>
      value === undefined ? null : FINISH_REASONS.has(value) ? value : 'other';
    const tokenCount = (value: number | undefined) =>
      value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : null;
    const errorCode = event.response.error?.code ?? event.response.error?.type;
    const status = event.response.error?.meta?.status;
    const messageFacts = failed ? serializedProviderFailure(event.response.error?.message) : {};
    // The code of an error OpenAI sent inside the stream, which the message lacks.
    const streamErrorCode = takeProviderStreamErrorCode(event.turnId);
    classifyPromptFailure(stopped => !stopped && console.error(failed ? '[chickpea] agent model turn failed:' : '[chickpea] agent model returned no text:', {
      submissionRef: event.submissionId ? opaqueId('fluesubmission', event.submissionId) : null,
      finishReason: finishReason(event.response.finishReason),
      providerFinishReason: finishReason(event.response.providerFinishReason),
      requestedMaxTokens: tokenCount(event.request.maxTokens),
      inputTokens: tokenCount(event.response.usage?.input),
      cacheReadTokens: tokenCount(event.response.usage?.cacheRead),
      outputTokens: tokenCount(event.response.usage?.output),
      hasText,
      hasThinking: content.some((block) => block.type === 'thinking'),
      hasToolCalls,
      ...(failed ? {
        ...(messageFacts.providerFailureKind === undefined && streamErrorCode
          ? { providerFailureKind: 'provider_stream_error', providerErrorCode: streamErrorCode }
          : messageFacts),
        errorCode: errorCode === undefined ? null : MODEL_ERROR_CODES.has(errorCode) ? errorCode : 'other',
        status: typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
          ? status : null,
      } : {}),
    }));
  } catch {
    // Never interrupt execution, even when diagnostics are unavailable.
  }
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
      const causes = (await import('./prompt-failure.ts')).failureDiagnostics(error, ERROR_KINDS);
      if (routine) console.error({ component: 'runtime', event: 'agent.execution_failed', flueSubmissionRef: submissionRef, causes });
      else console.error('[chickpea] agent execution failed:', { submissionRef, causes });
    } catch {
      // Diagnostics must never replace the execution failure or affect retries.
    }
    throw error;
  } finally {
    await Promise.all(current.pending);
  }
};
