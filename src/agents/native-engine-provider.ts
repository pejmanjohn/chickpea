import { AsyncLocalStorage } from 'node:async_hooks';

import {
  createAssistantMessageEventStream, createProvider,
  type Api, type AssistantMessage, type AssistantMessageEventStream, type Message, type Model, type StreamFunction, type Usage,
} from '@earendil-works/pi-ai';
import type { FlueExecutionInterceptor } from '@flue/runtime';

import { opaqueTurnRef } from '../observability/runtime-latency.ts';
import { submissionFields } from '../observability/engine-log.ts';
import { EngineStepError, engineEnding, knownStepCause, linkCause, stepMarker, withEnding } from '../observability/engine-failure.ts';
import { errorKind } from '../observability/error-facts.ts';
import { HistoryOverflow } from './slack-harness.ts';
import { EngineLinkRefused, SubscriptionBusy } from '../sandbox/native/engine-host.ts';
import { noteStoppedPrompt } from '../observability/prompt.ts';
import { standaloneEnginesConfigured, InstallationNotAdmittedError } from '../config/installation-admission.ts';
import { requireEngineAdmission } from '../config/engine-authority.ts';
import type { HostedReason } from '../config/hosted-refusal.ts';
import { ModelAccessError, currentHostedAttempt, engineCatalogAttempt, currentModelRequestPurpose, markUnspentEngineRequest, scheduledEngineTurn } from '../config/model-access.ts';
import { resolveActiveCatalogRoute } from '../model-catalog/catalog.ts';
import { specs } from '../sandbox/native/engine-spec.ts';
import { registerPiProvider } from '../config/pi-provider-registry.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { NativeEngineId } from '../sandbox/native/engine-config.ts';
import type { EngineReport } from '../sandbox/native/engine-contract.ts';
import { SubscriptionPlanLimit, WebAccessUnavailable } from '../slack/agent-failure.ts';
import { NATIVE_ENGINE_NAMES } from '../slack/message-format.ts';
import { currentFlueObservationContext } from '../work/model-invocation.ts';
import { openEngineTurn, type EngineTurn, type OpenEngineTurn } from './engine-turn.ts';
import { CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME, CHICKPEA_SLACK_AGENT_NAME } from './names.ts';
import { slackHarnessStream } from './slack-harness-stream.ts';
import { agentObjectEnv, readStagedSlackTurnInput, type SlackTurnInput } from './turn-input.ts';

/**
 * A native engine as a Pi provider. Flue asks it for each model step of a
 * Slack turn whose plan froze the engine's route, and it answers with one
 * step of the engine's own CLI. The interceptor binds the turn's engine to the
 * agent operation, so the provider serves only a turn that opened one.
 */

// Flue can change its summary request, and scheduled runs have no thread
// projection. Keep its original omission notice without forwarding raw text.
export const TRANSCRIPT_OMITTED_NOTICE = 'Earlier transcript omitted. Use the current Slack thread context.';
/** Nothing is sent to this address. The engine's CLI makes the model requests. */
const ENGINE_BASE_URL = 'https://native-engine.invalid';
const NO_USAGE: Usage = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

interface Operation {
  turn: EngineTurn;
  summary?: Promise<AssistantMessage>;
  lastEnding?: EngineReport['ending'];
  closed?: boolean;
}
const turns = new AsyncLocalStorage<Operation>();
const registered = new Map<NativeEngineId, Map<string, Model<Api>>>();

/** Runs `operation` as the agent operation of `turn`. */
export async function withEngineTurn<T>(turn: EngineTurn, operation: () => Promise<T>): Promise<T> {
  const scope: Operation = { turn };
  try { return await turns.run(scope, operation); }
  finally {
    scope.closed = true;
    await scope.summary;
  }
}

export function currentEngineSubmission() {
  return turns.getStore()?.turn.submissionId;
}

export function currentUploadReceiver() {
  return turns.getStore()?.turn.harness.stageUploads;
}

/** The pending call belongs to this Flue operation, including its nested tools. */
export function currentPictureReceiver() {
  return turns.getStore()?.turn.pictureReceiver;
}

