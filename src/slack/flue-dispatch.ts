import type { RuntimePlanFrontDeskV1 } from '../agents/runtime-plan.ts';
import { isWebConversationId } from './web-conversation-id.ts';
import { SLACK_FRONT_DESK_HANDOFF_DATA_NAME, decideFrontDesk, type FrontDeskHandoff } from './front-desk.ts';
import { parseFrontDeskHandoff } from './front-desk-tool.ts';
import { SLACK_MEMORY_UPDATE_DATA_NAME, parseSlackMemoryUpdate, type SlackMemoryUpdate } from './memory-update-terminal.ts';
import { SLACK_STREAM_ANSWER_TOOL_NAME } from './presentation-intent.ts';
import { SLACK_INTERACTIVE_QUESTION_DATA_NAME } from './ui/interactive-tools.ts';
import { parseDisplayComponents, SLACK_DISPLAY_COMPONENTS_DATA_NAME } from './ui/display-tools.ts';
import { KEY_SETUP_TOOL_DATA_NAME, keySetupToolRanFromReplyData, type DisplaySurfaceSpec } from './ui/surface.ts';
import {
  CODING_WORKER_RUN_DATA_NAME,
  CODING_WORKER_USAGE_DATA_NAME,
  parseCodingWorkerRunModel,
  parseCodingWorkerUsage,
  type CodingWorkerUsageRecord,
  WORKSPACE_MILESTONE_DATA_NAME,
  type WorkspaceMilestoneRecord,
} from './coding-worker-run.ts';
import { createWorkspaceMilestoneRelay } from './workspace-milestone-relay.ts';
import { canonicalSlackMarkdownText, streamableSlackMarkdownPrefix } from './message-format.ts';
import { FILE_DELIVERY_DATA_NAME, resolveFileDeliveryText } from './file-delivery-completion.ts';
import {
  AgentInstanceExistsError,
  AgentInstanceNotFoundError,
  AgentRunError,
  SubmissionConflictError,
  init,
  type AgentReply,
  type ConversationStreamChunk,
  type DispatchReceipt,
} from '@flue/runtime';

import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import type { ThreadImageRecord } from './thread-images.ts';
import type { TurnEnvelopeV1 } from '../agents/turn-envelope.ts';
import {
  createSlackTurnInput,
  rememberInProcessTurnInput,
  serializeSlackTurnInput,
  slackTurnSubmissionId,
  stageSlackTurnInputOnAgentObject,
  type SlackTurnInputV1,
} from '../agents/turn-input.ts';
import {
  BoundedObservationAbortedError,
  CHICKPEA_SLACK_AGENT_BINDING,
  createCloudflareBoundedAgentReplyReader,
  type BoundedReplyReader,
} from './bounded-agent-observation.ts';
import { type DailyLimitAdmission, type OutOfUsage } from '../config/platform-funding.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import { preloadManagedConnectionDetails } from '../connections/catalog/index.ts';
import {
  CODING_WORKSPACE_USE_DATA_NAME,
  codingWorkspaceOpenedFromReplyData,
} from '../sandbox/workspace-use.ts';
import {
  CHICKPEA_RESPONSE_METADATA_KEY,
  parseChickpeaResponseMetadata,
} from '../usage/response-metadata.ts';
import { opaqueId } from '../work/admission.ts';
import { settlementFailureFacts } from './agent-failure-diagnostics.ts';
import type { WorkTraceCorrelation } from '../work/trace-correlation.ts';
import type { TurnWork } from '../observability/runtime-latency.ts';
import type {
  FlueDispatchEnvelopeV1,
  FlueDispatchReceiptV1,
  FlueSettlementCheckpointV1,
  FlueTurnObservationV1,
} from './turn-job-types.ts';
import type { SlackProgressiveReadRelay } from './progressive-relay.ts';
import {
  parseSlackTablePresentations,
  SLACK_TABLE_PRESENTATION_DATA_NAME,
  type SlackTablePresentation,
} from './table-presentation.ts';
import {
  parseSlackArtifactReceipts,
  SLACK_ARTIFACT_RECEIPTS_DATA_NAME,
  type SlackArtifactReceipt,
} from './artifact-receipts.ts';
import {
  parseSlackAgentCreationTerminalIntents,
  SLACK_AGENT_CREATION_TERMINAL_DATA_NAME,
  type SlackAgentCreationTerminalIntent,
} from './agent-creation-terminal.ts';
import { fundingRefusalText } from './credits-ask.ts';
import {
  classifyFailureText,
  classifyFlueRunFailure,
  type AgentFailure,
  type AgentPromptFailureKind,
} from './agent-failure.ts';

export type { AgentFailure } from './agent-failure.ts';
import {
  AGENT_FAILURE_TEXT,
  OPENAI_SUBSCRIPTION_POLICY_TEXT,
  OPENAI_SUBSCRIPTION_QUOTA_TEXT,
  OPENAI_SUBSCRIPTION_RECONNECT_TEXT,
  PROVIDER_FAILURE_TEXT,
} from './web-client-presenter.ts';


type AgentUsageCompleteness = 'complete' | 'partial' | 'not_reported';

interface AgentReportedUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  cacheWrite1hTokens?: number | null;
  totalTokens: number | null;
}

interface AgentReturnedModel {
  provider: string;
  id: string;
}

export interface AgentDispatchResult {
  text: string;
  tablePresentations?: SlackTablePresentation[];
  /**
   * Display components from this attempt's reply. Never in the settlement
   * checkpoint (its parse is strict across versions); the executor stores them
   * with the turn's surfaces before delivery, and a replay reads them there.
   */
  displayComponents?: DisplaySurfaceSpec[];
  /** Host-staged files to publish with the final reply; never model-authored. */
  artifacts?: SlackArtifactReceipt[];
  agentCreationTerminal?: SlackAgentCreationTerminalIntent;
  memoryUpdate?: SlackMemoryUpdate;
  /** The front desk handed the person's message on; `text` is then the host's line for it. */
  frontDeskHandoff?: FrontDeskHandoff;
  /** The coding model a coding worker ran on this response; names it in the footer. */
  codingModel?: string;
  /** Each coding worker's own model usage this response, recorded beside the Agent's. */
  codingWorkerUsage?: CodingWorkerUsageRecord[];
  requestedModel: string | null;
  returnedModel: AgentReturnedModel | null;
  reportedUsage: AgentReportedUsage | null;
  usageCompleteness: AgentUsageCompleteness;
  flueSubmissionRef?: string | null;
  /**
   * Whether the Agent opened a coding workspace, read from this attempt's own
   * reply. Never persisted with the settlement, so a replayed settlement
   * leaves it undefined (unknown).
   */
  codingWorkspaceOpened?: boolean;
  /**
   * Whether a management tool that can ask for a key ran, read from this
   * attempt's own reply. Never persisted with the settlement, so a replayed
   * settlement leaves it undefined (unknown).
   */
  keySetupToolRan?: boolean;
}

export class AgentPromptFailure extends Error {
  /** Tools the settled submission called, as this attempt observed them; a replayed settlement has none. */
  toolCallCount?: number;
  readonly kind: AgentPromptFailureKind;
  /** A `daily-limit` failure's limit; undefined for every other kind. */
  readonly dailyLimit: DailyLimitAdmission | undefined;
  /**
   * A `credits-exhausted` failure's cause, when the host gave one; never
   * persisted with the settlement, so a replayed one has none.
   */
  readonly outOfUsage: OutOfUsage | undefined;
  constructor(
    failure: AgentFailure,
    readonly status = 500,
    readonly recoveryRequired = false,
    readonly retryable = false,
    /** Only for content-free diagnostics (settlementFailureFacts). */
    cause?: unknown,
  ) {
    const kind = typeof failure === 'string' ? failure : failure.kind === 'daily_limit' ? 'daily-limit' : 'credits-exhausted';
    super(`agent prompt failed (${kind})`, cause === undefined ? undefined : { cause });
    this.name = 'AgentPromptFailure';
    this.kind = kind;
    this.dailyLimit = typeof failure === 'object' && failure.kind === 'daily_limit' ? failure : undefined;
    this.outOfUsage = typeof failure === 'object' && failure.kind === 'credits_exhausted' ? failure : undefined;
  }
}

