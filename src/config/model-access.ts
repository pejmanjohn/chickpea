/**
 * Run-scoped model access.
 *
 * The provider registry holds only credential-free providers, so no isolate
 * carries a model key between runs. A trusted host binds the run's frozen,
 * non-secret grant to an async-context cell: the model-access interceptor at
 * each top-level Flue `agent` operation (every attempt, including a resumed
 * one), or `withModelAccess` around a stateless call. The configured resolver
 * turns the grant into the installation's key once per attempt, and
 * Chickpea's provider proxy injects that key on every request. With no cell,
 * or a cell for another provider, a request is refused before it leaves the
 * process, whatever keys the deployment holds. On a deployment serving many
 * installations the host's admission check is asked when an attempt starts
 * and before every request the proxy sends (each step, retry, compaction and
 * stateless call), so a suspended or ended installation starts no attempt and
 * sends no further request (see installation-admission.ts). A grant Chickpea
 * pays for is also admitted against the installation's credits before each
 * request and charged once when it finishes (see platform-funding.ts).
 */
import { NamedError } from '../core-error.ts';
import { errorKind } from '../observability/error-facts.ts';
import { AsyncLocalStorage } from 'node:async_hooks';

import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Model,
  type OpenAICompletionsCompat,
  type StreamOptions,
} from '@earendil-works/pi-ai';
import type { FlueExecutionContext, FlueExecutionInterceptor, FlueObservation, LlmTurnPurpose } from '@flue/runtime';

import { hostedRefusal } from './hosted-refusal.ts';
import { CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME } from '../agents/names.ts';
import { requireInstallationAdmitted } from './installation-admission.ts';
import { deploymentServesManyInstallations, installationScopeOf } from './installation-scope.ts';
import {
  admitRunTask,
  chargePlatformRequest,
  platformFundingConfigured,
  platformFundingRefusalError,
  postRunFee,
  requirePlatformFundingAdmitted,
  type FeePost,
  type PlatformFundedModel,
  type PlatformFundingRefusal,
} from './platform-funding.ts';
import { PROVIDER_KEY_IDS } from './provider-key-ids.ts';
import type { PlatformEnv } from './state-backend.ts';
import {
  clearedToolResults,
  toolResultClearing,
  withToolResultClearing,
  type ToolResultClearing,
} from './tool-result-clearing.ts';
import type { PromptCacheScope } from '../agents/openai-prompt-cache.ts';
import type { SharedPrefixDecision, SharedPrefixId } from '../agents/shared-prefix.ts';
import {
  ANTHROPIC_COMPAT_PROVIDER_ID,
  OPENAI_PLATFORM_COMPAT_PROVIDER_ID,
  isRevisionedAlias,
} from '../model-catalog/provider-alias.ts';
import { timeReplyFetch } from '../usage/response-metadata.ts';
import { modelStepProbe, type ModelStepProbe } from '../observability/runtime-latency.ts';
import { isRecord } from '../security/content-validation.ts';
import {
  mediaType,
  modelRequestRecord,
  NO_PROVIDER_REPORT,
  providerReportReader,
  readEventData,
  usageInstallationId,
  type ModelRequestAttribution,
  type ModelRequestEnd,
  type ModelRequestFundingSource,
  type ModelRequestPurpose,
  type ModelRequestRecord,
  type ProviderReportReader,
} from '../usage/model-requests.ts';
import { canonicalPriceProviderId, priceCatalogFor } from '../usage/pricing/catalog.ts';
import type { FeeRun, RunKind } from '../usage/run-fees.ts';
import type { ImageCallResult } from '../images/openai-images-client.ts';
import { imagePrice, sentImageRequestRecord } from '../images/request-record.ts';

/**
 * Providers whose key comes from the run's installation. `local-stub` is the
 * offline verifiers' standalone lane; a deployment serving many installations
 * never resolves it.
 */
export const MODEL_ACCESS_PROVIDER_IDS = [...PROVIDER_KEY_IDS, 'local-stub'] as const;
export type ModelAccessProviderId = (typeof MODEL_ACCESS_PROVIDER_IDS)[number];

/** Frozen and non-secret: what a run may use, never the key itself. */
export interface ModelAccessGrant {
  readonly installationId: string;
  readonly providerId: ModelAccessProviderId;
  readonly credentialRefId: string;
  readonly credentialVersion: number;
  /** The submission or stateless call this grant was bound for. */
  readonly runId: string;
  readonly fundingSource: ModelRequestFundingSource;
}

/** Ephemeral call configuration. Never persisted, logged, or exposed to tools. */
export interface ResolvedModelAccess {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface ModelAccessResolver {
  /**
   * The installation's access for a grant, read through `env`, the trusted
   * env of the grant's installation. Rejects a grant whose credential was
   * rotated or deleted rather than returning another version's key.
   */
  resolve(grant: ModelAccessGrant, env: PlatformEnv | undefined): Promise<ResolvedModelAccess>;
}

export type ModelAccessErrorCode =
  | 'scope_missing'
  | 'provider_mismatch'
  | 'installation_mismatch'
  | 'provider_not_offered'
  | 'funding_not_offered'
  | 'deployment_key_present';

export class ModelAccessError extends NamedError {
  readonly code: ModelAccessErrorCode;

