import { EngineStepError, stepMarker } from '../observability/engine-failure.ts';
import { isDeepStrictEqual } from 'node:util';
import {
  createAssistantMessageEventStream, parseToolCallArguments, type AssistantMessage, type ToolCall, type Usage,
} from '@earendil-works/pi-ai';
import { InstallationNotAdmittedError } from '../config/installation-admission.ts';
import { markUnspentEngineRequest } from '../config/model-access.ts';
import { EngineLinkRefused, SubscriptionBusy } from '../sandbox/native/engine-host.ts';
import { monthlyHoursMarker, SUBSCRIPTION_BUSY_MARKER, SubscriptionPlanLimit, WebAccessUnavailable } from '../slack/agent-failure.ts';
import { HistoryOverflow, type SlackHarnessStep } from './slack-harness.ts';

type ModelIdentity = Pick<AssistantMessage, 'api' | 'provider'> & { id: string };
type Report = { responseId: string; usage: Usage };
type RunStep = (append: (delta: string) => void, record: (report: Report) => void, unspent: () => void) => Promise<SlackHarnessStep>;

/** Flue gets one native step and the host's report for it. The transcript length says nothing about the worker's usage. */
export function slackHarnessStream(model: ModelIdentity, signal: AbortSignal, run: RunStep, failed?: (error: unknown, fixed?: string) => string) {
  const stream = createAssistantMessageEventStream();
  const base: AssistantMessage = {
    role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
    stopReason: 'pending', content: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
  let text = '';
  let unspent = false;
  let report: Report | undefined;
  const record = (received: Report) => {
    if (report) throw new EngineStepError('engine_usage_duplicate', 'Duplicate Slack usage report.');
    report = received;
  };
  const partial = (): AssistantMessage => ({ ...base, content: [{ type: 'text', text }] });
  const append = (delta: string) => {
    signal.throwIfAborted();
    if (!delta) return;
    if (!text) stream.push({ type: 'text_start', contentIndex: 0, partial: partial() });
    text += delta;
    stream.push({ type: 'text_delta', contentIndex: 0, delta, partial: partial() });
  };
  stream.push({ type: 'start', partial: base });
  void (async () => {
    try {
      signal.throwIfAborted();
      const step = await run(append, record, () => { unspent = true; });
      signal.throwIfAborted();
      if (!report && (step.kind === 'answer' || !step.afterTool)) throw new EngineStepError('engine_usage_missing', 'Missing Slack usage report.');
      if (step.kind === 'answer') {
        if (!step.text || !step.text.startsWith(text)) throw new EngineStepError('engine_answer_changed', 'Changed Slack answer.');
        append(step.text.slice(text.length));
        stream.push({ type: 'text_end', contentIndex: 0, content: text, partial: partial() });
        stream.push({ type: 'done', reason: 'stop', message: { ...partial(), ...report, stopReason: 'stop' } });
        return;
      }
      const delta = JSON.stringify(step.args);
      const parsed = parseToolCallArguments(delta);
      if ((step.preamble ?? '') !== text || parsed.argumentsError || !isDeepStrictEqual(parsed.arguments, step.args)) throw new EngineStepError('engine_tool_invalid', 'Invalid Slack tool call.');
      const toolCall: ToolCall = { type: 'toolCall', id: step.callId, name: step.name, arguments: parsed.arguments };
      if (text) stream.push({ type: 'text_end', contentIndex: 0, content: text, partial: partial() });
      const before = text ? partial().content : [];
      const contentIndex = before.length;
      const call = { ...base, content: [...before, toolCall] };
      stream.push({ type: 'toolcall_start', contentIndex, partial: { ...base, content: [...before, { ...toolCall, arguments: {} }] } });
      stream.push({ type: 'toolcall_delta', contentIndex, delta, partial: call });
      stream.push({ type: 'toolcall_end', contentIndex, toolCall, partial: call });
      stream.push({ type: 'done', reason: 'toolUse', message: { ...call, ...report, stopReason: 'toolUse' } });
    } catch (error) {
      const reason = signal.aborted ? 'aborted' : 'error';
      const hours = error instanceof EngineLinkRefused && error.reason === 'capacity' ? error.monthlyHours : undefined;
      const fixed = error instanceof WebAccessUnavailable ? WebAccessUnavailable.marker :
        hours ? monthlyHoursMarker(hours) :
        error instanceof SubscriptionBusy ? SUBSCRIPTION_BUSY_MARKER :
        error instanceof SubscriptionPlanLimit ? SubscriptionPlanLimit.marker : undefined;
      const marker = signal.aborted ? undefined : failed?.(error, fixed);
      const final: AssistantMessage = { ...(text ? partial() : base), ...report, stopReason: reason,
        errorMessage: signal.aborted ? 'Slack turn stopped.' : error instanceof InstallationNotAdmittedError ? error.message :
          error instanceof HistoryOverflow ? '(request_too_large)' : marker ?? fixed ??
          (error instanceof EngineStepError ? stepMarker(error.reason) : 'Slack worker failed.') };
      if (!report && (unspent || hours || error instanceof WebAccessUnavailable ||
          error instanceof HistoryOverflow || error instanceof InstallationNotAdmittedError)) markUnspentEngineRequest(final);
      stream.push({ type: 'error', reason, error: final });
    } finally {
      stream.end();
    }
  })();
  return stream;
}