/**
 * A web turn was not dispatched: an older Agent object refused its staged
 * input, or its authorization was not confirmed as the dispatch was to be
 * sent. The turn waits with no attempt spent.
 */
export class WebTurnUnstaged extends AgentPromptFailure {}

/**
 * The run's Flue settlement is `aborted`, live or replayed: a stop's durable
 * abort took effect (KTD2). Nothing is retried. The turn ends with the
 * stopped ending when its row carries a stop record (KTD3); an abort without
 * one stays an ordinary Agent failure.
 */
export class AgentRunAborted extends AgentPromptFailure {
  constructor(kind: AgentFailure = 'agent') {
    super(kind);
    this.name = 'AgentRunAborted';
  }
}

/**
 * The caller stopped observing an already-dispatched turn on purpose (the
 * Cloudflare alarm's wall-time budget). Nothing settled and nothing was
 * decided: the durable receipt stays, no Slack output is written, and a later
 * attempt reattaches to the same submission exactly as after an isolate kill.
 */
export class AgentObservationYield extends AgentPromptFailure {
  /** `cause`: the read failure that landed after the yield began, for diagnostics only. */
  constructor(cause?: unknown) {
    super('agent', 503, false, true, cause);
    this.name = 'AgentObservationYield';
  }
}

/**
 * A thread runner could not reach the state store (it is being replaced).
 * Nothing about the turn is decided: no Slack output is written for it, and
 * the runner retries the turn, reattaching to a dispatched submission.
 */
export class StateStoreUnavailable extends AgentPromptFailure {
  constructor() {
    super('agent', 503, false, true);
    this.name = 'StateStoreUnavailable';
  }
}

/** The dispatched reply's read failed before it settled: the receipt stays, and the runner reattaches. */
export class AgentReplyReadInterrupted extends AgentPromptFailure {
  constructor(cause: unknown) {
    super('agent', 503, false, true, cause);
    this.name = 'AgentReplyReadInterrupted';
  }
}

/** `generic`: the text for a failure with no words of its own, as the turn's conversation words it. */
export function agentFailureText(error: unknown, generic = AGENT_FAILURE_TEXT): string {
  if (!(error instanceof AgentPromptFailure)) return generic;
  if (error.kind === 'provider') return PROVIDER_FAILURE_TEXT;
  if (error.kind === 'invalid-output') return 'The model returned an unusable response. I have not retried the request. Check the connected service before retrying any write, because its outcome is not confirmed by this response.';
  if (error.kind === 'openai-subscription-reconnect') return OPENAI_SUBSCRIPTION_RECONNECT_TEXT;
  if (error.kind === 'openai-subscription-quota') return OPENAI_SUBSCRIPTION_QUOTA_TEXT;
  if (error.kind === 'openai-subscription-policy') return OPENAI_SUBSCRIPTION_POLICY_TEXT;
  if (error.kind === 'credits-exhausted') return fundingRefusalText(error.outOfUsage ?? { kind: 'credits_exhausted' });
  if (error.dailyLimit) return fundingRefusalText(error.dailyLimit);
  return generic;
}

export interface SlackFlueDispatchState {
  dispatchEnvelope?: FlueDispatchEnvelopeV1;
  dispatchReceipt?: FlueDispatchReceiptV1;
  flueSettlement?: FlueSettlementCheckpointV1;
  prepare(
    message: string,
    observation: FlueTurnObservationV1,
    /** This turn's thread images; the envelope carries them as one attribute. */
    threadImages?: readonly ThreadImageRecord[],
    admittedListIds?: readonly string[],
    /** Per-turn settings the Agent's tools read; frozen with the first dispatch. */
    turnEnvelope?: TurnEnvelopeV1,
    threadFileIds?: readonly string[],
    /** The turn's first request mounts the workspace change tools. */
    workspaceChangeTools?: boolean,
  ): FlueDispatchEnvelopeV1 | Promise<FlueDispatchEnvelopeV1>;
  recordReceipt(
    receipt: FlueDispatchReceiptV1,
  ): FlueDispatchReceiptV1 | Promise<FlueDispatchReceiptV1>;
  recordSettlement(
    settlement: FlueSettlementCheckpointV1,
  ): FlueSettlementCheckpointV1 | Promise<FlueSettlementCheckpointV1>;
  reconcileExistingInstance(
    uid: string,
  ): FlueDispatchEnvelopeV1 | Promise<FlueDispatchEnvelopeV1>;
  markRecoveryRequired(reason: string): void | Promise<void>;
  /**
   * Node: persist a staged turn input so a render after a process restart can
   * read it. Cloudflare stages in the thread's agent object instead.
   */
  stageTurnInput?(json: string): void | Promise<void>;
}

interface PromptSlackAgentInput {
  message: string;
  state: SlackFlueDispatchState;
  turnId: string;
  conversationKey: string;
  requestedModel: string | null;
  /**
   * The turn's frozen plan. Besides revision evidence for the observation, it
   * is staged beside the thread instance before dispatch: a continuing
   * instance renders this turn's plan, not its creation data.
   */
  runtimePlan?: RuntimePlanV2;
  /** This turn's Agent memory block, staged for the instructions of a thread whose context lacks it. */
  memoryBlock?: string;
  /** Focused seam; production stages in the agent object or the host process. */
  stageTurnInput?: (input: SlackTurnInputV1) => Promise<void>;
  /**
   * The milliseconds staging this turn's input took. On Cloudflare that is
   * naming the thread's agent object and its staging call, which activate it.
   */
  onAgentStaged?: (ms: number) => void;
  /** A web turn's last fence, asked as its dispatch is sent, a saved envelope's too. False sends nothing. */
  dispatchAllowed?: () => Promise<boolean>;
  /** The turn's first dispatch is about to be sent: its model starts. Must not throw. */
  onDispatchSent?: () => void;
  /**
   * The model work the reply's observation has seen for its submission,
   * after each chunk that changes it. Must not throw.
   */
  onTurnWork?: (work: TurnWork) => void;
  /** A read of the reply had not answered in time, and a fresh one joined it. Must not throw. */
  onStalledRead?: () => void;
  /** Images already in this Slack conversation, collected by the host fetch. */
  threadImages?: readonly ThreadImageRecord[];
  threadFileIds?: readonly string[];
  /** Host-admitted List references for this exact turn. */
  admittedListIds?: readonly string[];
  /**
   * Clef read the message as a configuration change, or a change set waits
   * on the requester here: the turn's first request mounts the workspace
   * change tools. Frozen with the envelope; a retry reuses it.
   */
  workspaceChangeTools?: boolean;
  /**
   * Freezes the per-turn settings envelope. Runs only before the first
   * dispatch; a failure leaves the turn without one (tools read live).
   */
  buildTurnEnvelope?: () => Promise<TurnEnvelopeV1 | undefined>;
  workCorrelation?: WorkTraceCorrelation;
  executionPrepared?: Promise<unknown>;
  env?: PlatformEnv;
  now?: () => number;
  /** Slack seam run after settlement persistence and before any visible reply. */
  beforeResult?: () => Promise<void>;
  /** Prepared only after the durable receipt exists and eligibility is frozen. */
  prepareProgressiveRelay?: (input: {
    instanceId: string;
    receipt: FlueDispatchReceiptV1;
  }) => Promise<SlackProgressiveReadRelay | undefined>;
  /**
   * Applies a delegated coding task's steps to the turn's working indicator
   * while the reply is observed. Called in stream order for this submission
   * only; the reply waits for pending calls, which must not throw.
   */
  /**
   * An earlier observation of this turn saw a coding task start; the reader
   * treats the worker as busy until the first chunk after it catches up.
   */
  codingTaskStarted?: boolean;
  onWorkspaceMilestone?: (
    record: WorkspaceMilestoneRecord,
    target: { instanceId: string; submissionId: string },
  ) => Promise<void>;
  /**
   * Ends observation of the dispatched reply without settling it. An abort
   * surfaces as AgentObservationYield; the receipt stays for reattachment.
   */
  observationSignal?: AbortSignal;
  /** Called once the durable receipt exists and observation is about to begin. */
  onObservationStarted?: () => void;
  /**
   * Called once the reply is seen completed, with its result, as its
   * settlement record starts and before this call returns. Must not throw.
   */
  onSettlementObserved?: (result: AgentDispatchResult) => void;
  /**
   * Every chunk the reply's observation reads, in stream order, beside the
   * dispatched submission. A saved settlement observes nothing. Must not throw.
   */
  onConversationChunk?: (chunk: ConversationStreamChunk, submissionId: string) => void;
  /** Focused contract seam; production uses the real Flue handle. */
  handle?: ReturnType<typeof init>;
  /** A level only a test names. */
  webConversationLevel?: number;
  /**
   * Focused seam. On Cloudflare the adapter always observes the reply with
   * bounded reads (see ./bounded-agent-observation.ts); Node uses Flue's
   * in-process `read()`.
   */
  observeReply?: BoundedReplyReader;
}

