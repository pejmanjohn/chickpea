/**
 * A press on a control of a message in a web conversation, and the submit
 * or dismiss of its open modal: the pickers a read offers, the control a
 * token names, and the Slack action or view submission the Slack handlers
 * are given. See src/admin/web-chat-routes.ts.
 */
import {
  type SlackUiAction, type SlackUiState, MAX_VIEW_STATE_BYTES, parseNormalizedUiState, isHostUiActionId,
} from '../slack/ui/interaction-payload.ts';
import { resolveControl } from '../web-chat/display-model.ts';
import { calendarDate, clockTime, localDateTimeSeconds } from '../web-chat/local-time.ts';
import type { WebChatMessage, WebChatModal } from '../web-chat/types.ts';
import {
  type Chat, type Refusal, type Viewer, type WebChatRouteHost, type WebChatViewClosed,
  INVALID_REQUEST, READ_FACTS_TTL_MS, STALE_CONTROL, TRY_AGAIN, UNSUPPORTED, current, panel, record, refused, remember, replaced,
} from './web-chat-viewer.ts';

const MAX_PICKER_OPTIONS = 500;

export type PickerKind = 'user' | 'channel';
export interface PickerOption { id: string; label: string }
/** The people and Channels a viewer may choose, each list read once at most. */
export type PickerDirectory = (kind: PickerKind) => Promise<readonly PickerOption[]>;

export function pickerKind(type: unknown): PickerKind | undefined {
  if (type === 'users_select' || type === 'multi_users_select') return 'user';
  return type === 'conversations_select' || type === 'multi_conversations_select' ? 'channel' : undefined;
}

/**
 * The people and Channels this viewer may choose in a picker, in a stable
 * order: the team's active members, and the Channels the viewer can see.
 * One directory serves every message of a response. A read reuses the
 * Channels Slack listed moments ago; a press (`fresh`) asks Slack again and
 * the next read sees what it learned.
 */
export function pickerDirectory(host: WebChatRouteHost, chat: Chat, fresh: boolean): PickerDirectory {
  const { workspaceId, slackUserId } = chat.person;
  const ordered = (options: PickerOption[]) => options
    .sort((left, right) => left.label.localeCompare(right.label) || (left.id < right.id ? -1 : 1))
    .slice(0, MAX_PICKER_OPTIONS);
  const lists: Record<PickerKind, () => Promise<PickerOption[]>> = {
    user: async () => {
      const members = (await host.stores.identity.listMemberships()).filter(({ status }) => status === 'active');
      const people = await Promise.all(members.map(({ userId }) => host.stores.identity.getUser(userId)));
      return people.flatMap((user) => user?.slackTeamId === workspaceId
        ? [{ id: user.slackUserId, label: user.displayName ?? '' }]
        : []);
    },
    channel: () => remember(`${workspaceId}:channels:${slackUserId}`, READ_FACTS_TTL_MS, async () => {
      const [listed, mine] = await Promise.all([chat.transport.listChannels(), chat.transport.listMemberChannels(slackUserId)]);
      return listed.channels.flatMap((channel) => !channel.archived && channel.name && (!channel.private || mine.has(channel.id))
        ? [{ id: channel.id, label: channel.name }]
        : []);
    }, fresh),
  };
  const read: Partial<Record<PickerKind, Promise<readonly PickerOption[]>>> = {};
  return (kind) => read[kind] ??= lists[kind]().then((options) => ordered([...options]), (error: unknown) => {
    // A read draws a picker it cannot fill as empty; a press must know what the viewer may choose.
    if (fresh) throw error;
    return [];
  });
}