/** Registers the engine's provider with this model. Its limits come from the catalog, and it has no price. */
export function registerNativeEngineModel(engine: NativeEngineId, modelId: string): void {
  const models = registered.get(engine) ?? new Map<string, Model<Api>>();
  if (models.has(modelId)) return;
  const materialize = (modelId: string, env?: PlatformEnv): Model<Api> => {
    const spec = specs[engine];
    const source = resolveActiveCatalogRoute(spec.provider + modelId, spec.lane, env)?.model;
    return {
      id: modelId, name: source?.name ?? modelId, provider: engine, api: source?.api ?? spec.api, baseUrl: ENGINE_BASE_URL,
      reasoning: source?.reasoning ?? false, input: ['text'],
      contextWindow: source?.contextWindow ?? 200_000, maxTokens: source?.maxTokens ?? 32_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
  };
  models.set(modelId, materialize(modelId));
  registered.set(engine, models);
  const name = NATIVE_ENGINE_NAMES[engine];
  const provider = createProvider({
    id: engine, name, auth: { apiKey: { name, resolve: async () => ({ auth: {} }) } },
    models: [...models.values()], api: { stream: engineStep, streamSimple: engineStep },
  });
  // Flue shares one provider per engine. Resolve hosted limits in the calling attempt.
  const current = () => {
    const attempt = engineCatalogAttempt();
    if (!attempt) return provider.getModels();
    const id = attempt.model?.split('/')[1];
    return id && attempt.model === engine + '/' + id && models.has(id) ? [materialize(id, attempt.env)] : [];
  };
  registerPiProvider({ ...provider, getModels: current, getAllModels: current });
}

function message(model: Model<Api>): AssistantMessage {
  return {
    role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
    stopReason: 'stop', content: [], usage: NO_USAGE,
  };
}

function omitted(model: Model<Api>): AssistantMessage {
  const final: AssistantMessage = { ...message(model), content: [{ type: 'text', text: TRANSCRIPT_OMITTED_NOTICE }] };
  markUnspentEngineRequest(final);
  return final;
}

function refused(model: Model<Api>, reason: 'engine_scope_missing' | 'engine_purpose_refused'): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const error: AssistantMessage = {
    ...message(model), stopReason: 'error', errorMessage: logStepFailure(turns.getStore()?.turn, new EngineStepError(reason)),
  };
  if (currentModelRequestPurpose() === 'compaction') markUnspentEngineRequest(error);
  stream.push({ type: 'error', reason: 'error', error });
  stream.end();
  return stream;
}

function stepCause(error: unknown, report?: EngineReport) {
  if (error instanceof EngineStepError) return knownStepCause(error.reason) ?? 'other';
  if (error instanceof InstallationNotAdmittedError) return 'installation_not_admitted';
  if (error instanceof SubscriptionPlanLimit || report?.refusal?.kind === 'plan_limit') return 'engine_plan_limit';
  if (error instanceof SubscriptionBusy) return 'subscription_busy';
  if (error instanceof WebAccessUnavailable) return 'web_access_unavailable';
  if (error instanceof HistoryOverflow) return 'context_too_long';
  if (error instanceof EngineLinkRefused) return error.monthlyHours ? 'monthly_hours' : linkCause(error.reason, error.failure);
  if (error instanceof ModelAccessError && error.code === 'scope_missing') return 'engine_scope_missing';
  return 'other';
}

function logStepFailure(turn: EngineTurn | undefined, error: unknown, report?: EngineReport, fixed?: string) {
  let marker = fixed ?? 'Slack worker failed.';
  try {
    const reason = stepCause(error, report);
    const ending = engineEnding(report?.ending ?? turns.getStore()?.lastEnding);
    const word = knownStepCause(reason);
    if (fixed) marker = withEnding(fixed, ending);
    else if (word) marker = stepMarker(word, ending);
    const observed = turn ? undefined : currentFlueObservationContext();
    const turnRef = opaqueTurnRef(turn?.failureJobId?.() ?? observed?.target?.turnJobId);
    const submission = submissionFields(turn?.submissionId ?? observed?.submissionId);
    if (!turnRef && !submission.flueSubmissionRef) return marker;
    console.warn({ event: 'chickpea.native_engine.step_failed', turnRef, reason,
      ...(reason === 'other' && { errorKind: errorKind(error) }),
      ...submission, ...ending });
  } catch { /* Diagnostics cannot change a step's outcome. */ }
  return marker;
}

function reportedUsage({ usage: { input, output, cacheRead, cacheWrite } }: EngineReport): Usage {
  return { ...NO_USAGE, input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite };
}