/**
 * Stage this turn's plan, memory, observation, and envelope beside its thread
 * instance, before the dispatch that renders them. Repeating it for a retried
 * dispatch is harmless: the first staged input for a turn wins, and its plan
 * is frozen. The envelope is the one this attempt froze; a retry that holds
 * its dispatch envelope froze none, and the agent fetches it then.
 */
async function stageTurnInputForDispatch(
  input: PromptSlackAgentInput,
  envelope: FlueDispatchEnvelopeV1,
  runtimePlan: RuntimePlanV2,
  observation: FlueTurnObservationV1,
  turnEnvelope: TurnEnvelopeV1 | undefined,
): Promise<void> {
  const turnInput = createSlackTurnInput({
    turnJobId: envelope.idempotencyKey,
    instanceId: envelope.instanceId,
    runtimePlan,
    memoryBlock: input.memoryBlock,
    submissionId: await slackTurnSubmissionId(envelope.instanceId, envelope.idempotencyKey),
    observation,
    turnEnvelope,
    webConversationLevel: input.webConversationLevel,
  });
  const now = input.now ?? Date.now;
  const startedAt = now();
  try {
    if (input.stageTurnInput) {
      await input.stageTurnInput(turnInput);
    } else if (isCloudflareTarget()) {
      // The agent object loads the connector details its render reads.
      await stageSlackTurnInputOnAgentObject(input.env, CHICKPEA_SLACK_AGENT_BINDING, turnInput);
    } else {
      rememberInProcessTurnInput(turnInput);
      await input.state.stageTurnInput?.(serializeSlackTurnInput(turnInput));
    }
    // Node renders in this process.
    if (!isCloudflareTarget()) await preloadManagedConnectionDetails(runtimePlan.managedConnections);
  } catch (error) {
    // Nothing was admitted: the turn retries like any failed dispatch.
    const Failure = isWebConversationId(runtimePlan.conversation.channelId) ? WebTurnUnstaged : AgentPromptFailure;
    throw new Failure('agent', 503, false, true, error);
  }
  input.onAgentStaged?.(now() - startedAt);
}

/** A Slack thread's coordinator instance, as a persisted dispatch envelope names it. */
export interface SlackThreadAgentTarget {
  instanceId: string;
  /** The pinned incarnation; null or absent before the first dispatch created it. */
  uid?: string | null;
}

/** The Slack thread Agent, loaded only where a turn is dispatched or stopped. */
async function slackThreadAgent(): Promise<Parameters<typeof init>[0]> {
  return (await import('../agents/slack-thread.ts')).ChickpeaSlack;
}

/** The Flue handle of one coordinator instance, addressed by its dispatch envelope. */
function slackThreadAgentHandle(
  agent: Parameters<typeof init>[0],
  target: SlackThreadAgentTarget,
): ReturnType<typeof init> {
  return init(agent, { id: target.instanceId, ...(target.uid === undefined ? {} : { uid: target.uid }) });
}

/**
 * A stop's durable Flue abort (KTD2): the handle built from the stopped turn's
 * persisted dispatch envelope, exactly as its dispatch built it, asks Flue to
 * abort the instance's work. `abort()` covers the running submission and any
 * queued behind it, never a dispatch that arrives later; the turn's live
 * observation reads the `aborted` settlement through its normal path, so this
 * never touches an observation signal (that would be a yield). Resolves once
 * Flue recorded the intent.
 */
export async function abortSlackThreadAgent(
  target: SlackThreadAgentTarget,
  /** Focused seam; production builds the real handle. */
  handleFor?: (target: SlackThreadAgentTarget) => Pick<ReturnType<typeof init>, 'abort'>,
): Promise<void> {
  const handle = handleFor ? handleFor(target) : slackThreadAgentHandle(await slackThreadAgent(), target);
  await handle.abort();
}

/**
 * Durable Flue 2 dispatch/read adapter. Admission, receipt, and settlement are
 * separate checkpoints: ambiguous admission repeats the same keyed envelope;
 * a saved receipt skips dispatch; a saved settlement skips both Flue calls.
 */