/** A picker's token carries a digest of the options issued with it, so a choice names one of exactly those. */
export async function optionsDigest(options: readonly PickerOption[]): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(options.map(({ id }) => id).join(','))));
  return Array.from(bytes.slice(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** What controls are drawn in and their tokens bound to: a message, or the open modal under its view id. */
export type Drawn = Pick<WebChatMessage, 'ts' | 'revision' | 'blocks'>;

/** The open modal as its controls are bound: its view id for a `ts`, and the revision it was last drawn at. */
export function modalDrawn(modal: WebChatModal): Drawn & { blocks: unknown[]; view: Record<string, unknown> } {
  const view = record(modal.view) ?? {};
  return { ts: modal.id, revision: Number(modal.hash), blocks: Array.isArray(view.blocks) ? view.blocks : [], view };
}

/** The token of the control at `path`, bound to the revision drawn and to what its picker offers. */
export async function controlToken(chat: Chat, drawn: Drawn, path: string, type: unknown, directory: PickerDirectory): Promise<string> {
  const picker = pickerKind(type);
  return chat.sealer.seal('control', [drawn.ts, drawn.revision, path, ...(picker ? [await optionsDigest(await directory(picker))] : [])]);
}

interface Control { element: Record<string, unknown>; block: Record<string, unknown>; digest: unknown }

/** A control token opened for this message at its current revision, with the recorded element and block it names. */
async function controlOf(chat: Chat, message: Drawn, token: unknown): Promise<Control | Refusal> {
  const opened = await chat.sealer.open('control', token);
  if (!Array.isArray(opened) || opened[0] !== message.ts || typeof opened[2] !== 'string') return INVALID_REQUEST;
  if (opened[1] !== message.revision) return STALE_CONTROL;
  const path = opened[2];
  const element = resolveControl(message.blocks, path);
  if (!element) return INVALID_REQUEST;
  // An element sits in its block's `elements`, `actions`, `accessory` or `element`.
  const steps = path.split('.');
  const block = steps.slice(0, /^\d+$/.test(steps.at(-1)!) ? -2 : -1)
    .reduce<unknown>((at, step) => (at as Record<string, unknown>)[step], message.blocks);
  return { element, block: record(block) ?? {}, digest: opened[3] };
}

/** What a press reads its pickers with, and whether one of them no longer offers what its token was issued with. */
interface Picking { directory: PickerDirectory; changed: boolean }

/**
 * What the person chose or entered in one control, as Slack's `state.values`
 * holds it. A date, a time, and a date and time arrive as the browser's
 * inputs give them (src/web-chat/local-time.ts). A choice is an index into
 * the options the server issued: any other is refused. A picker's options
 * are read again from Slack and the stores, and a picker that offers
 * anything else by now is stale, so a choice is always of a person or a
 * Channel the viewer may still choose.
 */
async function entered(
  chat: Chat, control: Control, value: unknown, picking: Picking,
): Promise<{ type: string; value?: string; selected?: string[] } | Refusal> {
  const { element } = control;
  const type = String(element.type);
  if (/_input$/.test(type)) {
    if (typeof value !== 'string' || (type === 'number_input' && !Number.isFinite(Number(value)))) return INVALID_REQUEST;
    return { type, value };
  }
  if (/picker$/.test(type)) {
    if (typeof value !== 'string') return INVALID_REQUEST;
    if (!value) return { type };
    const seconds = type === 'datetimepicker' ? localDateTimeSeconds(value, chat.timezone) : undefined;
    const read = type === 'datepicker' ? calendarDate(value) : type === 'timepicker' ? clockTime(value) : seconds?.toFixed(0);
    return read === undefined ? INVALID_REQUEST : { type, selected: [read] };
  }
  const picker = pickerKind(type);
  let issued: unknown[];
  if (picker) {
    const options = await picking.directory(picker);
    if (await optionsDigest(options) !== control.digest) {
      picking.changed = true;
      return STALE_CONTROL;
    }
    issued = options.map(({ id }) => id);
  } else {
    issued = (Array.isArray(element.options) ? element.options : []).map((option) => record(option)?.value);
  }
  const many = type.startsWith('multi_') || type === 'checkboxes';
  const indexes = many && Array.isArray(value) ? value : many ? undefined : [value];
  const selected = indexes?.map((index) => Number.isInteger(index) ? issued[index as number] : undefined);
  if (!selected || selected.some((chosen) => typeof chosen !== 'string')) return INVALID_REQUEST;
  return { type, selected: selected as string[] };
}

/** What the person entered in the controls of a message or a modal, by field token, as Slack's `state.values`. */
async function stateOf(chat: Chat, drawn: Drawn, entries: unknown, picking: Picking, maxBytes?: number): Promise<SlackUiState | Refusal> {
  const values: Record<string, Record<string, unknown>> = {};
  for (const [token, value] of Object.entries(record(entries) ?? {})) {
    const field = await controlOf(chat, drawn, token);
    if (refused(field)) return field;
    const blockId = field.block.block_id;
    // As Slack's state is read: only the host's own blocks.
    if (typeof blockId !== 'string' || !blockId.startsWith('chickpea.') || typeof field.element.action_id !== 'string') continue;
    const filled = await entered(chat, field, value, picking);
    if (refused(filled)) return filled;
    (values[blockId] ??= {})[field.element.action_id] = filled;
  }
  return parseNormalizedUiState(values, maxBytes === undefined ? {} : { maxBytes }) ?? INVALID_REQUEST;
}

/** The Slack action of the control pressed, with what the person entered beside it. */
async function actionOf(
  chat: Chat, message: WebChatMessage, body: Record<string, unknown>, picking: Picking,
): Promise<SlackUiAction | Refusal> {
  const control = await controlOf(chat, message, body.control);
  if (refused(control)) return control;
  const { element, block } = control;
  if (!isHostUiActionId(element.action_id) || typeof block.block_id !== 'string') return UNSUPPORTED;
  let selected: string[] = [];
  if (element.type !== 'button') {
    const chosen = await entered(chat, control, body.choice, picking);
    if (refused(chosen)) return chosen;
    selected = chosen.selected ?? [];
  }
  const state = await stateOf(chat, message, body.values, picking);
  if (refused(state)) return state;
  return {
    workspaceId: chat.conversation.workspaceId,
    userId: chat.person.slackUserId,
    containerType: 'message',
    channelId: chat.conversation.channelId,
    messageTs: message.ts,
    threadTs: message.threadTs ?? null,
    isEphemeral: message.ephemeralRecipient !== undefined,
    viewId: null,
    actionId: element.action_id,
    blockId: block.block_id,
    actionType: String(element.type),
    value: typeof element.value === 'string' ? element.value : null,
    selected,
    state,
    actionTs: (Date.now() / 1_000).toFixed(6),
    triggerId: 'web',
    message: { ts: message.ts, text: message.text, blocks: (message.blocks ?? []) as Array<Record<string, unknown>> },
  };
}

/** An action's answer, and whether it is the first answer its Idempotency-Key keeps. */
export interface Acted { answer: object; keep: boolean }

/**
 * A press, as the click handler decides it; one addressed to the open modal
 * is its submit or its dismiss (pressModal). Only a press whose answer was
 * admitted, or that opened a modal, keeps its answer. One that changed
 * nothing, or whose form the handler asked the person to correct in the
 * conversation, answers without keeping it. A card that was answered, closed
 * or replaced is stale, and any other refusal is the handler's, so each is
 * decided again when pressed again.
 */
export async function press(host: WebChatRouteHost, viewer: Viewer, chat: Chat, body: Record<string, unknown>): Promise<Acted | Refusal> {
  const ts = await chat.sealer.open('message', body.message);
  if (typeof ts !== 'string') return INVALID_REQUEST;
  const { workspaceId, channelId } = chat.conversation;
  const named = { op: 'message' as const, workspaceId, channelId, viewerSlackUserId: chat.person.slackUserId, ts };
  const found = await panel(host, named);
  if (!found.ok || found.op !== 'message') return !found.ok && found.error === 'conversation_replaced' ? replaced(host, viewer) : TRY_AGAIN;
  const { message } = found;
  const modal = found.conversation.openModal;
  if (!message && modal?.id === ts) return pressModal(host, viewer, chat, modal, body);
  if (body.dismiss === true) {
    // Only a modal is dismissed, and one that is open no longer is closed already.
    return message || body.control !== undefined || !ts.startsWith(`${channelId}.`) ? INVALID_REQUEST : answered(host, viewer, false);
  }
  if (!message || body.messageRevision !== message.revision) return STALE_CONTROL;
  const picking: Picking = { directory: pickerDirectory(host, chat, true), changed: false };
  let action: SlackUiAction | Refusal;
  try {
    action = await actionOf(chat, message, body, picking);
  } catch {
    return TRY_AGAIN;
  }
  if (refused(action)) {
    // The card is counted as changed, so the next read gives it again with what its pickers offer now.
    if (picking.changed) await panel(host, { ...named, touch: true });
    return action;
  }
  const pressed = await (host.press ?? (async (pressing) =>
    (await import('../channels/slack.ts')).pressWebConversationControl(pressing, host.env)))(action);
  switch (pressed) {
    case 'admitted':
    case 'opened':
    case 'ignored':
    case 'invalid':
      return answered(host, viewer, pressed === 'admitted' || pressed === 'opened');
    case 'answered':
    case 'closed':
    case 'not_current':
      return STALE_CONTROL;
    case 'wrong_user':
      return { status: 403, error: 'not_allowed' };
    case 'unsupported':
      return UNSUPPORTED;
    case 'unavailable':
      return TRY_AGAIN;
  }
}

/** The live conversation as an action's answer names it. */
async function answered(host: WebChatRouteHost, viewer: Viewer, keep: boolean): Promise<Acted | Refusal> {
  const answer = await current(host, viewer);
  return refused(answer) ? answer : { answer, keep };
}

/** A modal's field errors, by each field's token: Slack keys them by the block of the field. */
async function fieldErrors(chat: Chat, drawn: Drawn & { blocks: unknown[] }, errors: unknown, directory: PickerDirectory): Promise<Record<string, string>> {
  const byToken: Record<string, string> = {};
  for (const [index, block] of drawn.blocks.entries()) {
    const { block_id: blockId, element } = record(block) ?? {};
    const message = typeof blockId === 'string' ? record(errors)?.[blockId] : undefined;
    const field = record(element);
    if (typeof message === 'string' && field) byToken[await controlToken(chat, drawn, `${index}.element`, field.type, directory)] = message;
  }
  return byToken;
}

/**
 * A press addressed to the open modal. A dismiss closes it, and tells a
 * view that asked (`notify_on_close`). A submit names the modal's own
 * token, and what the person entered is read as a message's fields are: a
 * choice is one the server issued, of what its picker offers now. The
 * submit then claims the modal as it was drawn, in the store: a dismiss, a
 * redraw, New chat or another submit that got there first leaves it stale,
 * and the handler hears nothing. The submission goes to Slack's view
 * submission handler as the person's own. Field errors answer the request,
 * the claim ends and the modal stays open; otherwise the claimed modal, and
 * no other, is closed before the answer, unless the handler drew another in
 * its place. What the person entered is handed on and kept nowhere here.
 */
async function pressModal(
  host: WebChatRouteHost, viewer: Viewer, chat: Chat, modal: WebChatModal, body: Record<string, unknown>,
): Promise<Acted | Refusal> {
  const drawn = modalDrawn(modal);
  if (body.messageRevision !== drawn.revision) return STALE_CONTROL;
  const { workspaceId, channelId } = chat.conversation;
  const here = { workspaceId, channelId };
  const open = { ...here, viewId: modal.id, hash: modal.hash };
  const view: WebChatViewClosed = {
    workspaceId, userId: chat.person.slackUserId, viewId: modal.id,
    callbackId: typeof drawn.view.callback_id === 'string' ? drawn.view.callback_id : '',
    privateMetadata: typeof drawn.view.private_metadata === 'string' ? drawn.view.private_metadata : '',
  };
  const notWritten = async (error: string): Promise<Refusal> => {
    if (error === 'not_found' || error === 'hash_conflict' || error === 'modal_claimed') return STALE_CONTROL;
    if (error !== 'channel_not_found') return TRY_AGAIN;
    // A state owner from before these operations refuses them the same way, with the generation still live.
    const live = await replaced(host, viewer);
    return live.conversation === chat.handle ? TRY_AGAIN : live;
  };
  if (body.dismiss === true) {
    if (body.control !== undefined) return INVALID_REQUEST;
    const closed = await host.webChat.execute({ op: 'close_modal', ...open });
    // A modal that closed meanwhile is closed, which is what the dismiss asked.
    if (!closed.ok && closed.error === 'not_found') return answered(host, viewer, false);
    if (!closed.ok) return notWritten(closed.error);
    if (drawn.view.notify_on_close === true) await host.closed?.(view);
    return answered(host, viewer, true);
  }
  const token = await chat.sealer.open('control', body.control);
  if (!Array.isArray(token) || token[0] !== modal.id || token[2] !== 'submit') return INVALID_REQUEST;
  if (token[1] !== drawn.revision) return STALE_CONTROL;
  const picking: Picking = { directory: pickerDirectory(host, chat, true), changed: false };
  let state: SlackUiState | Refusal;
  try {
    state = await stateOf(chat, drawn, body.values, picking, MAX_VIEW_STATE_BYTES);
  } catch {
    return TRY_AGAIN;
  }
  // A picker that offers something else by now is drawn by the next read, at the same revision, beside what was typed.
  if (refused(state)) return state;
  const claimed = await host.webChat.execute({ op: 'claim_modal', ...open });
  if (!claimed.ok || !claimed.triggerId || !claimed.modal?.claim) return notWritten(claimed.ok ? '' : claimed.error);
  const { triggerId } = claimed;
  const mine = { ...open, claim: claimed.modal.claim.id };
  let settled = false;
  try {
    const submitted = await (host.submit ?? (async (submitting, conversation) =>
      (await import('../channels/slack.ts')).submitWebConversationModal(submitting, conversation, host.env)))({ ...view, state, triggerId }, channelId);
    if (submitted === 'unavailable') return TRY_AGAIN;
    const { response_action: responseAction, errors, view: next } = submitted.responseAction ?? {};
    if (responseAction === 'errors') {
      const byField = await fieldErrors(chat, drawn, errors, picking.directory);
      // An error no field of the modal shows leaves the person the latest, and the word that it changed.
      return Object.keys(byField).length > 0 ? { answer: { errors: byField }, keep: false } : STALE_CONTROL;
    }
    // A modal the handler drew again, or drew another in place of, is no longer the claimed one, and stays.
    settled = true;
    const written = await host.webChat.execute(
      responseAction === 'update' && record(next) ? { op: 'update_modal', ...mine, view: next }
        : responseAction === 'push' && record(next) ? { op: 'push_modal', ...here, triggerId, claim: mine.claim, view: next }
        : { op: 'close_modal', ...mine },
    );
    // `not_found` is the handler's own redraw. Anything else left the modal open: the answer is not kept, and says so.
    if (!written.ok && written.error !== 'not_found') return notWritten(written.error);
    return answered(host, viewer, true);
  } finally {
    if (!settled) await host.webChat.execute({ op: 'release_modal', ...here, viewId: modal.id, claim: mine.claim }).catch(() => undefined);
  }
}
