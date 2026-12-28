import { NamedError } from '../core-error.ts';
import { answerReleaseSetting } from './answer-release-setting.ts';
import { AsyncLocalStorage } from 'node:async_hooks';

import type {
  DeliveredMessage,
  FlueEventContext,
  FlueExecutionInterceptor,
  FlueObservation,
  LlmMessage,
} from '@flue/runtime';

import {
  CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME,
  CHICKPEA_SLACK_AGENT_NAME,
  CHICKPEA_TEST_TURN_AGENT_NAME,
  MANAGED_SUBMISSION_AGENT_NAMES,
} from '../agents/names.ts';
import {
  ARTIFACT_DELIVERY_TOOL_NAMES,
  currentRequestOffersProgressiveStreaming,
  currentRequestProgressiveStreamingMode,
  isCurrentRequestContinuationMarker,
  parseCurrentRequestEnvelope,
  parseModelVisibleCurrentRequestEnvelope,
  type CurrentRequestEnvelope,
} from '../memory/tool-policy.ts';
import { FRONT_DESK_TOOL_NAME } from './front-desk.ts';
import { SLACK_STREAM_ANSWER_TOOL_NAME } from './presentation-intent.ts';
import { SLACK_PRESENT_TABLE_TOOL_NAME, type SlackTablePresentationPart } from './table-presentation.ts';
import {
  componentPost,
  onPost,
  SLACK_ASK_USER_TOOL_NAME,
  SLACK_OFFER_ACTIONS_TOOL_NAME,
  SLACK_REQUEST_FORM_TOOL_NAME,
  type ComponentPostRules,
  type RecordedPart,
} from './ui/presentation-tools.ts';
import { DISPLAY_TOOL_KINDS, type RecordedDisplayComponent } from './ui/display-tools.ts';
import { SURFACE_TOOL_KINDS, type ScheduledSurfacePart } from './ui/interactive-tools.ts';

interface PresentationToolPolicyState {
  batch?: { lastEnd?: number };
  envelope?: CurrentRequestEnvelope;
  /** A scheduled run: its reply ends with submit_routine_result, not with text. */
  routine?: true;
  answerOnly: boolean;
  /** A component was presented: only other presentation tools may follow. */
  presented?: boolean;
  /** This reply's one interactive component (ask_user, offer_actions) exists. */
  interactiveUsed?: boolean;
  /** An ask_user question ended the reply. */
  questionAsked?: boolean;
  artifactDeliveryAttempted: boolean;
  /** A tool ran whose result the host may substitute for the model draft. */
  draftReplacementAttempted?: boolean;
  /** Non-declaration tools currently executing. */
  inFlightTools: number;
  fileDeliveryPending?: () => boolean;
  fileDeliveryAttempted?: () => boolean;
  fileDeliveryRepairing?: () => boolean;
  fileCheckSource?: DeliveredMessage;
  /** Display components this reply's transcript shows as accepted, in call order. */
  displayComponents?: RecordedDisplayComponent[];
  /** Its interactive surfaces and tables, likewise. */
  surfaces?: RecordedPart<ScheduledSurfacePart>[];
  tables?: RecordedPart<SlackTablePresentationPart>[];
  /**
   * Each component names the post it goes with (a scheduled run, its
   * preview): the tools hold the one-per-reply rules per post instead.
   */
  posts?: true;
  /** Posts with their question, next steps or form. */
  interactivePosts?: Set<number>;
  /** Posts a question or form ended. */
  questionPosts?: Set<number>;
}

/** Interactive components: at most one per reply; ask_user ends the reply. */
export const INTERACTIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
  SLACK_ASK_USER_TOOL_NAME,
  SLACK_OFFER_ACTIONS_TOOL_NAME,
  SLACK_REQUEST_FORM_TOOL_NAME,
]);
/** Interactive tools whose answer arrives as the next message: they end the reply. */
const REPLY_ENDING_TOOL_NAMES: ReadonlySet<string> = new Set([
  SLACK_ASK_USER_TOOL_NAME,
  SLACK_REQUEST_FORM_TOOL_NAME,
]);
/**
 * Whether a tool, once it succeeds, leaves the response no more work to do:
 * `stream_answer` streams the answer that follows, and a posted question
 * ends the reply, so this policy refuses the tools that come after either.
 * A front-desk hand-off ends the reply with the host's line. A message that
 * arrives after one waits for a turn of its own.
 */