export async function promptSlackThreadAgent(
  input: PromptSlackAgentInput,
): Promise<AgentDispatchResult> {
  const now = input.now ?? Date.now;
  if (input.state.flueSettlement) {
    await input.beforeResult?.();
    return resultFromSettlement(input.state.flueSettlement);
  }

  const observation: FlueTurnObservationV1 = {
    generation: input.turnId,
    ...(input.workCorrelation ? { workCorrelation: input.workCorrelation } : {}),
    ...(input.runtimePlan
      ? {
          harnessRevision: input.runtimePlan.harnessRevision,
          ...(input.runtimePlan.configurationRevision
            ? { configurationRevision: input.runtimePlan.configurationRevision }
            : {}),
        }
      : {}),
  };
  // Resolved before dispatch: a turn that cannot be observed must not be
  // admitted. On Cloudflare a long-poll into the agent object nests
  // cross-object subrequests until the platform rejects them, so the reply is
  // observed with bounded immediate reads instead of Flue's `read()`.
  const observeReply = input.observeReply ??
    (isCloudflareTarget() ? createCloudflareBoundedAgentReplyReader(input.env) : undefined);
  let turnEnvelope: TurnEnvelopeV1 | undefined;
  let envelope = input.state.dispatchEnvelope;
  if (!envelope) {
    turnEnvelope = await buildTurnEnvelopeSafely(input.buildTurnEnvelope);
    envelope = await input.state.prepare(
      input.message,
      observation,
      input.threadImages,
      input.admittedListIds,
      turnEnvelope,
      input.threadFileIds,
      input.workspaceChangeTools,
    );
  }
  input.state.dispatchEnvelope = envelope;
  if (!input.state.dispatchReceipt && input.runtimePlan) {
    await stageTurnInputForDispatch(input, envelope, input.runtimePlan, observation, turnEnvelope);
  }
  const agent = input.handle ? undefined : await slackThreadAgent();
  let handle = input.handle ?? slackThreadAgentHandle(agent!, envelope);
  await input.executionPrepared;
  let receipt = input.state.dispatchReceipt;
  if (!receipt) {
    // Every submission of the turn to Flue: a web turn's fence is asked as each one is sent.
    let sent = false;
    const submit = async (request: Parameters<typeof handle.dispatch>[0]): Promise<DispatchReceipt> => {
      if (input.dispatchAllowed && !(await input.dispatchAllowed())) throw new WebTurnUnstaged('agent', 503, false, true);
      if (!sent) input.onDispatchSent?.();
      sent = true;
      return await handle.dispatch(request);
    };
    let admitted: DispatchReceipt;
    try {
      admitted = await submit({
        message: envelope.message,
        ...(envelope.initialData ? { initialData: envelope.initialData } : {}),
        idempotencyKey: envelope.idempotencyKey,
      });
    } catch (error) {
      if (error instanceof WebTurnUnstaged) throw error;
      if (error instanceof AgentInstanceExistsError && error.uid) {
        try {
          envelope = await input.state.reconcileExistingInstance(error.uid);
          input.state.dispatchEnvelope = envelope;
          handle = input.handle ?? slackThreadAgentHandle(agent!, envelope);
          admitted = await submit({
            message: envelope.message,
            idempotencyKey: envelope.idempotencyKey,
          });
        } catch (reconciliationError) {
          if (reconciliationError instanceof WebTurnUnstaged) throw reconciliationError;
          const reason = dispatchReconciliationReason(reconciliationError);
          if (reason) await input.state.markRecoveryRequired(reason);
          if (reconciliationError instanceof SubmissionConflictError ||
              reconciliationError instanceof AgentInstanceExistsError ||
              reconciliationError instanceof AgentInstanceNotFoundError) {
            throw new AgentPromptFailure('agent', 409, true);
          }
          // The local reconciliation CAS marks its own conflict. A transport
          // interruption from the second keyed dispatch remains retryable.
          if (input.state.dispatchEnvelope?.uid === error.uid) {
            throw new AgentPromptFailure('agent', 503, false, true, reconciliationError);
          }
          await input.state.markRecoveryRequired(
            'flue_existing_instance_reconciliation_conflict',
          );
          throw new AgentPromptFailure('agent', 409, true);
        }
      } else {
        const reason = dispatchReconciliationReason(error);
        if (reason) {
          await input.state.markRecoveryRequired(reason);
          throw new AgentPromptFailure('agent', 409, true);
        }
        throw new AgentPromptFailure('agent', 503, false, true, error);
      }
    }
    receipt = await input.state.recordReceipt(boundedReceipt(admitted));
    input.state.dispatchReceipt = receipt;
  }

  let progressiveRelay: SlackProgressiveReadRelay | undefined;
  if (input.prepareProgressiveRelay) {
    try {
      progressiveRelay = await input.prepareProgressiveRelay({
        instanceId: envelope.instanceId,
        receipt,
      });
    } catch (error) {
      // No read callback was registered and no text escaped. A state store
      // that is being replaced retries the turn like a yield; anything else
      // is logged and the turn goes on without live streaming, delivering its
      // answer once it settles: a deterministic setup failure must not spend
      // every reattachment attempt and replace a finished answer.
      if (error instanceof StateStoreUnavailable) throw error;
      console.warn('[chickpea] progressive relay setup failed; the reply is delivered at the end', {
        causes: settlementFailureFacts(error),
      });
      progressiveRelay = undefined;
    }
  }

  // Flue's UI reply folds every assistant step (including interrupted drafts)
  // into one text value. Retain the durable step boundary before that fold.
  // A relay that cannot say whether it streamed is treated as streamed.
  const terminalText = new TerminalStepText(
    receipt.submissionId,
    () => progressiveRelay !== undefined && (progressiveRelay.streamedAnswer?.() ?? true),
    () => progressiveRelay?.streamedPrefixBound?.(),
    (text) => progressiveRelay?.canonicalStreamText?.(text) ?? canonicalStreamPrefix(text),
  );
  const milestoneTarget = { instanceId: envelope.instanceId, submissionId: receipt.submissionId };
  const onWorkspaceMilestone = input.onWorkspaceMilestone;
  const milestones = onWorkspaceMilestone
    ? createWorkspaceMilestoneRelay(
        receipt.submissionId,
        (record) => onWorkspaceMilestone(record, milestoneTarget),
      )
    : undefined;
  const toolCalls = new SubmissionToolCalls(receipt.submissionId);
  const { submissionId } = receipt;
  let reply: AgentReply;
  const onEvent = (chunk: ConversationStreamChunk) => {
    terminalText.onEvent(chunk);
    progressiveRelay?.onEvent(chunk);
    milestones?.onEvent(chunk);
    if (toolCalls.onEvent(chunk)) input.onTurnWork?.(toolCalls.work());
    input.onConversationChunk?.(chunk, submissionId);
  };
  input.onObservationStarted?.();
  const signal = input.observationSignal;
  // A settlement the state store could not save leaves the relay suspended
  // for the reattaching attempt when the store is only being replaced.
  const settlementNotSaved = async (error: unknown): Promise<void> => {
    if (error instanceof StateStoreUnavailable) await progressiveRelay?.suspendAndDrain();
    else await progressiveRelay?.invalidateAndDrain('settlement_persist_failed');
  };
  try {
    reply = observeReply
      ? await observeReply({
          handle,
          instanceId: envelope.instanceId,
          receipt,
          onEvent,
          ...(signal ? { signal } : {}),
          ...(milestones ? { isIdleCandidate: milestones.isIdleCandidate } : {}),
          ...(input.codingTaskStarted ? { initialIdleCandidate: true } : {}),
          ...(input.onStalledRead ? { onStalledRead: input.onStalledRead } : {}),
        })
      : await handle.read(receipt as DispatchReceipt, { onEvent });
  } catch (error) {
    await milestones?.drain();
    if (signal?.aborted && isObservationAbort(error, signal)) {
      // A deliberate yield is not an interruption of the relay: leave the
      // stream and intent exactly as they are so the reattached read resumes
      // them from the durable position.
      await progressiveRelay?.suspendAndDrain();
      throw new AgentObservationYield();
    }
    if (error instanceof StateStoreUnavailable) {
      // The runner's state store is being replaced: like a yield, the stream
      // and intent stay as they are for the reattaching attempt.
      await progressiveRelay?.suspendAndDrain();
      throw error;
    }
    if (signal?.aborted && !(error instanceof AgentRunError) &&
        !(error instanceof AgentInstanceNotFoundError)) {
      // The read broke after the caller had already stopped observing: a
      // code update resets the agent object and this runner together, so the
      // read's own failure (the platform's reset) often lands first. Nothing
      // settled; it is the same yield, not an interrupted relay.
      await progressiveRelay?.suspendAndDrain();
      throw new AgentObservationYield(error);
    }
    if (!(error instanceof AgentRunError)) {
      await progressiveRelay?.invalidateAndDrain('read_interrupted');
      if (error instanceof AgentInstanceNotFoundError) {
        await input.state.markRecoveryRequired('flue_expected_instance_missing');
        throw new AgentPromptFailure('agent', 409, true);
      }
      // Transport/isolate interruptions are not settlement evidence. Keep the
      // receipt and let the durable relay reattach instead of freezing a paid,
      // possibly completed turn as a permanent failure.
      throw new AgentReplyReadInterrupted(error);
    }
    const kind = classifyFlueRunFailure(error);
    logDispatchFailure('settlement_failed', receipt.submissionId, undefined, error);
    let checkpoint: FlueSettlementCheckpointV1;
    try {
      checkpoint = await input.state.recordSettlement({
        outcome: error.outcome,
        settledAt: now(),
        ...settledFailure(kind),
        ...toolCalls.settled(),
      });
    } catch (settlementError) {
      await settlementNotSaved(settlementError);
      throw settlementError;
    }
    input.state.flueSettlement = checkpoint;
    // The stream (if any) stays open on its acknowledged prefix: a stopped
    // ending seals it there, a failure final corrects it.
    await progressiveRelay?.invalidateAndDrain('run_failed');
    await input.beforeResult?.();
    throw checkpoint.outcome === 'aborted'
      ? new AgentRunAborted(kind)
      : Object.assign(new AgentPromptFailure(kind), { toolCallCount: toolCalls.count });
  }

  milestones?.replay(reply.data?.[WORKSPACE_MILESTONE_DATA_NAME]);
  await milestones?.drain();

  let completed: AgentDispatchResult;
  try {
    completed = resultFromAgentReply(
      { ...reply, text: terminalText.resolve(reply.text) },
      input.requestedModel,
      input.runtimePlan?.frontDesk,
      isWebConversationId(input.runtimePlan?.conversation.channelId),
    );
  } catch (error) {
    const failureKind = error instanceof AgentPromptFailure && error.kind === 'invalid-output'
      ? 'invalid-output' : 'agent';
    logDispatchFailure('invalid_result', receipt.submissionId, Boolean(reply.text));
    let checkpoint: FlueSettlementCheckpointV1;
    try {
      checkpoint = await input.state.recordSettlement({
        outcome: 'failed',
        settledAt: now(),
        failureKind,
        ...toolCalls.settled(),
      });
    } catch (settlementError) {
      await settlementNotSaved(settlementError);
      throw settlementError;
    }
    input.state.flueSettlement = checkpoint;
    await progressiveRelay?.invalidateAndDrain('invalid_result');
    await input.beforeResult?.();
    throw Object.assign(new AgentPromptFailure(failureKind), { toolCallCount: toolCalls.count });
  }

  const { displayComponents, ...settled } = completed;
  input.onSettlementObserved?.(completed);
  let checkpoint: FlueSettlementCheckpointV1;
  try {
    checkpoint = await input.state.recordSettlement({
      outcome: 'completed',
      settledAt: now(),
      result: settled,
    });
  } catch (settlementError) {
    await settlementNotSaved(settlementError);
    throw settlementError;
  }
  input.state.flueSettlement = checkpoint;
  await progressiveRelay?.closeAndDrain();
  await input.beforeResult?.();
  return {
    ...resultFromSettlement(checkpoint),
    ...(displayComponents ? { displayComponents } : {}),
    codingWorkspaceOpened: codingWorkspaceOpenedFromReplyData(
      reply.data?.[CODING_WORKSPACE_USE_DATA_NAME],
    ),
    keySetupToolRan: keySetupToolRanFromReplyData(reply.data?.[KEY_SETUP_TOOL_DATA_NAME]),
  };
}

