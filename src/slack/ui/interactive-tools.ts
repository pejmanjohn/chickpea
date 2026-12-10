import * as v from 'valibot';

import type { SlackStateStore } from '../claim-store.ts';
import {
  AskUserSchema,
  OfferActionsSchema,
  RequestFormSchema,
  SLACK_REQUEST_FORM_TOOL_NAME,
  validateRequestForm,
  type RequestFormInput,
  SLACK_ASK_USER_TOOL_NAME,
  SLACK_OFFER_ACTIONS_TOOL_NAME,
  SLACK_PRESENTATION_TOOL_DEFINITIONS,
  SlackPresentationInputError,
  validateAskUser,
  validateOfferActions,
  type AskUserInput,
  type OfferActionsInput,
} from './presentation-tools.ts';
import {
  UI_SURFACE_TTL_MS,
  uiSurfaceId,
  type ActionsSurfaceSpec,
  type FormSurfaceSpec,
  type QuestionSurfaceSpec,
} from './surface.ts';

/** Fixed turn coordinates the host bound to this request; never model input. */
export interface InteractiveSurfaceScope {
  workspaceId: string;
  channelId: string;
  threadTs: string;
  conversationKind: 'channel' | 'im';
  agentId: string;
  turnJobId: string;
  requesterUserId: string;
}

const SLACK_TS = /^\d{1,16}\.\d{1,16}$/;

/**
 * Where ask_user and offer_actions may mount: the trusted Slack signal's
 * coordinates, or undefined wherever a click could never be admitted like a
 * reply. A click comes back as a message in a Channel or a DM, the only
 * conversations a card records, so a group DM gets none; and a legacy DM
 * session signals its channel-wide key ('dm') rather than the Slack thread a
 * card would be posted in, so a card there could never be delivered or clicked.
 */
export function interactiveSurfaceScope(
  signal: {
    workspaceId: string;
    channelId: string;
    threadTs: string;
    conversationKind?: 'channel' | 'im' | 'mpim';
    slackUserId: string;
    turnJobId: string;
  },
  agentId: string,
): InteractiveSurfaceScope | undefined {
  const conversationKind = signal.conversationKind;
  if (conversationKind !== 'channel' && conversationKind !== 'im') return undefined;
  if (!SLACK_TS.test(signal.threadTs)) return undefined;
  return {
    workspaceId: signal.workspaceId,
    channelId: signal.channelId,
    threadTs: signal.threadTs,
    conversationKind,
    agentId,
    turnJobId: signal.turnJobId,
    requesterUserId: signal.slackUserId,
  };
}

/**
 * Data part naming the question an ask_user posted, so a reply that is only
 * the question (no lead-in prose) still has host text to deliver.
 */
export const SLACK_INTERACTIVE_QUESTION_DATA_NAME = 'slackInteractiveQuestion';
export const SlackInteractiveQuestionSchema = v.strictObject({
  question: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
});
export type SlackInteractiveQuestion = v.InferOutput<typeof SlackInteractiveQuestionSchema>;

/** The one interactive surface a reply may carry; its slot keeps retries idempotent. */
export const INTERACTIVE_SURFACE_SLOT = 'interactive';

export const SLACK_ASK_USER_ACKNOWLEDGEMENT =
  'Question posted as buttons under your reply. End your reply now: at most one short lead-in sentence, and do not list the options. The answer arrives as the next message.';
export const SLACK_REQUEST_FORM_ACKNOWLEDGEMENT =
  'Form posted under your reply. End your reply now: at most one short lead-in sentence, and do not list the fields. The answers arrive as the next message.';
export const SLACK_OFFER_ACTIONS_ACKNOWLEDGEMENT =
  'Buttons recorded under your reply. Do not list them again in prose.';

/** A model-chosen surface posted as its own message under the answer. */
export type InteractiveSurfaceSpec = QuestionSurfaceSpec | ActionsSurfaceSpec | FormSurfaceSpec;

/**
 * A scheduled run's ask_user, offer_actions or request_form. Its post does
 * not exist while it runs, so the surface waits in the run's data and the
 * host records it once the post has a message to sit under.
 */