export function endsResponseWork(toolName: string): boolean {
  return toolName === SLACK_STREAM_ANSWER_TOOL_NAME || toolName === FRONT_DESK_TOOL_NAME ||
    REPLY_ENDING_TOOL_NAMES.has(toolName);
}
/** Display components ride in the answer; other presentation tools may follow them. */
const DISPLAY_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(DISPLAY_TOOL_KINDS));
export const PRESENTATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  SLACK_PRESENT_TABLE_TOOL_NAME,
  ...DISPLAY_TOOL_NAMES,
  ...INTERACTIVE_TOOL_NAMES,
]);

/** How a refused tool's message ends: a scheduled run still owes its result. */
function finishNow(routine: boolean | undefined): string {
  return routine ? 'Call submit_routine_result now with your result; call no other tool.' : 'End your reply now.';
}

export class SlackInteractiveComponentLimitError extends NamedError {
  constructor(routine?: boolean) {
    super(`Use at most one of ask_user, request_form or offer_actions per reply. ${finishNow(routine)}`);
  }
}

const ROUTINE_RESULT_TOOL_NAME = 'submit_routine_result';
export const FILE_REPAIR_TOOLS: ReadonlySet<string> = new Set([
  'read', 'glob', 'grep', 'post_artifact', 'complete_file_delivery', ROUTINE_RESULT_TOOL_NAME,
  SLACK_STREAM_ANSWER_TOOL_NAME, SLACK_PRESENT_TABLE_TOOL_NAME,
]);

/**
 * Tools after which the host can replace the model's draft at delivery: an
 * Agent creation swaps in the welcome, and a front-desk hand-off swaps in its
 * line. A streamed answer could then be overwritten, so a later declaration
 * is refused and the reply stays terminal. A memory write is not one: the
 * answer delivers as written, and a lease that fails on lost access replaces
 * a streamed answer with the failure notice, as for any turn.
 */
export const DRAFT_REPLACING_TOOL_NAMES: ReadonlySet<string> = new Set([
  'apply_workspace_changes',
  'undo_workspace_change',
  FRONT_DESK_TOOL_NAME,
]);

const submissionPolicy = new AsyncLocalStorage<PresentationToolPolicyState>();

/** Rebound from durable completion state on every agent render, including replay. */
export function bindFileDeliveryCheck(pending: () => boolean, attempted?: () => boolean, repairing?: () => boolean): void {
  const active = submissionPolicy.getStore();
  if (active) {
    active.fileDeliveryPending = pending;
    if (attempted) active.fileDeliveryAttempted = attempted;
    if (repairing) active.fileDeliveryRepairing = repairing;
  }
}

/**
 * Keep the input the finish hook was answering for this submission's declarations.
 * Never promote a check's own attributes to a requester. A resumed attempt with
 * no original delivery still has the durable export guard and file destination.
 */
export function beginFileCheck(source: DeliveredMessage): void {
  const active = submissionPolicy.getStore();
  if (active) active.fileCheckSource = source;
}

export function deliveryForToolDeclarations(delivery: DeliveredMessage): DeliveredMessage {
  if (delivery.kind !== 'signal' || delivery.type !== 'slack.file_delivery_check') return delivery;
  return submissionPolicy.getStore()?.fileCheckSource ?? delivery;
}

/** Flue emits tool_start before intercepting execution. Apply the same gate to observers. */
export function fileCheckDeniesTool(name: string): boolean {
  const active = submissionPolicy.getStore();
  return !FILE_REPAIR_TOOLS.has(name) && (!!active?.fileCheckSource || active?.fileDeliveryRepairing?.() === true);
}

/** Bound on every render of a run whose components name their post. */
export function bindPostedComponents(): void {
  const active = submissionPolicy.getStore();
  if (active) active.posts = true;
}