// Flue can start the history and prefix together. Queue the whole step,
// including erase and taking its report. A failed predecessor ends the pair.
function summarize(scope: Operation, model: Model<Api>, messages: Message[], signal: AbortSignal,
  attempt: ReturnType<NonNullable<EngineTurn['prepareSummary']>> | undefined) {
  const stream = createAssistantMessageEventStream();
  const previous = scope.summary;
  scope.summary = stream.result();
  const { turn } = scope;
  void (async () => {
    let report: EngineReport | undefined;
    let unspent = true;
    try {
      if (previous && (await previous).stopReason !== 'stop') throw new EngineStepError('engine_summary_predecessor');
      signal.throwIfAborted();
      if (scope.closed || turn.stopped?.()) throw new EngineStepError('engine_summary_closed');
      if (!attempt?.turn) {
        if (attempt) attempt.finish('unmatched');
        else turn.harness.logSummary?.('history', 'unmatched');
        stream.push({ type: 'done', reason: 'stop', message: omitted(model) });
        return;
      }
      turn.beginStep?.();
      let step;
      try {
        unspent = false;
        step = await turn.harness.step(messages, signal, undefined, attempt.turn);
      } finally {
        report = turn.takeReport(() => { unspent = true; });
        if (turn.stopped?.()) noteStoppedPrompt();
      }
      if (signal.aborted || turn.stopped?.()) throw new EngineStepError('engine_summary_closed');
      if (report?.state !== 'final') throw new EngineStepError('engine_summary_usage');
      if (step.kind !== 'answer') throw new EngineStepError('engine_summary_tool');
      if (!step.text.trim()) throw new EngineStepError('engine_summary_blank');
      attempt.finish('ok');
      stream.push({ type: 'done', reason: 'stop', message: {
        ...message(model), content: [{ type: 'text', text: step.text }], responseId: report.responseId, usage: reportedUsage(report),
      } });
    } catch (error) {
      const marker = signal.aborted ? 'Slack worker failed.' : logStepFailure(turn, error, report);
      // Flue accepts an aborted completion as text. Only error prevents
      // a partial or empty summary from becoming a canonical record.
      const final: AssistantMessage = {
        ...message(model), stopReason: 'error',
        errorMessage: error instanceof InstallationNotAdmittedError ? error.message : marker,
        ...(report && report.state !== 'unknown' ? { responseId: report.responseId, usage: reportedUsage(report) } : {}),
      };
      if (error instanceof InstallationNotAdmittedError && !report) unspent = true;
      attempt?.finish(signal.aborted || turn.stopped?.() ? 'stopped' : unspent ? 'refused' : 'failed');
      if (unspent) markUnspentEngineRequest(final);
      stream.push({ type: 'error', reason: 'error', error: final });
    } finally {
      stream.end();
    }
  })();
  return stream;
}

const engineStep: StreamFunction = (model, context, options) => {
  const purpose = currentModelRequestPurpose();
  const scope = turns.getStore();
  if (!scope || scope.closed) return refused(model, 'engine_scope_missing');
  const { turn } = scope;
  if (purpose === 'compaction') {
    return summarize(scope, model, context.messages, options?.signal ?? new AbortController().signal,
      turn.prepareSummary?.(context.messages, options?.maxTokens ?? 0));
  }
  if (purpose !== 'reply') return refused(model, 'engine_purpose_refused');
  turn.beginStep?.();
  const stop = new AbortController();
  const signal = options?.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  let report: EngineReport | undefined;
  return slackHarnessStream(model, signal, async (append, record, unspent) => {
    let contextExceeded = false;
    try {
      return await turn.harness.step(context.messages, signal, append);
    } catch (error) {
      contextExceeded = stepCause(error) === 'codex_context';
      throw error;
    } finally {
      if (turn.stopped?.()) {
        noteStoppedPrompt();
        // Flue settles as aborted only when its own runner abort arrives.
        // State can see Stop first. Give the outbox one bounded abort window.
        if (!signal.aborted && options?.signal) {
          const received = Promise.withResolvers<void>();
          const timer = setTimeout(received.resolve, 5000);
          signal.addEventListener('abort', () => received.resolve(), { once: true });
          try { await received.promise; } finally { clearTimeout(timer); }
        }
        stop.abort();
      }
      report = turn.takeReport(unspent);
      if (report?.ending) scope.lastEnding = report.ending;
      if (report?.refusal?.v === 1 && report.refusal.kind === 'plan_limit') {
        if (!turn.onPlanLimit) throw new SubscriptionPlanLimit();
        await turn.onPlanLimit();
      }
      if (report?.state === 'unknown') {
        if (report.refusal?.kind === 'renew') throw new EngineStepError('engine_credential_renewal');
        if (report.refusal?.kind === 'rejected') throw new EngineStepError('engine_credential_rejected');
        if (report.refusal?.kind === 'plan_limit') throw new SubscriptionPlanLimit();
        // A refused request has no usage. Preserve a specific context
        // failure from the driver without recording an invented count.
        if (!contextExceeded) throw new EngineStepError('engine_usage_unknown');
      } else if (report) record({ responseId: report.responseId, usage: reportedUsage(report) });
    }
  }, (error, fixed) => logStepFailure(turn, error, report, fixed));
};