export const SLACK_SCHEDULED_SURFACE_DATA_NAME = 'slackScheduledSurface';
export const SlackScheduledSurfaceSchema = v.variant('kind', [
  v.strictObject({ kind: v.literal('question'), question: v.unknown() }),
  v.strictObject({ kind: v.literal('actions'), actions: v.unknown() }),
  v.strictObject({ kind: v.literal('form'), form: v.unknown() }),
]);

/** The run's last recorded surface, validated again under the tools' rules; undefined when none passes. */
export function parseScheduledSurface(value: unknown): InteractiveSurfaceSpec | undefined {
  const last = Array.isArray(value) ? value.at(-1) : value;
  const parsed = v.safeParse(SlackScheduledSurfaceSchema, last);
  if (!parsed.success) return undefined;
  const surface = parsed.output;
  try {
    switch (surface.kind) {
      case 'question': return { kind: 'question', question: validateAskUser(v.parse(AskUserSchema, surface.question)) };
      case 'actions': return { kind: 'actions', actions: validateOfferActions(v.parse(OfferActionsSchema, surface.actions)) };
      case 'form': return { kind: 'form', form: validateRequestForm(v.parse(RequestFormSchema, surface.form)) };
    }
  } catch {
    return undefined;
  }
}

export const SCHEDULED_ASK_USER_ACKNOWLEDGEMENT =
  'Question recorded. Chickpea posts it as buttons under this run\'s message. Finish now by calling submit_routine_result: in message, at most one short lead-in sentence, and do not list the options. The answer arrives later as a reply in the thread.';
export const SCHEDULED_REQUEST_FORM_ACKNOWLEDGEMENT =
  'Form recorded. Chickpea posts it under this run\'s message. Finish now by calling submit_routine_result: in message, at most one short lead-in sentence, and do not list the fields. The answers arrive later as a reply in the thread.';
export const SCHEDULED_OFFER_ACTIONS_ACKNOWLEDGEMENT =
  'Buttons recorded under this run\'s message. Do not list them again in prose. Finish by calling submit_routine_result.';

type SurfaceStore = Pick<SlackStateStore, 'executeUiSurface'>;

/**
 * Where a tool's surface waits to be posted: a live turn's pending record,
 * bound to the turn's coordinates; or a scheduled run's data, recorded by the
 * host once the run's post exists.
 */
type SurfaceSink =
  | { store: () => Promise<SurfaceStore>; scope: InteractiveSurfaceScope }
  | { scheduled: (spec: InteractiveSurfaceSpec) => void }
  /** A practice run's: shown to the caller as Slack would show it, posted nowhere, pressed by nobody. */
  | { captured: (spec: InteractiveSurfaceSpec) => void };

export const CAPTURED_ASK_USER_ACKNOWLEDGEMENT =
  'Question recorded. The person sees it as the buttons Slack would post under your answer; nobody can press them in this practice run. End your answer now: at most one short lead-in sentence, and do not list the options.';
export const CAPTURED_REQUEST_FORM_ACKNOWLEDGEMENT =
  'Form recorded. The person sees it as Slack would post it under your answer; nobody can fill it in this practice run. End your answer now: at most one short lead-in sentence, and do not list the fields.';
export const CAPTURED_OFFER_ACTIONS_ACKNOWLEDGEMENT =
  'Buttons recorded. The person sees them as Slack would show them under your answer. Do not list them again in prose.';

async function sinkSurface(sink: SurfaceSink, spec: InteractiveSurfaceSpec): Promise<void> {
  if ('scheduled' in sink) sink.scheduled(spec);
  else if ('captured' in sink) sink.captured(spec);
  else await recordSurface(await sink.store(), sink.scope, spec);
}

function acknowledgement(sink: SurfaceSink, live: string, scheduled: string, captured: string): string {
  return 'scheduled' in sink ? scheduled : 'captured' in sink ? captured : live;
}

/**
 * Persist the validated component as the turn's pending surface before the
 * tool answers, so delivery (or a retried delivery) always finds it. A later
 * attempt of the same turn replaces a surface that was never posted.
 */