/**
 * Where components name their post, refuse one its post can no longer take,
 * as the interceptor refuses one a reply can no longer take: nothing more on
 * a post after its question, and one question, next steps or form a post.
 * Neither tells the run to stop: another post may still need its own.
 * Elsewhere it does nothing.
 */
function admitPostComponent(post: number, interactive: boolean): void {
  const active = submissionPolicy.getStore();
  if (!active?.posts) return;
  if (active.questionPosts?.has(post)) {
    throw new Error(`Post ${post} ends with its question, so add nothing more to it.`);
  }
  if (interactive && active.interactivePosts?.has(post)) {
    throw new Error(`Post ${post} already has its question, next steps or form; use at most one of ask_user, request_form or offer_actions per post.`);
  }
}

/** Once an interactive component is recorded for its post. */
function notePostComponent(post: number, toolName: string): void {
  const active = submissionPolicy.getStore();
  if (!active?.posts) return;
  (active.interactivePosts ??= new Set()).add(post);
  if (REPLY_ENDING_TOOL_NAMES.has(toolName)) (active.questionPosts ??= new Set()).add(post);
}

/** What a run whose components name their post hands its component tools. */
export const POST_COMPONENT_RULES: ComponentPostRules = { admit: admitPostComponent, note: notePostComponent };

export class SlackAnswerOnlyToolDeniedError extends NamedError {
  constructor(routine?: boolean) {
    super(
      'This response declared answer-only delivery. Finish the answer using facts already gathered; additional tools are unavailable. Do not claim a denied tool ran or attached a file. Include useful information inline.' +
        (routine ? ` ${finishNow(routine)}` : ''),
    );
  }
}

/** Tools after a posted question: the answer arrives as the next message. */
export class SlackQuestionPostedToolDeniedError extends NamedError {
  constructor(routine?: boolean) {
    super(routine
      ? `Your question is posted with this run's result. ${finishNow(routine)}`
      : 'Your question is posted, so this reply is finished. Do not call more tools; end your reply now.');
  }
}

export class SlackPresentationToolUnavailableError extends NamedError {
  constructor() {
    super('This response does not offer a progressive-delivery declaration.');
  }
}