/**
 * Only the abort itself is a yield. Any other error the read produced (a
 * settled failure, a missing agent instance) keeps its own meaning even when
 * it surfaces after the signal fired.
 */
function isObservationAbort(error: unknown, signal: AbortSignal): boolean {
  return error === signal.reason ||
    error instanceof BoundedObservationAbortedError;
}

/**
 * A continued step that opens with the start of its interrupted partial wrote
 * the answer again instead of continuing it (a model that did not see its
 * partial). The partial is then superseded, not a prefix.
 */
const REGENERATION_PROBE_CHARS = 64;

/** The canonical Slack markdown of an answer prefix, as a plain stream shows it. */
function canonicalStreamPrefix(text: string): string {
  return streamableSlackMarkdownPrefix(text) || canonicalSlackMarkdownText(text);
}

type ConversationMessage = Extract<ConversationStreamChunk, { type: 'message-appended' }>['message'];

/**
 * The distinct tools one submission called, its answer declaration aside. A
 * re-attached read replays the whole conversation, so only this submission's
 * messages count.
 */
class SubmissionToolCalls {
  readonly #ids = new Set<string>();
  readonly #messageIds = new Set<string>();
  /** Model steps: each step's turn id; Flue folds every step into one message id. */
  readonly #steps = new Set<string>();
  /** Each tool call's own reported duration. */
  readonly #toolMs = new Map<string, number>();
  constructor(private readonly submissionId: string) {}

  get count(): number {
    return this.#ids.size;
  }

  /** The count a failed settlement records, so a replay decides with it; omitted when no tool ran. */
  settled(): { toolCallCount?: number } {
    return this.count > 0 ? { toolCallCount: this.count } : {};
  }

  /** Steps this observation saw start, tool calls, and the tools' summed durations. */
  work(): TurnWork {
    let toolMs = 0;
    for (const ms of this.#toolMs.values()) toolMs += ms;
    return { modelSteps: this.#steps.size, toolCalls: this.count, toolMs };
  }

  /** Whether the chunk changed the submission's work. */
  onEvent(chunk: ConversationStreamChunk): boolean {
    const before = this.#steps.size + this.#ids.size + this.#toolMs.size;
    if (chunk.type === 'message-started') {
      if (chunk.submissionId === this.submissionId) {
        this.#messageIds.add(chunk.messageId);
        this.#steps.add(chunk.turnId ?? chunk.messageId);
      }
    } else if (chunk.type === 'tool-input') {
      if (this.#messageIds.has(chunk.messageId)) this.#add(chunk.toolName, chunk.toolCallId);
    } else if (chunk.type === 'tool-output' || chunk.type === 'tool-output-error') {
      this.#timed(chunk.toolCallId, chunk.durationMs);
    } else if (chunk.type === 'conversation-reset') {
      for (const message of chunk.snapshot.messages) this.#observe(message);
    } else if (chunk.type === 'message-appended') {
      this.#observe(chunk.message);
    }
    return this.#steps.size + this.#ids.size + this.#toolMs.size !== before;
  }

  #observe(message: ConversationMessage): void {
    if (message.submissionId !== this.submissionId) return;
    for (const part of message.parts) {
      if (part.type !== 'dynamic-tool') continue;
      this.#add(part.toolName, part.toolCallId);
      if (part.state !== 'input-available') this.#timed(part.toolCallId, part.durationMs);
    }
  }

  #add(toolName: string, toolCallId: string): void {
    if (toolName !== SLACK_STREAM_ANSWER_TOOL_NAME) this.#ids.add(toolCallId);
  }

  #timed(toolCallId: string, durationMs: number | undefined): void {
    if (durationMs !== undefined && this.#ids.has(toolCallId)) this.#toolMs.set(toolCallId, durationMs);
  }
}

/** Slack presents the final self-contained assistant step, not working narration. */
class TerminalStepText {
  private step: {
    conversationId: string;
    messageId: string;
    text: string;
    completed: boolean;
    /** Interrupted partials this step continues, oldest first. */
    continues: string[];
  } | undefined;
  /** A completed step that Flue's recovery asked the model to continue. */
  private interrupted: { conversationId: string; messageId: string; parts: string[] } | undefined;
  /** A reset followed the completed step: its message's next content starts a later step. */
  private resetAfterStep = false;
  private position: { batch: number; index: number } | undefined;
  constructor(
    private readonly submissionId: string,
    /** Whether any of this answer was streamed to Slack progressively. */
    private readonly streamed: () => boolean = () => false,
    /** The most a stream at its cap can ever show (canonical); undefined: not capped. */
    private readonly streamedBound: () => string | undefined = () => undefined,
    /** Renders an answer prefix the way the stream rendered its bound. */
    private readonly canonicalPrefix: (text: string) => string = canonicalStreamPrefix,
  ) {}

  onEvent(chunk: import('@flue/runtime').ConversationStreamChunk): void {
    const prior = this.position;
    if (prior && (chunk.position.batch < prior.batch ||
        (chunk.position.batch === prior.batch && chunk.position.index <= prior.index))) return;
    this.position = chunk.position;
    if (chunk.type === 'conversation-reset') {
      // Flue sends a snapshot in place of `message-started` for every step
      // after a retried provider error, and between steps for a compaction.
      // A folded snapshot has no assistant-step boundaries, but a step seen
      // completing is one. A reset mid-step (a read that opens on a snapshot)
      // proves none. Do not guess.
      if (this.step?.completed && chunk.conversationId === this.step.conversationId) {
        this.resetAfterStep = true;
      } else {
        this.step = undefined;
        this.interrupted = undefined;
      }
    } else if (chunk.type === 'message-appended') {
      // Flue's stream recovery appends hidden advisory signals right after the
      // interrupted step ("continue from the durable partial"). They are the
      // only hidden advisories, and nothing else separates two steps of one
      // response without a tool call.
      const message = chunk.message;
      const step = this.step;
      if (step?.completed && step.text && message.role === 'system' &&
          message.purpose === 'advisory' && message.display === 'hidden' &&
          (message.submissionId === undefined || message.submissionId === this.submissionId) &&
          chunk.conversationId === step.conversationId) {
        this.interrupted = {
          conversationId: step.conversationId,
          messageId: step.messageId,
          parts: [...step.continues, step.text],
        };
      } else if (message.role !== 'system' || message.display !== 'hidden') {
        this.interrupted = undefined;
      }
    } else if (chunk.type === 'message-started' && chunk.submissionId === this.submissionId) {
      this.startStep(chunk.conversationId, chunk.messageId);
    } else if (this.step && chunk.conversationId === this.step.conversationId &&
        'messageId' in chunk && chunk.messageId === this.step.messageId) {
      if (this.resetAfterStep && (chunk.type === 'message-delta' || chunk.type === 'tool-input' ||
          chunk.type === 'message-completed')) {
        this.startStep(chunk.conversationId, chunk.messageId);
      }
      if (chunk.type === 'message-delta' && chunk.kind === 'text' && !this.step.completed) {
        this.step.text += chunk.delta;
        if (this.step.text.length > 128 * 1024) this.step = undefined;
      } else if (chunk.type === 'message-completed') {
        this.step.completed = true;
      }
    }
  }