async function recordSurface(
  store: SurfaceStore,
  scope: InteractiveSurfaceScope,
  spec: InteractiveSurfaceSpec,
  now = Date.now(),
): Promise<void> {
  if (!store.executeUiSurface) {
    throw new SlackPresentationInputError('Buttons are unavailable here; ask in prose instead.');
  }
  const response = await store.executeUiSurface({
    kind: 'put_surface',
    record: {
      id: uiSurfaceId(scope.turnJobId, INTERACTIVE_SURFACE_SLOT),
      namespace: 'ui',
      workspaceId: scope.workspaceId,
      channelId: scope.channelId,
      threadTs: scope.threadTs,
      conversationThreadTs: scope.threadTs,
      conversationKind: scope.conversationKind,
      agentId: scope.agentId,
      turnJobId: scope.turnJobId,
      requesterUserId: scope.requesterUserId,
      spec,
      status: 'pending_delivery',
      createdAt: now,
      updatedAt: now,
      expiresAt: now + UI_SURFACE_TTL_MS,
    },
  });
  const stored = response.kind === 'surface' ? response.surface : null;
  if (!stored || stored.status !== 'pending_delivery' || stored.messageTs) {
    throw new SlackPresentationInputError('This reply already posted its buttons; answer in prose.');
  }
}

function describe(name: string): string {
  return SLACK_PRESENTATION_TOOL_DEFINITIONS.find((tool) => tool.name === name)!.description;
}

function teaching<T>(run: () => Promise<T>): Promise<T> {
  return run().catch((error: unknown) => {
    if (error instanceof SlackPresentationInputError) throw new Error(error.message);
    throw error;
  });
}

export function createAskUserTool(input: SurfaceSink & {
  /** Lets an empty final reply fall back to the question itself. */
  onRecorded?: (question: string) => void;
}) {
  return {
    name: SLACK_ASK_USER_TOOL_NAME,
    description: describe(SLACK_ASK_USER_TOOL_NAME),
    input: AskUserSchema,
    output: v.string(),
    run: ({ data }: { data: AskUserInput }) => teaching(async () => {
      const question = validateAskUser(data);
      await sinkSurface(input, { kind: 'question', question });
      input.onRecorded?.(question.question);
      return { output: acknowledgement(input, SLACK_ASK_USER_ACKNOWLEDGEMENT, SCHEDULED_ASK_USER_ACKNOWLEDGEMENT, CAPTURED_ASK_USER_ACKNOWLEDGEMENT) };
    }),
  };
}

export function createOfferActionsTool(input: SurfaceSink) {
  return {
    name: SLACK_OFFER_ACTIONS_TOOL_NAME,
    description: describe(SLACK_OFFER_ACTIONS_TOOL_NAME),
    input: OfferActionsSchema,
    output: v.string(),
    run: ({ data }: { data: OfferActionsInput }) => teaching(async () => {
      const actions = validateOfferActions(data);
      await sinkSurface(input, { kind: 'actions', actions });
      return { output: acknowledgement(input, SLACK_OFFER_ACTIONS_ACKNOWLEDGEMENT, SCHEDULED_OFFER_ACTIONS_ACKNOWLEDGEMENT, CAPTURED_OFFER_ACTIONS_ACKNOWLEDGEMENT) };
    }),
  };
}

export function createRequestFormTool(input: SurfaceSink & {
  /** Lets an empty final reply fall back to the form's title. */
  onRecorded?: (question: string) => void;
}) {
  return {
    name: SLACK_REQUEST_FORM_TOOL_NAME,
    description: describe(SLACK_REQUEST_FORM_TOOL_NAME),
    input: RequestFormSchema,
    output: v.string(),
    run: ({ data }: { data: RequestFormInput }) => teaching(async () => {
      const form = validateRequestForm(data);
      await sinkSurface(input, { kind: 'form', form });
      input.onRecorded?.(form.title);
      return { output: acknowledgement(input, SLACK_REQUEST_FORM_ACKNOWLEDGEMENT, SCHEDULED_REQUEST_FORM_ACKNOWLEDGEMENT, CAPTURED_REQUEST_FORM_ACKNOWLEDGEMENT) };
    }),
  };
}