/** Submission-scoped execution authority for the declaration-only response path. */
export const presentationToolPolicyInterceptor: FlueExecutionInterceptor = async (
  operation,
  context,
  next,
) => {
  const active = submissionPolicy.getStore();
  if (
    operation.type === 'agent' &&
    MANAGED_SUBMISSION_AGENT_NAMES.some((name) => name === context.agentName) &&
    active === undefined
  ) {
    return submissionPolicy.run({
      answerOnly: false,
      artifactDeliveryAttempted: false,
      inFlightTools: 0,
      ...(context.agentName === CHICKPEA_SLACK_AGENT_NAME ? { batch: {} } : {}),
      ...(context.agentName === CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME ? { routine: true as const } : {}),
    }, next);
  }

  if (operation.type !== 'tool' || active === undefined) return next();

  if (fileCheckDeniesTool(operation.toolName)) {
    throw new Error('File delivery repair can only read and export existing files.');
  }

  if (operation.toolName === SLACK_STREAM_ANSWER_TOOL_NAME) {
    assertFileDeliveryChecked(active);
    if (!currentRequestOffersProgressiveStreaming(active.envelope) || declarationRefused(active)) {
      throw new SlackPresentationToolUnavailableError();
    }
    const result = await next();
    assertFileDeliveryChecked(active);
    // Another tool in the same model batch may have begun an upload while
    // the declaration was awaiting its result. File delivery wins until the
    // answer-only lock is committed; never acknowledge both paths. A final
    // answer likewise cannot be declared beside a tool still running.
    if (declarationRefused(active)) {
      throw new SlackPresentationToolUnavailableError();
    }
    active.answerOnly = true;
    return result;
  }

  // Where components name their post, the tool knows its post and admits it (admitPostComponent).
  if (operation.toolName === SLACK_PRESENT_TABLE_TOOL_NAME || DISPLAY_TOOL_NAMES.has(operation.toolName)) {
    assertFileDeliveryChecked(active);
    if (!active.posts && active.questionAsked) throw new SlackQuestionPostedToolDeniedError(active.routine);
    if (!active.posts && active.answerOnly) throw new SlackAnswerOnlyToolDeniedError(active.routine);
    const result = await next();
    assertFileDeliveryChecked(active);
    active.presented = true;
    return result;
  }

  if (INTERACTIVE_TOOL_NAMES.has(operation.toolName)) {
    assertFileDeliveryChecked(active);
    if (!active.posts) {
      if (active.questionAsked) throw new SlackQuestionPostedToolDeniedError(active.routine);
      if (active.answerOnly) throw new SlackAnswerOnlyToolDeniedError(active.routine);
      if (active.interactiveUsed) throw new SlackInteractiveComponentLimitError(active.routine);
    }
    const result = await next();
    assertFileDeliveryChecked(active);
    active.interactiveUsed = true;
    active.presented = true;
    // A question ends the reply: its answer arrives as the next message.
    if (REPLY_ENDING_TOOL_NAMES.has(operation.toolName)) {
      active.answerOnly = true;
      active.questionAsked = true;
    }
    return result;
  }

  // A scheduled run's result is its reply: the components above ride with it.
  if (operation.toolName === ROUTINE_RESULT_TOOL_NAME) return next();
  if (active.questionAsked) throw new SlackQuestionPostedToolDeniedError(active.routine);
  if (active.answerOnly || active.presented) throw new SlackAnswerOnlyToolDeniedError(active.routine);
  // A failed/uncertain upload may already have staged a private file. Keep
  // that response on terminal delivery too; never stream ahead of its result.
  if (isArtifactUploadTool(operation.toolName)) {
    active.artifactDeliveryAttempted = true;
  }
  if (DRAFT_REPLACING_TOOL_NAMES.has(operation.toolName)) {
    active.draftReplacementAttempted = true;
  }
  active.inFlightTools += 1;
  try {
    return await next();
  } finally {
    active.inFlightTools -= 1;
  }
};

export function isArtifactUploadTool(name: string): boolean {
  // An empty completion is bookkeeping, not an upload attempt. Its actual
  // staging is recorded by the durable callback bound above.
  return ARTIFACT_DELIVERY_TOOL_NAMES.has(name) && name !== 'complete_file_delivery';
}

/**
 * A declaration cannot be honored once a file may be staged, the draft may be
 * replaced, or (final-answer mode) another tool is still running.
 */
function declarationRefused(state: PresentationToolPolicyState): boolean {
  return artifactDeliveryAttempted(state) || state.draftReplacementAttempted === true ||
    state.interactiveUsed === true ||
    (currentRequestProgressiveStreamingMode(state.envelope) === 'final_answer' &&
      state.inFlightTools > 0);
}

function artifactDeliveryAttempted(state: PresentationToolPolicyState): boolean {
  return state.artifactDeliveryAttempted || state.fileDeliveryAttempted?.() === true;
}

export function checkRoutineFiles() {
  const active = submissionPolicy.getStore();
  if (active) assertFileDeliveryChecked(active);
}

function assertFileDeliveryChecked(state: PresentationToolPolicyState): void {
  if (state.fileDeliveryPending?.()) {
    throw new Error('Finish file delivery with complete_file_delivery before declaring the final presentation.');
  }
}