export interface EngineInterceptorDependencies {
  /** The Agent object's env. */
  env(): unknown;
  configured(env: unknown): env is PlatformEnv;
  staged(turnJobId: string): SlackTurnInput | undefined;
  open(input: OpenEngineTurn): EngineTurn;
}

/**
 * Opens one engine turn around each agent operation of the Slack Agent whose
 * staged plan froze an engine's route. It reads nothing where no engine is
 * configured, and nothing but the staged plan for a Pi turn.
 */
export function createNativeEngineInterceptor(given: Partial<EngineInterceptorDependencies> = {}): FlueExecutionInterceptor {
  const { env = agentObjectEnv, configured = standaloneEnginesConfigured, staged = readStagedSlackTurnInput, open = openEngineTurn } = given;
  return async (operation, context, next) => {
    const observedEnv = env();
    const claude = currentHostedAttempt();
    const hosted = (claude || scheduledEngineTurn()) && engineCatalogAttempt();
    const platformEnv = hosted ? hosted.env : configured(observedEnv) ? observedEnv : undefined;
    if (claude && !platformEnv) {
      claude.report('engine', 'object_scope');
      throw new Error('Slack turn access ended.');
    }
    if (!platformEnv) return next();
    // An operation nested in the turn's own shares its engine.
    if (operation.type !== 'agent' || turns.getStore()) return next();
    if (context.agentName === CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME) {
      const turn = scheduledEngineTurn();
      if (!turn) return next();
      if (context.instanceId !== turn.instanceId || context.submissionId !== turn.submissionId) throw new Error('Wrong occurrence.');
      registerNativeEngineModel(turn.engine, turn.modelId);
      try { return await withEngineTurn(turn, next); }
      finally { await turn.close(); }
    }
    if (context.agentName !== CHICKPEA_SLACK_AGENT_NAME) return next();
    const observed = currentFlueObservationContext();
    const { instanceId, submissionId } = context;
    if (!observed?.target || !instanceId || !submissionId) {
      claude?.report('engine', !observed?.target ? 'active_turn' : !instanceId ? 'instance' : 'submission');
      return next();
    }
    const { turnJobId } = observed.target;
    let input;
    try { input = staged(turnJobId); }
    catch (error) {
      claude?.report('engine', 'stage_read');
      throw error;
    }
    const plan = input?.runtimePlan;
    const route = plan?.runtimeModelRoute;
    if (!plan?.runtimeModel || route?.source !== 'native_engine') {
      claude?.report('engine', !plan ? 'stage_missing' : !plan.runtimeModel ? 'runtime_model' : 'runtime_source');
      return next();
    }
    if (claude) {
      const refuse = (reason: HostedReason) => {
        claude.report('engine', reason);
        return new Error('Slack turn access ended.');
      };
      if (instanceId !== claude.instanceId) throw refuse('instance');
      if (submissionId !== claude.submissionId) throw refuse('submission');
      if (turnJobId !== claude.turnJobId) throw refuse('active_turn');
      if (input?.early) throw refuse('early');
      if (plan.harnessRevision !== claude.plan.harnessRevision) throw refuse('harness_revision');
      if (!await claude.refresh('engine')) throw new Error('Slack turn access ended.');
    } else await requireEngineAdmission(platformEnv);
    // The render resolves the model at once, so its provider exists before the render does.
    registerNativeEngineModel(route.engine, plan.runtimeModel.slice(route.engine.length + 1));
    const turn = open({
      env: platformEnv, plan, turnJobId, instanceId, submissionId,
      ...(input?.early ? { early: input.early } : {}),
      ...(input?.shadow ? { shadow: input.shadow } : {}),
    });
    try {
      return await withEngineTurn(turn, next);
    } finally {
      await turn.close();
    }
  };
}

export const engineTurnInterceptor = createNativeEngineInterceptor();