  private startStep(conversationId: string, messageId: string): void {
    const interrupted = this.interrupted;
    this.interrupted = undefined;
    this.resetAfterStep = false;
    this.step = {
      conversationId,
      messageId,
      text: '',
      completed: false,
      continues: interrupted && interrupted.conversationId === conversationId &&
          interrupted.messageId === messageId
        ? interrupted.parts : [],
    };
  }

  resolve(folded: string): string {
    const text = this.step?.completed ? this.step.text : undefined;
    // Only replace a proven complete trailing step. Legacy/snapshot-only reads
    // and structured replies without text retain their existing behavior.
    if (!text || !(folded === text || folded.endsWith(`\n\n${text}`))) return folded;
    const continues = this.step?.continues ?? [];
    if (continues.length === 0) return text;
    // Flue folds the interrupted partial and its continuation as separate
    // parts. The continuation picks up exactly where the partial (already
    // streamed to Slack) stopped, so the answer is their concatenation.
    const parts = [...continues, text];
    const foldedParts = parts.join('\n\n');
    if (folded !== foldedParts && !folded.endsWith(`\n\n${foldedParts}`)) {
      // A step Flue folded differently (several text blocks in one step):
      // the last step alone, as before. The divergent-stream correction
      // reconciles Slack with it.
      logRecoveryResolution('unmatched', parts);
      return text;
    }
    // Fold left: each continuation extends the answer so far, unless it
    // demonstrably starts the answer over. A continuation that re-opens its
    // section or repeats the partial's last words is trimmed when nothing
    // was streamed to Slack, or when the stream stopped at its cap before
    // the seam: everything it can show stays a prefix of the answer. Any
    // other streamed answer is never trimmed, since a change to what the
    // relay streamed would rewrite the Slack message.
    const streamed = this.streamed();
    const bound = streamed ? this.streamedBound() : '';
    let answer = parts[0]!;
    let restarted = false;
    let reopenedUnmatched = false;
    let trimmedChars = 0;
    for (const part of parts.slice(1)) {
      if (restartsAnswer(answer, part)) {
        answer = part;
        restarted = true;
        continue;
      }
      const joined = bound === undefined ? undefined : joinContinuation(answer, part);
      // A hold that shows nothing has no settled line yet; the whole answer
      // is what the bound must then begin.
      if (joined && (joined.trimmedChars === 0 || !streamed ||
          this.canonicalPrefix(joined.text).startsWith(bound!))) {
        answer = joined.text;
        trimmedChars += joined.trimmedChars;
        reopenedUnmatched ||= joined.reopenedUnmatched;
      } else {
        answer += part;
      }
    }
    logRecoveryResolution(
      restarted ? 'restarted'
        : reopenedUnmatched ? 'reopened_unmatched'
        : trimmedChars > 0 ? 'continued_trimmed'
        : 'continued',
      parts,
      trimmedChars,
    );
    return answer;
  }
}

/**
 * A restart is proven only by the continuation repeating the answer's
 * opening. An answer shorter than this proves nothing (a heading mark, a
 * word), so it is always continued. A paraphrased restart is not detected
 * and is concatenated, exactly as the relay already streamed it.
 */
const MIN_RESTART_EVIDENCE_CHARS = 24;
/** The least repeated tail that proves a repeat rather than a deliberate echo. */
const MIN_OVERLAP_CHARS = 48;
/** How far back into the answer a repeated tail is looked for. */
const MAX_OVERLAP_CHARS = 1_500;

function restartsAnswer(answer: string, continuation: string): boolean {
  const opening = answer.trimStart();
  if (opening.length < MIN_RESTART_EVIDENCE_CHARS) return false;
  return continuation.trimStart().startsWith(opening.slice(0, REGENERATION_PROBE_CHARS));
}

/**
 * Join a continuation to the unstreamed answer it continues. A model that saw
 * its partial sometimes re-opens the section it was in (heading and opening
 * again) or repeats its last words before going on. Nothing already written
 * is ever replaced; only the continuation's repeat is cut:
 * - the continuation's first line repeats the partial's last heading (a
 *   `#` heading or a numbered "N. Title" line, not a bold label): drop that
 *   line, and the restated section body when it matches the partial's; a
 *   body that does not match keeps everything after the heading
 *   (`reopenedUnmatched`);
 * - otherwise the longest tail of the answer (from a word start, at least 48
 *   characters, ending where the continuation's word ends, not a line the
 *   answer already had earlier) that the continuation opens with is cut;
 * - or, within one line, that tail after one swapped first word (the model
 *   re-wrote the cut clause): the swapped word and the repeat are cut.
 * Anything else is concatenated unchanged.
 */
export function joinContinuation(
  answer: string,
  continuation: string,
): { text: string; trimmedChars: number; reopenedUnmatched: boolean } {
  const unchanged = { text: answer + continuation, trimmedChars: 0, reopenedUnmatched: false };
  if (answer.trimStart().length < MIN_RESTART_EVIDENCE_CHARS) return unchanged;
  const heading = lastHeading(answer);
  const repeated = heading ? repeatedHeadingEnd(continuation, heading.key) : undefined;
  if (heading && repeated !== undefined) {
    const rest = continuation.slice(repeated);
    const body = answer.slice(heading.end);
    const overlap = body.trim() ? overlapEnd(body, rest) : 0;
    if (overlap === undefined) {
      return { text: answer + rest, trimmedChars: repeated, reopenedUnmatched: true };
    }
    return { text: answer + rest.slice(overlap), trimmedChars: repeated + overlap, reopenedUnmatched: false };
  }
  const overlap = overlapEnd(answer, continuation) ?? swappedWordOverlap(answer, continuation);
  return overlap === undefined
    ? unchanged
    : { text: answer + continuation.slice(overlap), trimmedChars: overlap, reopenedUnmatched: false };
}

/** A section heading: a `#` heading or a numbered "N. Title" line. Bold labels repeat by design. */
const HEADING_LINE = /^(?:#{1,6}[ \t]+\S.*|\d{1,3}[.)][ \t]+\S.{0,120})$/;

function headingKey(line: string): string {
  return line.replace(/^#{1,6}[ \t]+/, '').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** The answer's last complete heading line: where its line ends, its comparable text. */
function lastHeading(answer: string): { end: number; key: string } | undefined {
  let offset = 0;
  let found: { end: number; key: string } | undefined;
  for (const line of answer.split('\n')) {
    const end = offset + line.length;
    // A heading the stream is still inside of is not a finished heading line.
    if (end < answer.length && HEADING_LINE.test(line.trim())) {
      const key = headingKey(line);
      if (key.length >= 4) found = { end: end + 1, key };
    }
    offset = end + 1;
  }
  return found;
}

/**
 * End (after its newline) of the continuation's first non-empty line when it
 * repeats the heading `key`, marks optional (a model may drop them).
 */
function repeatedHeadingEnd(continuation: string, key: string): number | undefined {
  const match = /^\s*([^\n]*)(\n|$)/.exec(continuation);
  if (!match || headingKey(match[1]!.trim()) !== key) return undefined;
  return match[0].length;
}

/**
 * Where the continuation's repeat of the answer's tail ends: the longest
 * tail (bounded, starting at a word start) that equals the continuation's
 * opening, whitespace-insensitive, and ends at a word boundary of the
 * continuation. A tail the answer already contained earlier is a deliberate
 * echo (a refrain), not a repeat.
 */
function overlapEnd(answer: string, continuation: string): number | undefined {
  return tailOverlap(answer, continuation)?.end;
}

function tailOverlap(answer: string, continuation: string): { start: number; end: number } | undefined {
  const from = Math.max(0, answer.length - MAX_OVERLAP_CHARS);
  const target = collapseWhitespace(continuation.trimStart());
  for (let start = from; start <= answer.length - MIN_OVERLAP_CHARS; start += 1) {
    if (start > 0 && !/\s/.test(answer[start - 1]!)) continue;
    if (/\s/.test(answer[start]!)) continue;
    const tail = collapseWhitespace(answer.slice(start)).trimEnd();
    if (tail.length < MIN_OVERLAP_CHARS || !target.startsWith(tail)) continue;
    const end = rawIndexAfter(continuation, tail.length);
    const next = continuation[end];
    if (next !== undefined && /[\p{L}\p{N}]/u.test(next)) return undefined;
    if (repeatsEarlierLine(answer, start)) return undefined;
    return { start, end };
  }
  return undefined;
}

/** One word, the way a model re-opening a clause swaps its first word. */
const SWAPPED_WORD = /^\s*([\p{L}\p{N}'’-]{1,24})\s+/u;

/**
 * A continuation that re-writes the cut clause with its first word swapped
 * ("...to learn enough about use patterns to restock intelligently," then
 * "understand enough about use patterns to restock intelligently, identify
 * gaps"): the swapped word and the repeat after it, when the repeat is the
 * answer's own tail (at least 48 characters, one line) right after a
 * different single word, and not said earlier in the answer. The answer's
 * own word stays.
 */
function swappedWordOverlap(answer: string, continuation: string): number | undefined {
  const swapped = SWAPPED_WORD.exec(continuation);
  if (!swapped) return undefined;
  const rest = continuation.slice(swapped[0].length);
  const overlap = tailOverlap(answer, rest);
  if (!overlap || answer.slice(overlap.start).includes('\n')) return undefined;
  // A clause the answer already said earlier is a refrain, even mid-line.
  const tail = collapseWhitespace(answer.slice(overlap.start)).trim();
  if (collapseWhitespace(answer.slice(0, overlap.start)).includes(tail)) return undefined;
  const replaced = /([\p{L}\p{N}'’-]{1,24})[ \t]+$/u.exec(answer.slice(0, overlap.start));
  if (!replaced || replaced[1]!.toLowerCase() === swapped[1]!.toLowerCase()) return undefined;
  return swapped[0].length + overlap.end;
}

/** A line of the tail that the answer already had before it: a refrain, repeated on purpose. */
function repeatsEarlierLine(answer: string, start: number): boolean {
  const lines = (text: string) => text.split('\n').map((line) => collapseWhitespace(line).trim())
    .filter((line) => line.length >= 8);
  const earlier = new Set(lines(answer.slice(0, start)));
  return lines(answer.slice(start)).some((line) => earlier.has(line));
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ');
}

/** Raw index in `text` after `count` characters of its whitespace-collapsed, trim-started form. */
function rawIndexAfter(text: string, count: number): number {
  let index = text.length - text.trimStart().length;
  let consumed = 0;
  while (index < text.length && consumed < count) {
    if (/\s/.test(text[index]!)) {
      while (index < text.length && /\s/.test(text[index]!)) index += 1;
    } else {
      index += 1;
    }
    consumed += 1;
  }
  return index;
}

/** Content-free: which recovery shape a reattached answer took, for the live check. */
function logRecoveryResolution(
  recoveryResolution: 'continued' | 'continued_trimmed' | 'reopened_unmatched' | 'restarted' | 'unmatched',
  parts: readonly string[],
  trimmedChars = 0,
): void {
  try {
    console.info('[chickpea] interrupted answer recovered', {
      recoveryResolution,
      parts: parts.length,
      partialChars: parts.slice(0, -1).reduce((total, part) => total + part.length, 0),
      continuationChars: parts.at(-1)?.length ?? 0,
      trimmedChars,
    });
  } catch {
    // Diagnostics never change the answer.
  }
}

/** Distinguish terminal failure boundaries without logging error or reply content. */
function logDispatchFailure(
  stage: 'settlement_failed' | 'invalid_result',
  submissionId: string,
  hasText?: boolean,
  error?: unknown,
): void {
  try {
    console.error('[chickpea] agent dispatch failed:', {
      stage,
      submissionRef: opaqueId('fluesubmission', submissionId),
      ...(hasText === undefined ? {} : { hasText }),
      ...(error === undefined ? {} : { causes: settlementFailureFacts(error) }),
    });
  } catch {
    // Diagnostics must not interrupt settlement or change retry behavior.
  }
}

function dispatchReconciliationReason(error: unknown): string | undefined {
  if (error instanceof SubmissionConflictError) return 'flue_dispatch_payload_conflict';
  if (error instanceof AgentInstanceExistsError) return 'flue_unexpected_existing_instance';
  if (error instanceof AgentInstanceNotFoundError) return 'flue_expected_instance_missing';
  return undefined;
}

function resultFromSettlement(
  settlement: FlueSettlementCheckpointV1,
): AgentDispatchResult {
  if (settlement.outcome === 'completed') return settlement.result;
  // An attached container (v0.1.26 and earlier) could settle a turn as a
  // sandbox failure. Such a record replays as an ordinary Agent failure.
  const kind: AgentFailure = settlement.failureKind === 'sandbox' || settlement.failureKind === 'sandbox-session-cap'
    ? 'agent'
    : settlement.failureKind === 'daily-limit'
      ? { kind: 'daily_limit', ...settlement.dailyLimit }
      : settlement.failureKind;
  // A replayed abort ends the same way as the live one.
  if (settlement.outcome === 'aborted') throw new AgentRunAborted(kind);
  throw Object.assign(new AgentPromptFailure(kind),
    settlement.toolCallCount === undefined ? {} : { toolCallCount: settlement.toolCallCount });
}

function settledFailure(failure: AgentFailure) {
  if (typeof failure === 'string') return { failureKind: failure };
  return failure.kind === 'credits_exhausted'
    ? { failureKind: 'credits-exhausted' as const }
    : { failureKind: 'daily-limit' as const, dailyLimit: { scope: failure.scope, resumesAt: failure.resumesAt } };
}

function boundedReceipt(receipt: DispatchReceipt): FlueDispatchReceiptV1 {
  return {
    submissionId: receipt.submissionId,
    acceptedAt: receipt.acceptedAt,
    uid: receipt.uid,
    ...(receipt.deduplicated ? { deduplicated: true } : {}),
  };
}

/** Reduce the Flue reply before any common Work/Run, Slack, or usage seam. */
export function resultFromAgentReply(
  reply: AgentReply,
  requestedModel: string | null,
  frontDesk?: RuntimePlanFrontDeskV1,
  webChat = false,
): AgentDispatchResult {
  // A hand-off ends the run without model text: its reply is the host's line,
  // and nothing the model drafted is posted with it.
  const handoff = frontDesk ? parseFrontDeskHandoff(reply.data?.[SLACK_FRONT_DESK_HANDOFF_DATA_NAME]) : undefined;
  if (frontDesk && handoff) {
    const decision = decideFrontDesk(handoff, frontDesk);
    const text = decision && 'line' in decision ? decision.line : undefined;
    if (text) {
      const metadata = parseChickpeaResponseMetadata(reply.metadata?.[CHICKPEA_RESPONSE_METADATA_KEY]);
      const usage = metadata ? parseReportedUsage(metadata.usage) : {
        reportedUsage: null,
        completeness: 'not_reported' as const,
      };
      return {
        text,
        frontDeskHandoff: handoff,
        requestedModel: metadata?.requestedModel ?? nonEmptyString(requestedModel),
        returnedModel: metadata?.returnedModel ?? null,
        reportedUsage: usage.reportedUsage,
        usageCompleteness: usage.completeness,
        flueSubmissionRef: opaqueId('fluesubmission', reply.submissionId),
      };
    }
  }
  const artifacts = parseSlackArtifactReceipts(reply.data?.[SLACK_ARTIFACT_RECEIPTS_DATA_NAME]);
  // Checkpoints and the Work ledger require nonempty approved text. A file-only
  // model result still has a useful host caption for its combined Slack reply.
  // A reply that is only an ask_user question carries the question as its text.
  const question = interactiveQuestionText(reply.data?.[SLACK_INTERACTIVE_QUESTION_DATA_NAME]);
  const text = resolveFileDeliveryText(
    reply.text.trim() ? reply.text : question ?? (artifacts.length > 0 ? 'Requested files' : reply.text),
    reply.data?.[FILE_DELIVERY_DATA_NAME],
    webChat,
  );
  if (!text && artifacts.length === 0) throw new Error('agent prompt returned no result text');
  // Reject only extreme single-punctuation degeneration, not code, JSON,
  // Markdown separators, short emphatic answers, or mixed punctuation.
  if (/^([!?])\1{1023,}$/.test(text.trim())) throw new AgentPromptFailure('invalid-output');
  const metadata = parseChickpeaResponseMetadata(reply.metadata?.[CHICKPEA_RESPONSE_METADATA_KEY]);
  const usage = metadata ? parseReportedUsage(metadata.usage) : {
    reportedUsage: null,
    completeness: 'not_reported' as const,
  };
  const tablePresentations = parseSlackTablePresentations(
    reply.data?.[SLACK_TABLE_PRESENTATION_DATA_NAME],
  );
  const memoryUpdate = parseSlackMemoryUpdate(reply.data?.[SLACK_MEMORY_UPDATE_DATA_NAME]);
  const codingModel = parseCodingWorkerRunModel(reply.data?.[CODING_WORKER_RUN_DATA_NAME]);
  const codingWorkerUsage = parseCodingWorkerUsage(reply.data?.[CODING_WORKER_USAGE_DATA_NAME]);
  const agentCreationTerminal = parseSlackAgentCreationTerminalIntents(
    reply.data?.[SLACK_AGENT_CREATION_TERMINAL_DATA_NAME],
  )[0];
  const displayComponents = parseDisplayComponents(reply.data?.[SLACK_DISPLAY_COMPONENTS_DATA_NAME]);
  return {
    text,
    ...(displayComponents.length > 0 ? { displayComponents } : {}),
    ...(tablePresentations.length > 0 ? { tablePresentations } : {}),
    ...(artifacts.length > 0 ? { artifacts } : {}),
    ...(agentCreationTerminal ? { agentCreationTerminal } : {}),
    ...(memoryUpdate ? { memoryUpdate } : {}),
    ...(codingModel ? { codingModel } : {}),
    ...(codingWorkerUsage.length > 0 ? { codingWorkerUsage } : {}),
    requestedModel: metadata?.requestedModel ?? nonEmptyString(requestedModel),
    returnedModel: metadata?.returnedModel ?? null,
    reportedUsage: usage.reportedUsage,
    usageCompleteness: usage.completeness,
    flueSubmissionRef: opaqueId('fluesubmission', reply.submissionId),
  };
}

function interactiveQuestionText(value: unknown): string | undefined {
  const records = Array.isArray(value) ? value : value === undefined ? [] : [value];
  const last = records.at(-1) as { question?: unknown } | undefined;
  return typeof last?.question === 'string' && last.question.trim() ? last.question.trim() : undefined;
}

/** Compatibility parser retained for stored usage fixtures during migration. */
export function parseAgentDispatchEnvelope(
  envelope: unknown,
  requestedModel: string | null,
): AgentDispatchResult {
  const body = asRecord(envelope);
  const result = body?.result;
  const text = extractResultText(result);
  if (!text) throw new Error('agent prompt returned no result text');
  const record = asRecord(result);
  const usage = parseReportedUsage(record?.usage);
  return {
    text,
    requestedModel: nonEmptyString(requestedModel),
    returnedModel: parseReturnedModel(record?.model),
    reportedUsage: usage.reportedUsage,
    usageCompleteness: usage.completeness,
    flueSubmissionRef: typeof body?.submissionId === 'string' && body.submissionId
      ? opaqueId('fluesubmission', body.submissionId)
      : null,
  };
}

export function classifyAgentPromptFailure(
  _status: number,
  rawEnvelope: string,
): AgentFailure {
  const error = parseFlueErrorEnvelope(rawEnvelope);
  return classifyFailureText(error.type, error.message);
}

function parseFlueErrorEnvelope(rawEnvelope: string): { type: string; message: string } {
  try {
    const parsed = JSON.parse(rawEnvelope) as { error?: { type?: unknown; message?: unknown } };
    return {
      type: typeof parsed.error?.type === 'string' ? parsed.error.type : '',
      message: typeof parsed.error?.message === 'string' ? parsed.error.message : '',
    };
  } catch {
    return { type: '', message: '' };
  }
}

function extractResultText(result: unknown): string {
  if (typeof result === 'string') return result;
  const record = asRecord(result);
  if (typeof record?.text === 'string') return record.text;
  if (typeof record?.data === 'string') return record.data;
  return '';
}

function parseReturnedModel(value: unknown): AgentReturnedModel | null {
  const record = asRecord(value);
  const provider = nonEmptyString(record?.provider);
  const id = nonEmptyString(record?.id);
  return provider && id ? { provider, id } : null;
}

function parseReportedUsage(value: unknown): {
  reportedUsage: AgentReportedUsage | null;
  completeness: AgentUsageCompleteness;
} {
  const record = asRecord(value);
  if (!record) return { reportedUsage: null, completeness: 'not_reported' };
  const rawValues = [record.input, record.output, record.totalTokens];
  const presentValues = rawValues.filter((raw) => raw !== undefined && raw !== null);
  if (presentValues.length === 0 || presentValues.some((raw) => !isTokenCount(raw))) {
    return { reportedUsage: null, completeness: 'not_reported' };
  }
  const reportedUsage: AgentReportedUsage = {
    inputTokens: isTokenCount(record.input) ? record.input : null,
    outputTokens: isTokenCount(record.output) ? record.output : null,
    cacheReadTokens: isTokenCount(record.cacheRead) ? record.cacheRead : null,
    cacheWriteTokens: isTokenCount(record.cacheWrite) ? record.cacheWrite : null,
    ...(isTokenCount(record.cacheWrite1h) && record.cacheWrite1h > 0
      ? { cacheWrite1hTokens: record.cacheWrite1h }
      : {}),
    totalTokens: isTokenCount(record.totalTokens) ? record.totalTokens : null,
  };
  const values = [
    reportedUsage.inputTokens,
    reportedUsage.outputTokens,
    reportedUsage.totalTokens,
  ];
  if (values.every((tokenCount) => tokenCount === 0)) {
    return { reportedUsage: null, completeness: 'not_reported' };
  }
  return {
    reportedUsage,
    completeness: values.every((tokenCount) => tokenCount !== null) ? 'complete' : 'partial',
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object'
    ? value as Record<string, unknown>
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function isTokenCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

async function buildTurnEnvelopeSafely(
  build: PromptSlackAgentInput['buildTurnEnvelope'],
): Promise<TurnEnvelopeV1 | undefined> {
  if (!build) return undefined;
  try {
    return await build();
  } catch {
    console.warn('[chickpea] turn envelope skipped; the Agent reads settings live this turn');
    return undefined;
  }
}