/** Rehydrate declaration authority from durable current-response tool history. */
export function observePresentationToolPolicy(
  observation: FlueObservation,
  context: FlueEventContext,
): void {
  const active = submissionPolicy.getStore();
  if (!active) return;
  // Flue publishes deltas only after their writer flush.
  if (active.batch && (observation.type === 'text_delta' || observation.type === 'thinking_delta')) {
    active.batch.lastEnd = Date.now();
  }
  if (observation.type !== 'turn_request' || observation.purpose !== 'agent' ||
    !MANAGED_SUBMISSION_AGENT_NAMES.some(name => name === context.agentName)) return;

  const current = currentResponsePolicy(observation.request.input.messages);
  // A test run's ask carries no host envelope, whatever its text says; its components are rebuilt as a reply's are.
  if (current.envelope && context.agentName !== CHICKPEA_TEST_TURN_AGENT_NAME) active.envelope = current.envelope;
  else delete active.envelope;
  if (current.successfulDeclaration) active.answerOnly = true;
  if (current.presented) active.presented = true;
  if (current.interactiveUsed) active.interactiveUsed = true;
  if (current.questionAsked) {
    active.answerOnly = true;
    active.questionAsked = true;
  }
  if (current.artifactDeliveryAttempted) active.artifactDeliveryAttempted = true;
  if (current.draftReplacementAttempted) active.draftReplacementAttempted = true;
  for (const post of current.interactivePosts ?? []) (active.interactivePosts ??= new Set()).add(post);
  for (const post of current.questionPosts ?? []) (active.questionPosts ??= new Set()).add(post);
  active.displayComponents = current.displayComponents;
  active.surfaces = current.surfaces;
  active.tables = current.tables;
}

/**
 * The display components this reply already recorded, rebuilt from its
 * durable transcript at every model request. Flue renders the agent, and so
 * its display tools, again before every model turn (and after a restart);
 * each fresh closure merges these instead of starting from an empty list.
 */
export function replyDisplayHistory(): readonly RecordedDisplayComponent[] {
  return submissionPolicy.getStore()?.displayComponents ?? [];
}

/** Its surfaces and tables, likewise (postPartWriter). */
export const replySurfaceHistory = () => submissionPolicy.getStore()?.surfaces ?? [];
export const replyTableHistory = () => submissionPolicy.getStore()?.tables ?? [];

function currentResponsePolicy(messages: readonly LlmMessage[]): {
  envelope?: CurrentRequestEnvelope;
  successfulDeclaration: boolean;
  artifactDeliveryAttempted: boolean;
  draftReplacementAttempted: boolean;
  presented?: boolean;
  interactiveUsed?: boolean;
  questionAsked?: boolean;
  displayComponents: RecordedDisplayComponent[];
  surfaces: RecordedPart<ScheduledSurfacePart>[];
  tables: RecordedPart<SlackTablePresentationPart>[];
  interactivePosts?: Set<number>;
  questionPosts?: Set<number>;
} {
  let newestUserIndex = -1;
  let envelope: CurrentRequestEnvelope | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'user') continue;
    if (isCurrentRequestContinuationMarker(message)) continue;
    newestUserIndex = index;
    envelope = envelopeFromUserMessage(message);
    if (envelope && userMessageTexts(message).some((text) => text.startsWith('<slack_file_delivery_check '))) continue;
    break;
  }
  if (newestUserIndex < 0) {
    return {
      successfulDeclaration: false,
      artifactDeliveryAttempted: false,
      draftReplacementAttempted: false,
      displayComponents: [],
      surfaces: [],
      tables: [],
    };
  }

  const declaredCalls = new Set<string>();
  /** Each presentation call, by id, with the post it named. */
  const presentationCalls = new Map<string, number>();
  /** What each records once it succeeds. */
  const records = new Map<string, () => void>();
  const displayComponents: RecordedDisplayComponent[] = [];
  const surfaces: RecordedPart<ScheduledSurfacePart>[] = [];
  const tables: RecordedPart<SlackTablePresentationPart>[] = [];
  const interactivePosts = new Set<number>();
  const questionPosts = new Set<number>();
  let presented = false;
  let interactiveUsed = false;
  let questionAsked = false;
  let successfulDeclaration = false;
  let artifactDeliveryAttempted = false;
  let draftReplacementAttempted = false;
  for (const message of messages.slice(newestUserIndex + 1)) {
    if (message.role === 'assistant') {
      for (const content of message.content) {
        if (content.type === 'toolCall' && isArtifactUploadTool(content.name)) {
          artifactDeliveryAttempted = true;
        }
        if (content.type === 'toolCall' && DRAFT_REPLACING_TOOL_NAMES.has(content.name)) {
          draftReplacementAttempted = true;
        }
        if (content.type === 'toolCall' && content.name === SLACK_STREAM_ANSWER_TOOL_NAME) {
          declaredCalls.add(content.id);
        }
        if (content.type === 'toolCall' && PRESENTATION_TOOL_NAMES.has(content.name)) {
          const { id: toolCallId, name, arguments: { post: _post, ...spec } } = content;
          const post = componentPost(content.arguments) ?? 1;
          presentationCalls.set(toolCallId, post);
          const kind = DISPLAY_TOOL_KINDS[name];
          const surface = SURFACE_TOOL_KINDS[name];
          records.set(toolCallId, kind ? () => displayComponents.push({ toolCallId, ...onPost({ kind, spec }, post) })
            : surface ? () => surfaces.push({ toolCallId, part: onPost({ kind: surface, [surface]: spec } as unknown as ScheduledSurfacePart, post) })
            : () => tables.push({ toolCallId, part: onPost(spec as SlackTablePresentationPart, post) }));
        }
      }
      continue;
    }
    const presentedPost = message.role === 'toolResult' && message.isError === false
      ? presentationCalls.get(message.toolCallId)
      : undefined;
    if (message.role === 'toolResult' && presentedPost !== undefined) {
      presented = true;
      records.get(message.toolCallId)?.();
      if (INTERACTIVE_TOOL_NAMES.has(message.toolName)) {
        interactiveUsed = true;
        interactivePosts.add(presentedPost);
      }
      if (REPLY_ENDING_TOOL_NAMES.has(message.toolName)) {
        questionAsked = true;
        questionPosts.add(presentedPost);
      }
    }
    if (
      message.role === 'toolResult' &&
      message.toolName === SLACK_STREAM_ANSWER_TOOL_NAME &&
      message.isError === false &&
      declaredCalls.has(message.toolCallId)
    ) {
      successfulDeclaration = true;
    }
  }
  return {
    ...(envelope ? { envelope } : {}),
    ...(presented ? { presented } : {}),
    ...(interactiveUsed ? { interactiveUsed } : {}),
    ...(questionAsked ? { questionAsked } : {}),
    ...(interactivePosts.size ? { interactivePosts } : {}),
    ...(questionPosts.size ? { questionPosts } : {}),
    successfulDeclaration,
    artifactDeliveryAttempted,
    draftReplacementAttempted,
    displayComponents,
    surfaces,
    tables,
  };
}