  constructor(code: ModelAccessErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

interface BoundAccess {
  readonly route?: FrozenRoute | undefined;
  readonly grant: ModelAccessGrant;
  readonly access: ResolvedModelAccess;
}

/**
 * One attempt's access by provider (empty when it has none), the instance it
 * was bound for, and whether its deployment serves many installations, which
 * the proxy reads instead of any process-wide setting. A hosted cell names
 * its installation, whose admission each request the proxy sends asks again.
 */
type ScheduledTurn = import('../routines/engine-turn.ts').ScheduledTurn;

interface ModelAccessCell {
  readonly sessionPrompt?: { operationId: string; conversationId: string };
  readonly claude?: import('../agents/hosted-attempt.ts').HostedAttempt;
  readonly frozenSelection: boolean;
  readonly occurrence?: ScheduledTurn;
  readonly earlyRequest?: { id?: string };
  readonly engineModel?: string | undefined;
  readonly instanceId: string | undefined;
  readonly hosted: boolean;
  readonly installationId: string | undefined;
  readonly bound: ReadonlyMap<ModelAccessProviderId, BoundAccess>;
  readonly env: PlatformEnv | undefined;
  readonly attribution: ModelRequestAttribution;
  readonly purpose: ModelRequestPurpose;
  readonly compactionTurns: Set<string>;
  readonly fees: RunFees | undefined;
  /** Each finished request's usage record write while it is in flight (see runInCell). */
  readonly records: Set<Promise<void>>;
  /**
   * Who admitted this attempt's platform-funded requests: once the host
   * itself has, later ones ask as `continue`; after a cached answer, the
   * next one asks the host.
   */
  readonly runAdmission: { by: 'none' | 'cache' | 'host' };
}

class RunFees {
  readonly #kind: RunKind;
  readonly #run: Omit<FeePost, 'tier'>;
  #taskFee: 'unposted' | Promise<void> | 'posted' | { readonly refused: PlatformFundingRefusal } = 'unposted';
  #admission: Promise<void> | undefined;
  /** Set by the attempt's sandbox, the one place that knows which repository credentials minted. */
  repositoryShell = false;

  constructor(kind: RunKind, run: Omit<FeePost, 'tier'>) {
    this.#kind = kind;
    this.#run = run;
  }

  get feeRun(): FeeRun {
    return this.#kind === 'scheduled'
      ? { kind: 'scheduled' }
      : { kind: 'interactive', repositoryShell: this.repositoryShell };
  }

  /** Throws the refusal once the task is refused, by the attempt's one admission or by its post. */
  throwIfRefused(): void {
    const fee = this.#taskFee;
    if (typeof fee === 'object' && 'refused' in fee) throw platformFundingRefusalError(fee.refused);
  }

  /** A routine is a task from its start, so it is admitted as one before its first request. */
  async beforeRequest(): Promise<void> {
    if (this.#kind === 'scheduled') await this.requireTaskAdmitted();
    else this.throwIfRefused();
  }

  /** Parallel calls await the same admission in flight, so the host is asked once. */
  async requireTaskAdmitted(): Promise<void> {
    this.#admission ??= this.#admitTask();
    await this.#admission;
    this.throwIfRefused();
  }

  async #admitTask(): Promise<void> {
    const admission = await admitRunTask(this.#run);
    if (admission !== 'admitted') this.#taskFee = { refused: admission };
  }

  chatFee?: ReturnType<typeof postRunFee>;
  postChatFee() {
    this.chatFee ??= postRunFee({ ...this.#run, tier: 'chat' });
  }

  /** One post per run; a refusal is only recorded, and the proxy throws it before the next request. */
  postTaskFee(): Promise<void> {
    if (this.#taskFee === 'unposted') this.#taskFee = this.#postTaskFee();
    return this.#taskFee instanceof Promise ? this.#taskFee : Promise.resolve();
  }

  async #postTaskFee(): Promise<void> {
    const outcome = await postRunFee({ ...this.#run, tier: 'task' });
    this.#taskFee = outcome.kind === 'refused'
      ? { refused: outcome.cause ? { kind: 'credits_exhausted', cause: outcome.cause } : { kind: 'credits_exhausted' } }
      : outcome.kind === 'unanswered' ? 'unposted' : 'posted';
  }
}

export type ModelRequestRecorder = (record: ModelRequestRecord, env: PlatformEnv | undefined) => Promise<unknown>;

const RECORD_BUDGET_MS = 2_000;

const cells = new AsyncLocalStorage<ModelAccessCell>();
// A prompt's async scope ends before the submission's. Never release its
// binding to a sibling or a later prompt on the same minted attempt.
const boundPrompts = new WeakSet<NonNullable<ModelAccessCell['claude'] | ModelAccessCell['occurrence']>>();
export function engineCatalogAttempt(): { env: PlatformEnv | undefined; model: string | undefined } | undefined {
  const cell = cells.getStore();
  if (cell?.hosted) return { env: cell.env, model: cell.occurrence || currentHostedAttempt()?.live() ? cell.engineModel : undefined };
}

export function currentHostedAttempt() {
  const cell = cells.getStore();
  return cell?.purpose === 'reply' ? cell.claude : undefined;
}

export const scheduledEngineTurn = () => cells.getStore()?.occurrence;
let resolver: ModelAccessResolver | undefined;
let recorder: ModelRequestRecorder | undefined;

/** The composition seam: the deployment's resolver, installed before any model call. */
export function configureModelAccessResolver(next: ModelAccessResolver): void {
  resolver = next;
}

export function modelAccessResolverConfigured(): boolean {
  return resolver !== undefined;
}

export function configureModelRequestRecorder(next: ModelRequestRecorder): void {
  recorder = next;
}

export function modelRequestRecorderConfigured(): boolean {
  return recorder !== undefined;
}

function requireResolver(): ModelAccessResolver {
  if (!resolver) throw new Error('No model access resolver is configured.');
  return resolver;
}

/** The installation-supplied provider a registered provider id routes for, if any. */
export function modelAccessProviderId(providerId: string): ModelAccessProviderId | undefined {
  if (isModelAccessProviderId(providerId)) return providerId;
  switch (providerId) {
    case ANTHROPIC_COMPAT_PROVIDER_ID:
      return 'anthropic';
    case OPENAI_PLATFORM_COMPAT_PROVIDER_ID:
      return 'openai';
  }
  if (isRevisionedAlias('anthropic', providerId)) return 'anthropic';
  if (isRevisionedAlias('openaiPlatform', providerId)) return 'openai';
  return undefined;
}

export function isModelAccessProviderId(value: unknown): value is ModelAccessProviderId {
  return (MODEL_ACCESS_PROVIDER_IDS as readonly unknown[]).includes(value);
}

/** The provider part of a `provider/model` specifier. */
export function providerPrefix(model: string): string {
  const separator = model.indexOf('/');
  return separator > 0 ? model.slice(0, separator) : model;
}

type FrozenRoute = import('./model-routing.ts').FrozenModelRoute;
type FrozenToolSelections = import('./model-route-record.ts').FrozenToolSelections;

/** Only this worker attempt may reuse the route checked while binding its grant. */
export async function currentCodingRoute(instanceId: string, model: string) {
  const cell = cells.getStore();
  if (cell?.instanceId !== instanceId || !cell.frozenSelection) return;
  const provider = providerPrefix(model);
  if (provider !== 'anthropic' && provider !== 'openai') return;
  const route = cell.bound.get(provider)?.route;
  if (!route) throw (await import('./installation-model-access.ts')).providerSetupRequired(provider);
  return route;
}

/** Every key-backed call crosses this gate, including custom host resolvers. */
async function keyRoute(grant: ModelAccessGrant, env: PlatformEnv | undefined, frozen?: FrozenRoute | FrozenToolSelections) {
  const { stateModelRoute, toolModelRoute, workspaceVendor, validateFrozenRoute } = await import('./model-routing.ts');
  const { providerId } = grant;
  if (!workspaceVendor(providerId)) return;
  const installation = installationScopeOf(env);
  if (installation && installation.installationId !== grant.installationId) {
    throw new ModelAccessError('installation_mismatch', 'This grant belongs to another installation.');
  }
  // An admitted turn has already selected its route. A new independent
  // request must establish its own selection before the resolver runs.
  const route = !frozen ? await stateModelRoute(providerId + '/', env, undefined, grant.fundingSource)
    : 'provider' in frozen ? frozen : await toolModelRoute(providerId, frozen, env, grant.fundingSource);
  if (route?.harness === 'standard' && (route.payer === 'platform-credit') !== (grant.fundingSource === 'platform')) {
    throw new ModelAccessError('funding_not_offered', 'This funding source is unavailable.');
  }
  if (!route || route.provider !== providerId || !validateFrozenRoute(route, env) || route.harness !== 'standard' ||
      (route.connection && route.connection.ref !== grant.credentialRefId)) {
    throw (await import('./installation-model-access.ts')).providerSetupRequired(providerId);
  }
  return route;
}

async function resolveAccess(grant: ModelAccessGrant, env: PlatformEnv | undefined, frozen?: FrozenRoute | FrozenToolSelections) {
  const route = await keyRoute(grant, env, frozen);
  const access = await requireResolver().resolve(grant, env);
  return { grant, access, route };
}

/** What the trusted host knows about one attempt before its first model call. */
export type AttemptModelAccess = {
  readonly toolSelections?: FrozenToolSelections;
  readonly modelRoute?: FrozenRoute;
  readonly runId?: string;
  readonly runKind?: RunKind;
} & (
  | { readonly env: PlatformEnv | undefined; readonly engineModel: string; readonly occurrence?: ScheduledTurn; readonly earlyRequestId?: string; readonly agentId: string }
  /** The grant persisted with the attempt's run. */
  | { readonly env: PlatformEnv | undefined; readonly grant: ModelAccessGrant; readonly agentId?: string }
  /** The run's model brings its own deployment credential (standalone lanes only). */
  | { readonly env: PlatformEnv | undefined; readonly deploymentLane: true; readonly agentId?: string }
  /** An agent with no persisted run of its own (the coding worker). */
  | { readonly env: PlatformEnv | undefined; readonly agentId?: string }
);

export interface ModelAccessInterceptorOptions {
  /** The attempt's run, from trusted persisted state; never from model-visible input. */
  lookup(context: FlueExecutionContext): Promise<AttemptModelAccess>;
  /**
   * Standalone only: the one installation's current grants, for an agent
   * with no persisted run of its own. It is today's live key read.
   */
  installationGrants(env: PlatformEnv | undefined, runId: string, selections?: FrozenToolSelections): Promise<readonly ModelAccessGrant[]>;
}

// Flue supplies submissionId on the outer operation only. Its root session
// prompt and model operations share a separate operation and conversation.
function hostedContextRefusal(
  cell: ModelAccessCell, context: FlueExecutionContext,
  operation: Extract<Parameters<FlueExecutionInterceptor>[0], { type: 'model' | 'agent' }>,
) {
  const attempt = cell.claude ?? cell.occurrence!;
  if (context.instanceId !== attempt.instanceId) return 'instance';
  if (context.submissionId !== undefined && context.submissionId !== attempt.submissionId) return 'submission';
  if (context.agentName !== (cell.occurrence ? CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME : 'chickpea-slack-v2')) return 'agent';
  const prompt = cell.sessionPrompt;
  if (operation.type === 'model' && !prompt) return 'no_prompt';
  if (operation.type === 'agent' && (boundPrompts.has(attempt) || operation.operationKind !== 'prompt')) return 'submission';
  if (context.harness !== 'default') return 'harness';
  if (context.session !== 'default') return 'session';
  if (context.taskId !== undefined) return 'task';
  const operationId = operation.type === 'agent' ? operation.operationId : prompt?.operationId;
  if (!context.operationId || context.operationId !== operationId) return 'operation';
  if (!context.conversationId || (prompt && context.conversationId !== prompt.conversationId)) return 'conversation';
}

function modelScopeError() {
  return new ModelAccessError('scope_missing', 'No model access is in scope for this model call.');
}

/**
 * Binds each top-level agent operation to its run's grant. Ordinary nested
 * operations share their instance's cell. A hosted subscription permits
 * only the bound submission and its own root session prompt.
 */
export function createModelAccessInterceptor(
  options: ModelAccessInterceptorOptions,
): FlueExecutionInterceptor {
  return async (operation, context, next) => {
    if (operation.type === 'model') {
      const cell = cells.getStore();
      const claude = cell?.claude;
      if (claude) {
        const reason = hostedContextRefusal(cell, context, operation);
        if (reason) claude.report('model', reason);
        if (reason || !await claude.refresh('model')) throw modelScopeError();
        if (cell.compactionTurns.has(operation.turnId)) {
          claude.report('model', 'compaction');
          throw modelScopeError();
        }
      }
      if (cell?.hosted && cell.occurrence && hostedContextRefusal(cell, context, operation)) throw modelScopeError();
      if (!cell || (cell.hosted && cell.bound.size === 0 && !cell.occurrence && !currentHostedAttempt())) {
        if (cell?.hosted || context.agentName === 'chickpea-slack-v2') {
          try {
            const { currentFlueObservationContext } = await import('../work/model-invocation.ts');
            const env = cell?.env ?? (await import('../agents/turn-input.ts')).agentObjectEnv() as PlatformEnv;
            if (cell?.hosted || deploymentServesManyInstallations(env)) {
              hostedRefusal('model', cell ? 'no_attempt' : 'no_cell', currentFlueObservationContext()?.target?.turnJobId, env, currentFlueObservationContext()?.submissionId);
            }
          } catch { /* Preserve the original scope error. */ }
        }
        throw modelScopeError();
      }
      if (!cell.compactionTurns.delete(operation.turnId)) return next();
      return cells.run(Object.freeze({ ...cell, purpose: 'compaction' }), next);
    }
    const active = cells.getStore();
    if (operation.type === 'tool' && (active?.claude || active?.hosted && active.occurrence) &&
        (operation.toolName.startsWith('workspace_') ||
          ['generate_image', 'recover_image'].includes(operation.toolName))) {
      active.claude?.report('tool', 'restricted_tool');
      throw modelScopeError();
    }
    if (operation.type !== 'agent') return next();
    if (active?.claude || active?.hosted && active.occurrence) {
      const reason = hostedContextRefusal(active, context, operation);
      if (reason) {
        active.claude?.report('agent', reason);
        throw modelScopeError();
      }
      boundPrompts.add(active.claude ?? active.occurrence!);
      const sessionPrompt = { operationId: operation.operationId, conversationId: context.conversationId! };
      return cells.run({ ...active, sessionPrompt }, next);
    }
    if (active && (context.instanceId === undefined || context.instanceId === active.instanceId)) return next();
    const attempt = await options.lookup(context);
    const hosted = deploymentServesManyInstallations(attempt.env);
    // A new, retried or resumed attempt, before anything is decrypted.
    const installationId = hosted ? installationScopeOf(attempt.env)?.installationId : undefined;
    const claude = hosted && 'engineModel' in attempt && !attempt.occurrence
      ? (await import('../agents/hosted-attempt.ts')).takeAttempt(attempt, context) : undefined;
    if (installationId && !claude) await requireInstallationAdmitted(installationId);
    const runId = attempt.runId ?? context.submissionId ?? context.instanceId ?? 'attempt';
    let grants: readonly ModelAccessGrant[] = [];
    if ('grant' in attempt) {
      grants = [attempt.grant];
    } else if (!('engineModel' in attempt) && !('deploymentLane' in attempt) && !hosted) {
      grants = await options.installationGrants(attempt.env, runId, attempt.toolSelections);
    }
    const cell = await resolveCell(
      grants, attempt.env, hosted, context.instanceId, runId, attempt.agentId ?? null, 'reply', attempt.runKind,
      'engineModel' in attempt ? attempt.engineModel : undefined,
      'earlyRequestId' in attempt ? attempt.earlyRequestId : undefined,
      attempt.modelRoute ?? attempt.toolSelections,
    );
    if (claude && !await claude.refresh('bind')) throw providerNotOffered(claude.plan.harness);
    // Hosted subscriptions post only once the companion has accepted the claim.
    if (!claude && !('occurrence' in attempt)) cell.fees?.postChatFee();
    try {
      if (claude) return await runInCell({ ...cell, claude }, next);
      return await runInCell('occurrence' in attempt ? { ...cell, occurrence: attempt.occurrence } : cell, next);
    } finally {
      claude?.close();
      await cell.fees?.chatFee;
    }
  };
}

/**
 * Runs `fn` with `cell` bound and ends once every usage record its requests
 * started is written or out of budget: a request's caller reads its result
 * before that write (see forwardStream), and the attempt settles after it.
 */
async function runInCell<T>(cell: ModelAccessCell, fn: () => Promise<T>): Promise<T> {
  try {
    return await cells.run(cell, fn);
  } finally {
    while (cell.records.size > 0) await Promise.all(cell.records);
  }
}

export function currentRunFees(): RunFees | undefined {
  const cell = cells.getStore();
  return cell?.purpose === 'reply' ? cell.fees : undefined;
}

/** Whether the attempt's shell reaches a granted repository, which makes running it a task. */
export function setRunRepositoryShell(reaches: boolean): void {
  const fees = currentRunFees();
  if (fees) fees.repositoryShell = reaches;
}

/**
 * Flue's model operation does not say a turn is a compaction; its
 * `turn_request` observation does, emitted synchronously in the attempt's
 * context just before that turn's model operation.
 */
export function observeModelAccess(event: FlueObservation): void {
  if (event.type !== 'turn_request' || !COMPACTION_TURN[event.purpose]) return;
  cells.getStore()?.compactionTurns.add(event.turnId);
}

const COMPACTION_TURN: Readonly<Record<LlmTurnPurpose, boolean>> = {
  agent: false,
  compaction: true,
  compaction_prefix: true,
};

export function withModelRequestPurpose<T>(purpose: ModelRequestPurpose, fn: () => Promise<T>): Promise<T> {
  const cell = cells.getStore();
  return cell ? cells.run(Object.freeze({ ...cell, purpose }), fn) : fn();
}

export function currentImageAttempt() {
  const cell = cells.getStore();
  if (cell?.instanceId && !cell.hosted) return { instanceId: cell.instanceId, attribution: cell.attribution };
}

export function currentModelAccessRunId(): string | undefined {
  return cells.getStore()?.attribution.runId;
}

export function currentModelRequestPurpose(): ModelRequestPurpose | undefined {
  return cells.getStore()?.purpose;
}

/** A stateless call runs inside an explicit grant, resolved once. */
export async function withModelAccess<T>(
  grant: ModelAccessGrant,
  env: PlatformEnv | undefined,
  purpose: ModelRequestPurpose,
  fn: () => Promise<T>,
  frozen?: FrozenRoute,
): Promise<T> {
  const hosted = deploymentServesManyInstallations(env);
  return runInCell(await resolveCell([grant], env, hosted, undefined, grant.runId, null, purpose, undefined, undefined, undefined, frozen), fn);
}

/**
 * A stateless call on a lane that brings its own deployment credential
 * (Workers AI, a subscription): offered only on standalone.
 */
export async function withDeploymentLane<T>(
  env: PlatformEnv | undefined,
  runId: string,
  purpose: ModelRequestPurpose,
  fn: () => Promise<T>,
): Promise<T> {
  if (deploymentServesManyInstallations(env)) throw providerNotOffered('this provider');
  return runInCell(await resolveCell([], env, false, undefined, runId, null, purpose), fn);
}

export type ImageEndpointFetch = (
  path: string,
  init: { readonly headers: Readonly<Record<string, string>>; readonly body: BodyInit; readonly signal: AbortSignal },
) => Promise<Response>;

export interface ImageModelRequest {
  readonly modelRoute?: FrozenRoute;
  readonly grant: ModelAccessGrant;
  readonly env: PlatformEnv | undefined;
  readonly model: string;
  readonly defaultBaseUrl: string;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Refusals throw before `call` runs. Once `call` fetches, the request is
 * recorded and, when Chickpea pays, charged once; a `call` that never
 * fetches is neither recorded nor charged.
 */
export async function sendImageRequest(
  request: ImageModelRequest,
  call: (fetch: ImageEndpointFetch, endpoint: string) => Promise<ImageCallResult>,
): Promise<ImageCallResult> {
  const { grant, env, model } = request;
  const installationId = deploymentServesManyInstallations(env) ? installationScopeOf(env)?.installationId : undefined;
  if (installationId) await requireInstallationAdmitted(installationId);
  const platformGrant = grant.fundingSource === 'platform' ? grant : undefined;
  if (platformGrant) {
    if (!imagePrice(grant.providerId, model, Date.now())) throw unpricedModel();
    await admitPlatformRequest(cells.getStore(), platformGrant, { provider: grant.providerId, model });
  }
  const { access, route } = await resolveAccess(grant, env, request.modelRoute);
  const endpoint = (access.baseUrl ?? request.defaultBaseUrl).replace(/\/+$/, '');
  if (!keySafeEndpoint(endpoint)) return { ok: false, reason: 'misconfigured', detail: 'invalid_base_url' };
  const fetchImpl = request.fetchImpl ?? fetch;
  let sent = false;
  const result = await call(async (path, init) => {
    if (route) await keyRoute(grant, env, request.modelRoute);
    sent = true;
    return fetchImpl(`${endpoint}${path}`, {
      method: 'POST',
      headers: { ...init.headers, ...access.headers, authorization: `Bearer ${access.apiKey}` },
      body: init.body,
      // workerd refuses `redirect: 'error'` before the request leaves; the
      // caller refuses a redirect by its status instead.
      redirect: 'manual',
      signal: init.signal,
    });
  }, endpoint);
  if (!sent) return result;
  const sentRequest: SentRequest = {
    requestId: crypto.randomUUID(), route: grant.providerId, model, fundingSource: grant.fundingSource,
  };
  const attribution = cells.getStore()?.attribution ?? {
    installationId: usageInstallationId(env), runId: grant.runId, attemptId: crypto.randomUUID(), agentId: null,
  };
  const { charged, recorded } = settleRecord(env, sentRequest, platformGrant, null, () => sentImageRequestRecord({
    requestId: sentRequest.requestId, attribution, provider: grant.providerId, model,
    fundingSource: grant.fundingSource, result, finishedAt: Date.now(),
  }));
  await Promise.all([charged, recorded]);
  return result;
}

function keySafeEndpoint(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
}

async function resolveCell(
  grants: readonly ModelAccessGrant[],
  env: PlatformEnv | undefined,
  hosted: boolean,
  instanceId: string | undefined,
  runId: string,
  agentId: string | null,
  purpose: ModelRequestPurpose,
  runKind?: RunKind,
  engineModel?: string,
  earlyRequestId?: string,
  frozen?: FrozenRoute | FrozenToolSelections,
): Promise<ModelAccessCell> {
  const bound = new Map<ModelAccessProviderId, BoundAccess>();
  for (const grant of grants) {
    const current = await resolveAccess(grant, env, frozen);
    bound.set(grant.providerId, Object.freeze(current));
  }
  const installationId = hosted ? installationScopeOf(env)?.installationId : undefined;
  const attribution = Object.freeze({
    installationId: usageInstallationId(env),
    runId,
    attemptId: crypto.randomUUID(),
    agentId,
  });
  const fees = installationId && runKind && purpose === 'reply' && platformFundingConfigured()
    ? new RunFees(runKind, { installationId, runId, agentId })
    : undefined;
  return Object.freeze({
    ...(earlyRequestId ? { earlyRequest: { id: earlyRequestId } } : {}),
    frozenSelection: frozen !== undefined,
    engineModel, instanceId, hosted, installationId, bound, env, attribution, purpose, compactionTurns: new Set<string>(), fees,
    records: new Set<Promise<void>>(), runAdmission: { by: 'none' as ModelAccessCell['runAdmission']['by'] },
  });
}

function providerNotOffered(provider: string): ModelAccessError {
  return new ModelAccessError(
    'provider_not_offered',
    `Model provider ${provider} is not offered on a deployment serving many installations.`,
  );
}

interface ModelAccessRequest<TModel, TOptions> {
  model: TModel;
  options: TOptions;
  /** The provider's stream with the injected key removed from any error text. */
  redact(stream: AssistantMessageEventStream): AssistantMessageEventStream;
  /**
   * Sends the request once the cell's installation is admitted (cached for
   * 30 seconds) and, when Chickpea pays the provider, once the installation's
   * credits admit it. `start` receives the model to send: a platform-funded
   * OpenRouter model is capped at the price the request is charged. Refused,
   * nothing is sent and the stream ends in an error, as a provider failure
   * would; a customer-funded request of a cell with no installation sends at once.
   */
  send(start: (model: TModel) => AssistantMessageEventStream): AssistantMessageEventStream;
}

type SentRequest = Pick<ModelRequestEnd, 'requestId' | 'route' | 'model' | 'fundingSource'>;

interface PayloadRequest {
  readonly requestId: string;
  /** The model pi-ai builds the request for, endpoint included. */
  readonly model: Model<Api>;
  readonly scope: PromptCacheScope;
  readonly purpose: ModelRequestPurpose;
}

/** Core's payload hooks for one provider, which run after the caller's in this order. */
interface PayloadMode {
  pin?(payload: Record<string, unknown>): Record<string, unknown>;
  /** Sets the cache breakpoints that let a Slack turn read a prefix other threads wrote. */
  sharePrefix?(payload: Record<string, unknown>, request: PayloadRequest): Promise<SharedPrefixDecision>;
}

interface ListPriceMode extends PayloadMode {
  pin(payload: Record<string, unknown>): Record<string, unknown>;
  readonly listPricedServiceTiers: readonly string[];
  readonly listPricedInferenceGeos: readonly string[];
}

type PayloadSharer = (
  payload: Record<string, unknown>,
  request: PayloadRequest,
) => SharedPrefixDecision | Promise<SharedPrefixDecision>;

/**
 * Loaded on first use: every module the shared instructions come from
 * imports this one. Without it the request goes out as built.
 */
function lazySharing(load: () => Promise<PayloadSharer>): NonNullable<PayloadMode['sharePrefix']> {
  return async (payload, request) => {
    const share = await load().catch((error: unknown) => {
      console.warn('[chickpea] shared prompt prefix unavailable', { error: errorKind(error) });
      return undefined;
    });
    return share ? share(payload, request) : { payload, sharedPrefix: null };
  };
}

const shareOpenAIPrefix = lazySharing(async () => (await import('../agents/openai-prompt-cache.ts')).shareOpenAIPromptCache);

const LIST_PRICE_MODES = {
  anthropic: {
    pin: ({ inference_geo: _geo, speed: _speed, ...payload }) => ({ ...payload, service_tier: 'standard_only' }),
    sharePrefix: lazySharing(async () => {
      const { sharePromptPrefix } = await import('../agents/shared-prefix.ts');
      return (payload, request) => sharePromptPrefix(payload, request.requestId);
    }),
    listPricedServiceTiers: ['standard'],
    // Older models serve without a region and report `not_available`.
    listPricedInferenceGeos: ['global', 'not_available'],
  },
  openai: {
    // The default, `auto`, takes the project's tier, which can be a priced one.
    pin: (payload) => ({ ...payload, service_tier: 'default' }),
    sharePrefix: shareOpenAIPrefix,
    listPricedServiceTiers: ['default'],
    listPricedInferenceGeos: [],
  },
} satisfies Record<string, ListPriceMode>;

/** A customer-funded request is never pinned; only its prompt cache is shared. */
const CUSTOMER_PAYLOAD_MODES: Partial<Record<ModelAccessProviderId, PayloadMode>> = {
  openai: { sharePrefix: shareOpenAIPrefix },
};

type ListPricedProvider = keyof typeof LIST_PRICE_MODES;

function listPricedProvider(providerId: string): ListPricedProvider | undefined {
  return Object.hasOwn(LIST_PRICE_MODES, providerId) ? providerId as ListPricedProvider : undefined;
}

interface FirstTextEvent {
  /** Only event data that contains it is parsed. */
  readonly marker: string;
  text(event: Record<string, unknown>): unknown;
}

/** The streamed event that carries a provider's answer text, as its API sends it. */
const FIRST_TEXT_EVENTS: Partial<Record<ModelAccessProviderId, FirstTextEvent>> = {
  anthropic: {
    marker: '"text_delta"',
    text: (event) =>
      event.type === 'content_block_delta' && isRecord(event.delta) && event.delta.type === 'text_delta'
        ? event.delta.text
        : undefined,
  },
  openai: {
    marker: '"response.output_text.delta"',
    text: (event) => (event.type === 'response.output_text.delta' ? event.delta : undefined),
  },
};

function carriesText(data: string, kind: FirstTextEvent): boolean {
  if (!data.includes(kind.marker)) return false;
  try {
    const event: unknown = JSON.parse(data);
    const text = isRecord(event) ? kind.text(event) : undefined;
    return typeof text === 'string' && text.length > 0;
  } catch {
    return false;
  }
}

/**
 * Calls `mark` when the provider's first answer text reaches this fetch. The
 * caller gets the provider's response itself at once; the scan reads a copy
 * of its body and stops at that text, so it never holds a byte the caller reads.
 */
function firstTextFetch(base: typeof fetch | undefined, kind: FirstTextEvent, mark: () => void): typeof fetch {
  return async (input, init) => {
    const response = await (base ?? globalThis.fetch)(input, init);
    const copy = response.ok && mediaType(response.headers) === 'text/event-stream' ? response.clone().body : null;
    if (copy) {
      void readEventData(copy, (data) => {
        if (!carriesText(data, kind)) return false;
        mark();
        return true;
      }).catch(() => undefined);
    }
    return response;
  };
}

/**
 * Passes pi-ai's parsed Anthropic events to the caller's observer, and reports
 * the provider's `input_transformations`: on `message_start`, and again on the
 * last `message_delta` after a mid-stream fallback to another model. Only a
 * request that sends the thinking binding beta gets one; pi-ai sends it where
 * it asks the provider to drop a thinking block that no longer matches.
 */
function inputTransformationsObserver(
  caller: StreamOptions['onProviderStreamEvent'],
  report: ModelStepProbe['inputTransformations'],
): NonNullable<StreamOptions['onProviderStreamEvent']> {
  return (event, model) => {
    if (isRecord(event)) {
      const reported = event.type === 'message_start' && isRecord(event.message)
        ? event.message.input_transformations
        : event.type === 'message_delta' ? event.input_transformations : undefined;
      if (Array.isArray(reported)) report(reported);
    }
    return caller?.(event, model);
  };
}

/**
 * The request the proxy of registered provider `registeredId` sends: the
 * cell's key, endpoint and headers injected over whatever the caller passed,
 * or a refusal before egress. Every request needs a cell; one on a lane that
 * brings its own credential is sent only through its authorized engine.
 */
export function modelAccessRequest<TModel extends Model<Api>, TOptions extends StreamOptions | undefined>(
  registeredId: string,
  model: TModel,
  options: TOptions,
): ModelAccessRequest<TModel, TOptions> {
  const cell = cells.getStore();
  if (!cell) throw new ModelAccessError('scope_missing', `No model access is in scope for provider ${registeredId}.`);
  if (cell.engineModel &&
      (cell.engineModel !== `${registeredId}/${model.id}` || registeredId !== model.provider)) {
    if (cell.claude) cell.claude.report('provider', 'model_mismatch');
    throw new ModelAccessError('provider_mismatch', 'The native engine does not answer this request.');
  }
  const providerId = modelAccessProviderId(registeredId);
  if (!providerId && cell.hosted && registeredId !== cell.occurrence?.engine && !(registeredId === cell.claude?.plan.harness && currentHostedAttempt()?.live())) {
    if (cell.claude && !currentHostedAttempt()) cell.claude.report('provider', 'compaction');
    throw providerNotOffered(registeredId);
  }
  const bound = providerId ? cell.bound.get(providerId) : undefined;
  if (providerId && !bound) {
    throw new ModelAccessError(
      cell.bound.size ? 'provider_mismatch' : 'scope_missing',
      `No model access is in scope for provider ${providerId}.`,
    );
  }
  // The first native request and orphan cleanup share the usage store's
  // idempotency key. Later permits and compactions have independent rows.
  const early = cell.purpose === 'reply' && cell.engineModel ? cell.earlyRequest : undefined;
  const request: SentRequest = {
    requestId: early?.id ?? crypto.randomUUID(),
    route: registeredId,
    model: model.id,
    fundingSource: bound?.grant.fundingSource ?? 'customer',
  };
  if (early) delete early.id;
  const sent = bound?.access.baseUrl ? { ...model, baseUrl: bound.access.baseUrl } : model;
  const platformGrant = bound?.grant.fundingSource === 'platform' ? bound.grant : undefined;
  const listPriced = platformGrant && listPricedProvider(platformGrant.providerId);
  const reporting = providerId === 'openrouter' ? 'openrouter' : listPriced;
  const reader = reporting && providerReportReader(reporting, options?.fetch);
  const probe = modelStepProbe();
  const firstText = providerId && FIRST_TEXT_EVENTS[providerId];
  const observedFetch = probe && firstText
    ? firstTextFetch(reader?.fetch ?? options?.fetch, firstText, probe.upstreamFirstText)
    : reader?.fetch;
  // pi-ai's Gemini adapter refuses any request that brings its own fetch, so a Gemini reply goes untimed.
  const timed = cell.purpose === 'reply' && model.api !== 'google-generative-ai';
  const sentFetch = timed ? timeReplyFetch(observedFetch ?? options?.fetch) : observedFetch;
  const onProviderStreamEvent = probe && providerId === 'anthropic'
    ? inputTransformationsObserver(options?.onProviderStreamEvent, probe.inputTransformations)
    : undefined;
  const payloadMode = platformGrant
    ? listPriced && LIST_PRICE_MODES[listPriced]
    : bound && CUSTOMER_PAYLOAD_MODES[bound.grant.providerId];
  // An Agent's own steps only: a compaction or a stateless call is one request with no tool history to clear.
  const clearing = bound?.grant.providerId === 'anthropic' && model.api === 'anthropic-messages' && cell.purpose === 'reply'
    ? toolResultClearing(cell.env)
    : undefined;
  const payloadHook = (payloadMode || clearing) && requestPayload(options?.onPayload, payloadMode || {}, clearing, {
    requestId: request.requestId,
    scope: { installationId: cell.attribution.installationId },
    purpose: cell.purpose,
  });
  const streamEvents = clearing && probe
    ? readClearing(onProviderStreamEvent ?? options?.onProviderStreamEvent, probe)
    : onProviderStreamEvent;
  const send = (start: (model: TModel) => AssistantMessageEventStream) =>
    sendRequest(cell, sent, request, platformGrant, reader, payloadHook, probe, model => {
      const clean = start(model);
      if (cell.purpose !== 'reply' || cell.engineModel) return clean;
      const target = createAssistantMessageEventStream();
      const fail = (error: unknown) => failStream(target, model, error);
      void import('../slack/answer-batch.ts').then(
        ({ batchAnswer }) => batchAnswer(clean, target, fail, cell.env, options?.signal),
        () => forwardStream(clean, target),
      ).catch(fail);
      return target;
    });
  if (!bound) return { model, options, redact: (stream) => stream, send };
  const { access } = bound;
  return {
    model: sent,
    options: {
      ...options,
      apiKey: access.apiKey,
      ...(access.headers ? { headers: { ...options?.headers, ...access.headers } } : {}),
      ...(sentFetch ? { fetch: sentFetch } : {}),
      ...(payloadHook ? { onPayload: payloadHook.onPayload } : {}),
      ...(streamEvents ? { onProviderStreamEvent: streamEvents } : {}),
    } as TOptions,
    redact: (stream) => withoutKeyInErrors(stream, access.apiKey),
    send,
  };
}

function sendRequest<TModel extends Model<Api>>(
  cell: ModelAccessCell,
  model: TModel,
  request: SentRequest,
  platformGrant: ModelAccessGrant | undefined,
  reader: ProviderReportReader | undefined,
  payloadHook: RequestPayload | undefined,
  probe: ModelStepProbe | undefined,
  start: (model: TModel) => AssistantMessageEventStream,
): AssistantMessageEventStream {
  const { installationId } = cell;
  const settle = recorder || platformGrant ? settleRequest(cell, request, platformGrant, reader, payloadHook, probe) : undefined;
  if (!installationId && !platformGrant) {
    const source = start(model);
    if (!settle) return source;
    const target = createAssistantMessageEventStream();
    void forwardStream(source, target, undefined, settle);
    return target;
  }
  const target = createAssistantMessageEventStream();
  void (async () => {
    let source: AssistantMessageEventStream;
    try {
      await cell.fees?.beforeRequest();
      if (cell.claude) {
        await cell.claude.admitted();
        if (!await cell.claude.refresh('provider')) throw providerNotOffered(cell.claude.plan.harness);
      } else if (installationId) await requireInstallationAdmitted(installationId);
      const ready = platformGrant ? await platformFundedModel(cell, platformGrant, model, request) : model;
      source = start(ready);
    } catch (error) {
      failStream(target, model, error);
      return;
    }
    await forwardStream(source, target, undefined, settle);
  })();
  return target;
}

/**
 * A platform-funded request's model, once it has a current list price to be
 * charged at and the installation's credits admit it. OpenRouter may serve a
 * model through several providers at different prices, so its request names
 * the most it may cost: the catalog price, which is the model maker's own.
 */
async function platformFundedModel<TModel extends Model<Api>>(
  cell: ModelAccessCell,
  grant: ModelAccessGrant,
  model: TModel,
  request: SentRequest,
): Promise<TModel> {
  const provider = canonicalPriceProviderId(request.route);
  const price = priceCatalogFor('standard_input_output', provider, request.model, Date.now());
  if (!price) throw unpricedModel();
  await admitPlatformRequest(cell, grant, { provider, model: request.model });
  // Credits price the requested model. Pi lets the Fable models fall back to an Opus with a different rate.
  if (provider === 'anthropic' && (model.compat as { allowedFallbackModels?: unknown[] } | undefined)?.allowedFallbackModels?.length) {
    return { ...model, compat: { ...model.compat, allowedFallbackModels: [] } };
  }
  if (provider !== 'openrouter') return model;
  // A long prompt is charged at the long-context rates, so the cap allows them.
  const perMillionTokens = (standard: number, longContext = 0) =>
    Math.max(standard, longContext) / price.rate.unitScale;
  const { rate } = price;
  return {
    ...model,
    compat: {
      ...model.compat,
      openRouterRouting: {
        ...(model.compat as OpenAICompletionsCompat | undefined)?.openRouterRouting,
        max_price: {
          prompt: perMillionTokens(rate.inputMicrosPerUnit, rate.longContext?.inputMicrosPerUnit),
          completion: perMillionTokens(rate.outputMicrosPerUnit, rate.longContext?.outputMicrosPerUnit),
        },
      },
    },
  };
}

async function admitPlatformRequest(
  cell: ModelAccessCell | undefined,
  grant: ModelAccessGrant,
  model: PlatformFundedModel,
): Promise<void> {
  const admission: ModelAccessCell['runAdmission'] = cell?.runAdmission ?? { by: 'none' };
  const by = await requirePlatformFundingAdmitted(grant, model, admission.by === 'host' ? 'continue' : 'start', {
    reuse: admission.by !== 'cache',
  });
  if (admission.by !== 'host') admission.by = by;
}

function unpricedModel(): ModelAccessError {
  // No model ID in the text: Flue retries an error whose text holds a status code such as 503.
  return new ModelAccessError('funding_not_offered', 'This model has no price in Chickpea credits (funding_not_offered).');
}

// Keep this evidence local to the exact Pi completion. Concurrent calls
// share a turn, and an interrupted spend can have no ID and zero tokens.
const unspent = new WeakSet<AssistantMessage>();
export function markUnspentEngineRequest(final: AssistantMessage) {
  unspent.add(final);
}

function settleRequest(
  cell: ModelAccessCell,
  request: SentRequest,
  platformGrant: ModelAccessGrant | undefined,
  reader: ProviderReportReader | undefined,
  payloadHook: RequestPayload | undefined,
  probe: ModelStepProbe | undefined,
): (final: AssistantMessage) => Promise<void> {
  const listPriced = platformGrant && listPricedProvider(platformGrant.providerId);
  const mode = listPriced && LIST_PRICE_MODES[listPriced];
  return async (final) => {
    if (cell.engineModel && unspent.has(final)) return;
    const release = probe?.holdForCharge();
    const sharedPrefix = payloadHook?.sharedPrefix();
    await heldForCharge(cell, settleRecord(cell.env, request, platformGrant, sharedPrefix ?? null, () => buildRecord(final)));
    release?.({ usage: final.usage, sharedPrefix });
  };

  async function buildRecord(final: AssistantMessage): Promise<ModelRequestRecord> {
    const finishedAt = Date.now();
    const report = await reader?.report() ?? NO_PROVIDER_REPORT;
    const requestId = cell.purpose === 'reply' && cell.occurrence?.takeRequestId();
    const record = modelRequestRecord({
      ...request, requestId: requestId || request.requestId, attribution: cell.attribution,
      purpose: cell.purpose, message: final, ...report, finishedAt,
    });
    const offListPrice = mode &&
      (offList(record.providerServiceTier, mode.listPricedServiceTiers) ||
        offList(record.providerInferenceGeo, mode.listPricedInferenceGeos));
    if (offListPrice) {
      console.warn('[chickpea] platform-funded model request served off list price', {
        route: request.route,
        model: request.model,
        requestId: request.requestId,
        serviceTier: record.providerServiceTier,
        inferenceGeo: record.providerInferenceGeo,
      });
    }
    return record;
  }
}

/** The caller waits for the request's charge; the cell's scope waits for its record (see runInCell). */
function heldForCharge(cell: ModelAccessCell, { charged, recorded }: ReturnType<typeof settleRecord>): Promise<void> {
  cell.records.add(recorded);
  void recorded.then(() => cell.records.delete(recorded));
  return charged;
}

function offList(reported: string | null, listPriced: readonly string[]): boolean {
  return reported !== null && !listPriced.includes(reported);
}

interface RequestPayload {
  onPayload: NonNullable<StreamOptions['onPayload']>;
  /** Undefined until the hook has built a payload. */
  sharedPrefix(): SharedPrefixId | null | undefined;
}

function requestPayload(
  callerHook: StreamOptions['onPayload'],
  mode: PayloadMode,
  clearing: ToolResultClearing | undefined,
  request: Omit<PayloadRequest, 'model'>,
): RequestPayload {
  let sharedPrefix: SharedPrefixId | null | undefined;
  return {
    onPayload: async (payload, model) => {
      const returned = await callerHook?.(payload, model);
      const composed = returned === undefined ? payload : returned;
      if (!isRecord(composed)) throw new Error('A model request payload is not an object.');
      const pinned = mode.pin ? mode.pin(composed) : composed;
      // Without a sharing hook no prefix was looked for, so none is reported, not a miss.
      const decision = mode.sharePrefix
        ? await mode.sharePrefix(pinned, { ...request, model })
        : { payload: pinned, sharedPrefix: undefined };
      sharedPrefix = decision.sharedPrefix;
      return clearing ? withToolResultClearing(decision.payload, clearing) : decision.payload;
    },
    sharedPrefix: () => sharedPrefix,
  };
}

/** Reports the provider's clearing to the step's probe, after the caller's own observer. */
function readClearing(
  callerHook: StreamOptions['onProviderStreamEvent'],
  probe: ModelStepProbe,
): NonNullable<StreamOptions['onProviderStreamEvent']> {
  return (event, model) => {
    const observed = callerHook?.(event, model);
    const cleared = clearedToolResults(event);
    if (cleared) probe.toolResultsCleared(cleared);
    return observed;
  };
}

/**
 * Starts a finished request's record write and, when Chickpea pays, its
 * charge, both from one built record. Each settles when its step does, or
 * when RECORD_BUDGET_MS from now ends first; neither rejects.
 */
function settleRecord(
  env: PlatformEnv | undefined,
  request: SentRequest,
  platformGrant: ModelAccessGrant | undefined,
  sharedPrefix: SharedPrefixId | null,
  build: () => ModelRequestRecord | Promise<ModelRequestRecord>,
): { charged: Promise<void>; recorded: Promise<void> } {
  const writeRecord = recorder;
  if (!writeRecord && !platformGrant) return { charged: Promise.resolve(), recorded: Promise.resolve() };
  const record = Promise.resolve().then(build);
  const recording = writeRecord && record.then(async (built) => { await writeRecord(built, env); })
    .catch((error: unknown) => logSettleFailure('record', request, error));
  const charging = platformGrant && record.then((built) => chargePlatformRequest(platformGrant, built, sharedPrefix))
    .catch((error: unknown) => logSettleFailure('charge', request, error));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, RECORD_BUDGET_MS);
  });
  void Promise.all([recording, charging]).then(() => clearTimeout(timer));
  return { charged: Promise.race([charging, budget]), recorded: Promise.race([recording, budget]) };
}

export function recordOrphanRequest(env: PlatformEnv | undefined, record: ModelRequestRecord) {
  return settleRecord(env, { ...record, route: record.provider }, undefined, null, () => record).recorded;
}

function logSettleFailure(step: 'record' | 'charge', request: SentRequest, error: unknown): void {
  console.warn(`[chickpea] model request ${step} failed`, {
    route: request.route,
    model: request.model,
    requestId: request.requestId,
    error: errorKind(error),
  });
}

function failStream(target: AssistantMessageEventStream, model: Model<Api>, error: unknown) {
  const failed = errorMessageFor(model, error instanceof Error ? error.message : String(error));
  try { target.push({ type: 'error', reason: 'error', error: failed }); }
  finally { target.end(failed); }
}

function errorMessageFor(model: Model<Api>, errorMessage: string): AssistantMessage {
  return {
    role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
    stopReason: 'error', errorMessage, timestamp: Date.now(),
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

/**
 * A provider may echo a rejected key in its error text, which Flue records in
 * the conversation. The proxy knows the key it sent, so it removes it there.
 */
function withoutKeyInErrors(source: AssistantMessageEventStream, apiKey: string): AssistantMessageEventStream {
  if (apiKey.length < 8) return source;
  const redacted = (message: AssistantMessage): AssistantMessage =>
    message.errorMessage?.includes(apiKey)
      ? { ...message, errorMessage: message.errorMessage.replaceAll(apiKey, '[redacted]') }
      : message;
  const target = createAssistantMessageEventStream();
  void forwardStream(source, target, redacted);
  return target;
}

/**
 * Forward a provider stream into another, passing each error and the final
 * result through `map` when one is given; without it every event passes as
 * it is. As Pi forwards a stream, the final result is read last, since it
 * may arrive without an event. With `settle`, the terminal event is held until
 * it has run on the final result: pushing that event resolves the caller's
 * `result()`. Settling holds it for the request's charge, not for its usage
 * record, whose write the cell's scope waits for instead (see runInCell).
 */
async function forwardStream(
  source: AssistantMessageEventStream,
  target: AssistantMessageEventStream,
  map?: (message: AssistantMessage) => AssistantMessage,
  settle?: (final: AssistantMessage) => Promise<void>,
): Promise<void> {
  let terminal: AssistantMessageEvent | undefined;
  for await (const event of source) {
    const forwarded = map && event.type === 'error' ? { ...event, error: map(event.error) } : event;
    if (settle && (event.type === 'done' || event.type === 'error')) terminal = forwarded;
    else target.push(forwarded);
  }
  const result = await source.result();
  if (settle) {
    await settle(result);
    if (terminal) target.push(terminal);
  }
  target.end(map ? map(result) : result);
}

export function resetModelAccessForTests(): void {
  resolver = undefined;
  recorder = undefined;
}