function envelopeFromUserMessage(
  message: Extract<LlmMessage, { role: 'user' }>,
): CurrentRequestEnvelope | undefined {
  const texts = userMessageTexts(message);
  for (let index = texts.length - 1; index >= 0; index -= 1) {
    const envelope = parseModelVisibleCurrentRequestEnvelope(texts[index]!);
    if (envelope) return envelope;
  }
  return undefined;
}

function userMessageTexts(message: Extract<LlmMessage, { role: 'user' }>): string[] {
  return typeof message.content === 'string' ? [message.content]
    : message.content.flatMap((content) => content.type === 'text' ? [content.text] : []);
}

export const answerBatchClock = () => submissionPolicy.getStore()?.batch;

/** A scheduling hint only. The receipt relay still decides what may reach Slack. */
export function hostAnswerRelease(env: Parameters<typeof answerReleaseSetting>[0], message?: string, channelId?: string) {
  const setting = answerReleaseSetting(env, channelId);
  if (!setting) return false;
  // Before dispatch there is no tool history. Flue supplies the live policy at attach.
  if (message === undefined) return canBatchAnswer(true) && setting;
  const envelope = parseCurrentRequestEnvelope(message);
  return !!envelope && batchAllowed(true, { envelope, answerOnly: false, artifactDeliveryAttempted: false, inFlightTools: 0 }) && setting;
}

export function canBatchAnswer(host: boolean): boolean {
  return batchAllowed(host, submissionPolicy.getStore());
}

function batchAllowed(host: boolean, state: PresentationToolPolicyState | undefined): boolean {
  return !!state && (host || state.answerOnly) && currentRequestOffersProgressiveStreaming(state.envelope) &&
    !state.presented && !state.questionAsked && !state.fileDeliveryPending?.() &&
    !state.fileDeliveryRepairing?.() && !declarationRefused(state);
}
