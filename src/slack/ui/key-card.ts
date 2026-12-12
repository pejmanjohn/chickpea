import { basicFieldsProblem, type BasicFields, type KeyField } from '../../connections/key-sending.ts';
import type { SavedKeyCheck } from '../../management/setup-wake.ts';
import { isWebConversationId, replyPlace } from '../web-conversation-id.ts';
import type { SlackUiState } from './interaction-payload.ts';
import {
  KEY_FORM_CALLBACK_ID,
  uiActionId,
  uiBlockId,
  uiValue,
  type UiSurfaceRecord,
} from './surface.ts';
import { clampDisplay, escapeMrkdwn, mrkdwn, plain } from './text.ts';

export type KeySetupKind = 'api_credential' | 'mcp_credentials';
export type KeyWarning = Exclude<SavedKeyCheck, 'ok'>;

/**
 * A failed check's row may carry `reason`, the sentence Chickpea's check
 * found (what failed, never the key); a row without one shows the line it
 * showed before reasons were kept.
 */
export type KeyRowState =
  | { is: 'waiting' }
  | { is: 'checking'; since: number }
  | { is: 'added' }
  | { is: 'added_warning'; check: KeyWarning }
  /** Not saved, and the form stays open. `kept`: the connection kept the working key it had. */
  | { is: 'rejected'; kept?: true; reason?: string }
  /** Saved for a connection with no working key, but its check did not answer 2xx, so it waits unused. */
  | { is: 'pending'; reason?: string }
  /**
   * No 2xx where a key needs one, at the connection's bare prefix or in place
   * of a working key: not saved, and the Agent asks again with a read path.
   */
  | { is: 'unconfirmed'; kept?: true; reason?: string }
  | { is: 'expired' }
  | { is: 'superseded' };

export interface KeyRow {
  setupOperationId: string;
  connectionId: string;
  kind: KeySetupKind;
  label: string;
  destinations: string[];
  state: KeyRowState;
  /** The connection had a working key when the card was posted, which a new key replaces only once its check passes. */
  replaces?: true;
}

export interface KeyCardSpec {
  kind: 'key_card';
  agentName: string;
  rows: KeyRow[];
}

export type KeyUnsaved = 'rejected' | 'unconfirmed' | 'pending' | 'changed' | 'expired' | 'error';

export type KeyRowEvent =
  | { kind: 'check'; at: number }
  | { kind: 'saved'; check: SavedKeyCheck }
  | { kind: 'unsaved'; because: KeyUnsaved; kept?: boolean; reason?: string }
  | { kind: 'expired'; at: number }
  | { kind: 'superseded'; at: number };

const UNSAVED: Record<KeyUnsaved, KeyRowState> = {
  rejected: { is: 'rejected' },
  unconfirmed: { is: 'unconfirmed' },
  pending: { is: 'pending' },
  changed: { is: 'superseded' },
  expired: { is: 'expired' },
  error: { is: 'waiting' },
};

export const KEY_CHECK_STALE_MS = 2 * 60_000;
/** A reason's sentence is a line or two; this bounds what a card row stores. */
const MAX_REASON_CHARS = 300;
export const MAX_KEY_LENGTH = 3_000;
export const MAX_KEY_ROWS = 10;

export function keyRowFinal(state: KeyRowState): boolean {
  return state.is === 'added' || state.is === 'added_warning' || state.is === 'unconfirmed' ||
    state.is === 'expired' || state.is === 'superseded';
}

function checkingFresh(state: KeyRowState, at: number): boolean {
  return state.is === 'checking' && at - state.since < KEY_CHECK_STALE_MS;
}

export function keyRowTransition(state: KeyRowState, event: KeyRowEvent): KeyRowState | undefined {
  switch (event.kind) {
    case 'check':
      return state.is === 'waiting' || state.is === 'rejected' || state.is === 'pending' ||
          (state.is === 'checking' && !checkingFresh(state, event.at))
        ? { is: 'checking', since: event.at }
        : undefined;
    case 'saved':
      if (state.is !== 'checking') return undefined;
      return event.check === 'ok' ? { is: 'added' } : { is: 'added_warning', check: event.check };
    case 'unsaved': {
      if (state.is !== 'checking') return undefined;
      const next = UNSAVED[event.because];
      if (next.is !== 'rejected' && next.is !== 'unconfirmed' && next.is !== 'pending') return next;
      const reason = event.reason ? { reason: clampDisplay(event.reason, MAX_REASON_CHARS) } : {};
      return next.is !== 'pending' && event.kept ? { ...next, kept: true, ...reason } : { ...next, ...reason };
    }
    case 'expired':
    case 'superseded':
      return keyRowFinal(state) || checkingFresh(state, event.at) ? undefined : { is: event.kind };
  }
}

export function keyCardTransition(
  spec: KeyCardSpec,
  setupOperationId: string,
  event: KeyRowEvent,
): KeyCardSpec | undefined {
  const index = spec.rows.findIndex((row) => row.setupOperationId === setupOperationId);
  const row = spec.rows[index];
  const next = row ? keyRowTransition(row.state, event) : undefined;
  if (!row || !next) return undefined;
  return { ...spec, rows: spec.rows.map((candidate, at) => at === index ? { ...row, state: next } : candidate) };
}

export function keyCardFinal(spec: KeyCardSpec): boolean {
  return spec.rows.every((row) => keyRowFinal(row.state));
}

export function isKeyCard(record: UiSurfaceRecord | undefined): record is UiSurfaceRecord & { spec: KeyCardSpec } {
  return record?.namespace === 'host' && record.spec.kind === 'key_card';
}

export function keyHost(row: Pick<KeyRow, 'destinations'>): string {
  try {
    return new URL(row.destinations[0] ?? '').host || 'the service';
  } catch {
    return 'the service';
  }
}

const WARNING: Record<KeyWarning, string> = {
  not_permitted: 'The service turned down Chickpea\'s check, so the key may be missing a permission',
  path_not_found: 'Chickpea\'s check hit an address the service doesn\'t serve, which says nothing about the key',
  unreachable: 'Chickpea couldn\'t reach the service to check it',
  inconclusive: 'Chickpea couldn\'t confirm the key with its check',
};

type Block = Record<string, unknown>;

export interface RenderedKeyCard {
  text: string;
  blocks: Block[];
}

function name(row: KeyRow): string {
  return escapeMrkdwn(clampDisplay(row.label, 100));
}

function label(row: KeyRow): string {
  return `*${name(row)}*`;
}

function agent(spec: KeyCardSpec): string {
  return escapeMrkdwn(clampDisplay(spec.agentName, 80));
}

function needs(row: KeyRow): string {
  const what = row.kind === 'mcp_credentials' ? 'access token' : 'API key';
  return row.replaces ? `needs a new ${what}` : `needs an ${what}`;
}

/** What a key that wasn't saved left: the working key it would have replaced. */
function keptLine(state: KeyRowState): string {
  return 'kept' in state && state.kept ? ` ${CURRENT_KEY_KEPT}` : '';
}

/** What Chickpea's check found, as the row's line starts. */
function reasonLine(state: KeyRowState): string | undefined {
  return 'reason' in state && state.reason ? escapeMrkdwn(state.reason) : undefined;
}

const CURRENT_KEY_KEPT = 'The current key is still in use.';

/** The card's blocks mark up names and outcomes; its message text, which notifications and search read, does not. */
interface LineStyle {
  label(row: KeyRow): string;
  icon(emoji: string): string;
}

const IN_BLOCKS: LineStyle = { label, icon: (emoji) => `${emoji} ` };
const IN_TEXT: LineStyle = { label: name, icon: () => '' };

function statusLine(spec: KeyCardSpec, row: KeyRow, requester: string, style = IN_BLOCKS): string | undefined {
  const host = escapeMrkdwn(keyHost(row));
  switch (row.state.is) {
    case 'waiting':
      return undefined;
    case 'checking':
      return `Checking the key with ${host}…`;
    case 'added':
      return `${style.icon(':white_check_mark:')}${requester} ${row.replaces ? 'replaced' : 'added'} the ${style.label(row)} key.`;
    case 'added_warning':
      return `${style.icon(':white_check_mark:')}${requester} ${row.replaces ? 'replaced' : 'added'} the ${style.label(row)} key. ${WARNING[row.state.check]}.`;
    case 'rejected': {
      const reason = reasonLine(row.state);
      return `${style.icon(':x:')}${reason ? `${reason} It wasn't saved.` : `${host} rejected that key, so it wasn't saved.`}${keptLine(row.state)}`;
    }
    case 'pending': {
      const reason = reasonLine(row.state);
      return `${style.icon(':warning:')}${reason ? `${reason} Chickpea saved the key, but it isn't in use until it works.`
        : `${host} didn't accept that key. Chickpea saved it, but it isn't in use until it works.`}`;
    }
    case 'unconfirmed': {
      const reason = reasonLine(row.state);
      return `${reason ? `${reason} It wasn't saved.` : `${host} didn't confirm that key, so it wasn't saved.`}${keptLine(row.state)}`;
    }
    case 'expired':
      return `This key request expired. Ask ${agent(spec)} for a new one.`;
    case 'superseded':
      return `The connection changed after this was posted. Ask ${agent(spec)} for a new one.`;
  }
}

/**
 * A checking row keeps Try again: while the check runs a click only says so
 * privately, and a check that never finished leaves the row open again.
 */
function rowButton(record: UiSurfaceRecord, row: KeyRow, index: number): Block | undefined {
  if (keyRowFinal(row.state)) return undefined;
  const text = row.state.is !== 'waiting' ? 'Try again' : row.replaces ? 'Replace key' : 'Add key';
  return {
    type: 'button',
    action_id: uiActionId('host', 'key_add', index),
    text: plain(text, 75),
    ...(row.state.is === 'waiting' ? { style: 'primary' } : {}),
    value: uiValue(record.id, index),
  };
}

function finalLine(spec: KeyCardSpec, row: KeyRow, requester: string, many: boolean, style = IN_BLOCKS): string {
  const line = statusLine(spec, row, requester, style)!;
  return many && (row.state.is === 'unconfirmed' || row.state.is === 'expired' || row.state.is === 'superseded')
    ? `${style.label(row)}: ${line}`
    : line;
}

/** How many of several rows still need a key; a finished row no longer counts. */
function stillNeeded(spec: KeyCardSpec): { open: number; line: string } {
  const open = spec.rows.filter((row) => !keyRowFinal(row.state)).length;
  return { open, line: open === 1 ? '1 connection needs a key' : `${open} connections need a key` };
}

/** The card as one plain message text, kept current with every redraw. */
function cardText(spec: KeyCardSpec, requester: string): string {
  const many = spec.rows.length > 1;
  if (keyCardFinal(spec)) return spec.rows.map((row) => finalLine(spec, row, requester, many, IN_TEXT)).join('\n');
  if (many) return `${stillNeeded(spec).line}.`;
  const row = spec.rows[0]!;
  const line = statusLine(spec, row, requester, IN_TEXT);
  return `${name(row)} ${needs(row)}.${line ? ` ${line}` : ''}`;
}

export function renderKeyCard(record: UiSurfaceRecord, spec: KeyCardSpec): RenderedKeyCard {
  const requester = `<@${record.requesterUserId}>`;
  const many = spec.rows.length > 1;
  const text = cardText(spec, requester);
  if (keyCardFinal(spec)) {
    const lines = spec.rows.map((row) => finalLine(spec, row, requester, many)).join('\n');
    return {
      text,
      blocks: [{ type: 'section', block_id: uiBlockId('host', record.id, 0), text: mrkdwn(lines) }],
    };
  }
  if (!many) {
    const row = spec.rows[0]!;
    const line = statusLine(spec, row, requester);
    const button = rowButton(record, row, 0);
    return {
      text,
      blocks: [
        { type: 'section', block_id: uiBlockId('host', record.id, 0), text: mrkdwn(`:key: ${label(row)} ${needs(row)}`) },
        ...(line ? [{ type: 'context', elements: [mrkdwn(line)] }] : []),
        ...(button ? [{ type: 'actions', block_id: uiBlockId('host', record.id, 1), elements: [button] }] : []),
        { type: 'context', elements: [mrkdwn(`Only ${requester} can add it.`)] },
      ],
    };
  }
  const needed = stillNeeded(spec);
  return {
    text,
    blocks: [
      {
        type: 'section',
        block_id: uiBlockId('host', record.id, 0),
        text: mrkdwn(`:key: *${needed.line}*`),
      },
      ...spec.rows.map((row, index) => {
        const line = statusLine(spec, row, requester);
        const button = rowButton(record, row, index);
        const rowText = keyRowFinal(row.state) ? finalLine(spec, row, requester, true)
          : line ? `${label(row)}\n${line}` : label(row);
        return {
          type: 'section',
          block_id: uiBlockId('host', record.id, index + 1),
          text: mrkdwn(rowText),
          ...(button ? { accessory: button } : {}),
        };
      }),
      { type: 'context', elements: [mrkdwn(`Only ${requester} can add ${needed.open === 1 ? 'it' : 'them'}.`)] },
    ],
  };
}

export interface KeySetupFacts {
  setup?: {
    status: string;
    expiresAt: number;
    credentialBinding?: string;
  };
  target?: KeyTarget;
}

export interface KeyTarget {
  binding: string;
  valuePrefix: string;
  ownerKind: 'team' | 'member';
  destinations: string[];
  /** The connection sends HTTP Basic: the form asks for these fields, a username and a password, in place of one key. */
  basic?: readonly KeyField[];
  /** The connection sends key parts: the form asks for each, in part order, in place of one key. */
  parts?: readonly KeyField[];
  /** With parts, their layout (connections/key-parts.ts keyPartsLayout), which the form's metadata carries. */
  layout?: string;
}

export type KeyRowRefusal = 'unavailable' | 'wrong_user' | 'busy' | 'done' | 'expired' | 'superseded';

export type KeyRowAvailability =
  | { ok: true; row: KeyRow; target: KeyTarget }
  | { ok: false; refusal: KeyRowRefusal; row?: KeyRow };

export function keyRowAvailability(input: {
  card: UiSurfaceRecord | undefined;
  workspaceId: string;
  userId: string;
  setupOperationId: string;
  facts: KeySetupFacts;
  now: number;
}): KeyRowAvailability {
  const { card, facts, now } = input;
  if (!isKeyCard(card) || card.workspaceId !== input.workspaceId) return { ok: false, refusal: 'unavailable' };
  const row = card.spec.rows.find((candidate) => candidate.setupOperationId === input.setupOperationId);
  if (!row) return { ok: false, refusal: 'unavailable' };
  if (input.userId !== card.requesterUserId) return { ok: false, refusal: 'wrong_user', row };
  if (row.state.is === 'expired' || row.state.is === 'superseded') return { ok: false, refusal: row.state.is, row };
  if (row.state.is === 'unconfirmed') return { ok: false, refusal: 'unavailable', row };
  if (keyRowFinal(row.state)) return { ok: false, refusal: 'done', row };
  if (checkingFresh(row.state, now)) return { ok: false, refusal: 'busy', row };
  const { setup, target } = facts;
  if (!setup || setup.status !== 'pending' || setup.expiresAt <= now) return { ok: false, refusal: 'expired', row };
  if (!target || !setup.credentialBinding || target.binding !== setup.credentialBinding) {
    return { ok: false, refusal: 'superseded', row };
  }
  return { ok: true, row, target };
}

export function keyRefusalNotice(card: UiSurfaceRecord & { spec: KeyCardSpec }, refusal: KeyRowRefusal): string {
  const who = `<@${card.requesterUserId}>`;
  const name = agent(card.spec);
  switch (refusal) {
    case 'wrong_user':
      return `Only ${who} can add this key.`;
    case 'expired':
      return `This key request expired. Ask ${name} for a new one.`;
    case 'superseded':
      return `The connection changed after this was posted. Ask ${name} for a new one.`;
    case 'busy':
      return 'Chickpea is already checking a key for this.';
    case 'done':
      return 'This key was already added.';
    case 'unavailable':
      return `This button isn't available right now. Reply in the ${replyPlace(card.channelId)} instead.`;
  }
}

/** A form answer checked after Slack had closed the form: what its field would have said. */
export function keyInvalidNotice(problem: string): string {
  return `That key wasn't saved. ${escapeMrkdwn(problem)}`;
}

export function keyNotSavedNotice(card: UiSurfaceRecord & { spec: KeyCardSpec }): string {
  return `That key wasn't saved. Try again, or ask ${agent(card.spec)} for help.`;
}

/**
 * The setup's notice, which the thread shows if the Agent's wake fails before
 * it replies: what Chickpea's check found, and whether the current key stays.
 */
export function keyUnsavedNotice(row: KeyRow, finding: 'rejected' | 'unconfirmed' | 'pending', kept: boolean, reason: string): string {
  const found = escapeMrkdwn(clampDisplay(reason, MAX_REASON_CHARS));
  if (finding === 'pending') return `${found} Chickpea saved the key for ${name(row)}, but it isn't in use until it works.`;
  return `${found} The key for ${name(row)} wasn't saved.${kept ? ` ${CURRENT_KEY_KEPT}` : ''}`;
}

export interface KeyFormMetadata {
  cardId: string;
  setupOperationId: string;
  binding: string;
  /** The key parts' layout the form showed. */
  layout?: string;
}

const METADATA = /^([a-f0-9]{32})\|(setup_[A-Za-z0-9_-]{1,128})\|(v\d{1,3}:[A-Za-z0-9_-]{1,128})(?:\|([A-Za-z0-9_-]{22}))?$/;

export function encodeKeyFormMetadata(metadata: KeyFormMetadata): string {
  return `${metadata.cardId}|${metadata.setupOperationId}|${metadata.binding}${metadata.layout ? `|${metadata.layout}` : ''}`;
}

export function parseKeyFormMetadata(value: string): KeyFormMetadata | undefined {
  const match = METADATA.exec(value);
  return match
    ? { cardId: match[1]!, setupOperationId: match[2]!, binding: match[3]!, ...(match[4] ? { layout: match[4] } : {}) }
    : undefined;
}

export function keyFieldBlockId(cardId: string): string {
  return uiBlockId('host', cardId, 0);
}

/** Basic's password, the form's second field; its first, the username, takes the key field's place. */
export function keyPasswordBlockId(cardId: string): string {
  return uiBlockId('host', cardId, 1);
}

export const KEY_FIELD_ACTION_ID = 'chickpea.host.v1.key_field';
/** Basic's username, in the key field's block: its own action ID says the form was opened for Basic. */
export const KEY_USERNAME_ACTION_ID = 'chickpea.host.v1.key_username';
export const KEY_PASSWORD_ACTION_ID = 'chickpea.host.v1.key_password';
/** Key part `index + 1`'s value: its own action ID, one per part, says the form was opened for key parts. */
export function keyPartActionId(index: number): string {
  return `chickpea.host.v1.key_part.${index + 1}`;
}

/** Key part `index + 1`'s field; the first takes the key field's place. */
export function keyPartBlockId(cardId: string, index: number): string {
  return uiBlockId('host', cardId, index);
}

export function keyModalView(input: {
  card: UiSurfaceRecord & { spec: KeyCardSpec };
  row: KeyRow;
  target: KeyTarget;
}): Record<string, unknown> {
  const { card, row, target } = input;
  const name = agent(card.spec);
  const mcp = row.kind === 'mcp_credentials';
  const sentTo = target.destinations.map((destination) => `\`${escapeMrkdwn(clampDisplay(destination, 200))}\``);
  const kept = isWebConversationId(card.channelId) ? 'It isn\'t kept in this chat' : 'It won\'t be posted in Slack';
  const unseen = `Only you can see this while you type. ${kept}, and ${clampDisplay(card.spec.agentName, 80)} uses it without ever seeing it.`;
  const inputs = target.basic ? basicInputs(card.id, target.basic, unseen)
    : target.parts ? keyPartInputs(card.id, target.parts, unseen) : [{
    type: 'input',
    block_id: keyFieldBlockId(card.id),
    label: plain(mcp ? 'Access token' : 'API key', 2_000),
    hint: plain(unseen, 2_000),
    element: {
      type: 'plain_text_input',
      action_id: KEY_FIELD_ACTION_ID,
      placeholder: plain('Paste the key', 150),
      max_length: MAX_KEY_LENGTH,
    },
  }];
  return {
    type: 'modal',
    callback_id: KEY_FORM_CALLBACK_ID,
    private_metadata: encodeKeyFormMetadata({
      cardId: card.id,
      setupOperationId: row.setupOperationId,
      binding: target.binding,
      ...(target.layout ? { layout: target.layout } : {}),
    }),
    title: plain(`${row.replaces ? 'Replace' : 'Add'} ${target.basic || target.parts ? 'credentials' : mcp ? 'access token' : 'API key'}`, 24),
    submit: plain(target.basic || target.parts ? 'Save' : 'Save key', 24),
    close: plain('Cancel', 24),
    blocks: [
      { type: 'section', text: mrkdwn(`${label(row)} for ${name}`) },
      { type: 'context', elements: [mrkdwn(`Sent only to ${sentTo.join(', ')}`)] },
      ...(row.replaces
        ? [{ type: 'context', elements: [mrkdwn('Chickpea checks the new key before it replaces the current one. If the check fails, nothing changes.')] }]
        : []),
      ...inputs,
      {
        type: 'context',
        elements: [mrkdwn(target.ownerKind === 'team'
          ? `${name} uses this key for everyone who asks it.`
          : `${name} uses this key only when you ask it.`)],
      },
    ],
  };
}

/**
 * Basic's two inputs, labelled as keyFieldsOf names them. Chickpea composes
 * them into the one value the connection sends, so the username takes the
 * key field's place.
 */
function basicInputs(cardId: string, fields: readonly KeyField[], unseen: string): Block[] {
  return fields.map(({ id, label: name, optional }) => id === 'password'
    ? {
        type: 'input',
        block_id: keyPasswordBlockId(cardId),
        label: plain(name, 2_000),
        ...(optional ? { optional: true } : {}),
        hint: plain(unseen, 2_000),
        element: {
          type: 'plain_text_input',
          action_id: KEY_PASSWORD_ACTION_ID,
          placeholder: plain('Paste the password or token', 150),
          max_length: MAX_KEY_LENGTH,
        },
      }
    : {
        type: 'input',
        block_id: keyFieldBlockId(cardId),
        label: plain(name, 2_000),
        hint: plain('If the service takes only a key, paste it here and leave the password empty.', 2_000),
        element: {
          type: 'plain_text_input',
          action_id: KEY_USERNAME_ACTION_ID,
          placeholder: plain('Enter the username', 150),
          max_length: MAX_KEY_LENGTH,
        },
      });
}

/** One input per key part, labelled as the connection names it. */
function keyPartInputs(cardId: string, fields: readonly KeyField[], unseen: string): Block[] {
  return fields.map(({ label: name }, index) => ({
    type: 'input',
    block_id: keyPartBlockId(cardId, index),
    label: plain(name, 2_000),
    ...(index === fields.length - 1 ? { hint: plain(unseen, 2_000) } : {}),
    element: {
      type: 'plain_text_input',
      action_id: keyPartActionId(index),
      placeholder: plain(`Paste the ${clampDisplay(name, 120)}`, 150),
      max_length: MAX_KEY_LENGTH,
    },
  }));
}

/** Each key part's value, in part order, and the layout of the parts the form showed. */
export interface FormKeyParts {
  values: readonly string[];
  layout: string;
}

/** What the form gave: one key, Basic's username and password, which the save composes, or each key part's value. */
export type FormKey = string | BasicFields | FormKeyParts;

export type KeySubmissionReading =
  | { ok: true; key: FormKey; row: KeyRow; target: KeyTarget }
  | {
      ok: false;
      refusal: KeyRowRefusal | 'invalid';
      /** What the form's field says, as plain text. */
      problem: string;
      responseAction: Record<string, unknown>;
      row?: KeyRow;
    };

export function readKeySubmission(input: {
  submission: { workspaceId: string; userId: string; privateMetadata: string; state: SlackUiState };
  card: UiSurfaceRecord | undefined;
  facts: KeySetupFacts;
  now: number;
  /** The form was submitted in a web conversation, for a reading with no card to say so. */
  web?: boolean;
}): KeySubmissionReading {
  const metadata = parseKeyFormMetadata(input.submission.privateMetadata);
  const web = input.web ?? isWebConversationId(input.card?.channelId);
  const tooLong = web ? 'too long to add here' : 'too long for Slack';
  const fail = (
    refusal: KeyRowRefusal | 'invalid',
    message: string,
    row?: KeyRow,
    field: (cardId: string) => string = keyFieldBlockId,
  ): KeySubmissionReading => ({
    ok: false,
    refusal,
    problem: message,
    responseAction: metadata
      ? { response_action: 'errors', errors: { [field(metadata.cardId)]: message } }
      : { response_action: 'clear' },
    ...(row ? { row } : {}),
  });
  const card = input.card;
  if (!metadata || !isKeyCard(card) || card.id !== metadata.cardId) {
    return fail('unavailable', `This is no longer available. Reply in the ${web ? 'chat' : 'thread'} instead.`);
  }
  const available = keyRowAvailability({
    card,
    workspaceId: input.submission.workspaceId,
    userId: input.submission.userId,
    setupOperationId: metadata.setupOperationId,
    facts: input.facts,
    now: input.now,
  });
  const name = clampDisplay(card.spec.agentName, 80);
  const changed = `Where this key goes changed after this form opened. Close it and ask ${name} for a new one.`;
  if (!available.ok) {
    const inForm: Partial<Record<KeyRowRefusal, string>> = {
      superseded: changed,
      busy: 'Chickpea is already checking a key for this. Close this window.',
      done: 'This key was already added. Close this window.',
    };
    return fail(available.refusal, inForm[available.refusal] ?? keyRefusalNotice(card, available.refusal), available.row);
  }
  const { row, target } = available;
  if (metadata.binding !== target.binding) return fail('superseded', changed, row);
  // A change between one key and Basic, or of where a part goes, keeps the binding, so a form opened before it
  // holds another shape's fields.
  const firstField = input.submission.state[keyFieldBlockId(metadata.cardId)] ?? {};
  const openedForBasic = KEY_USERNAME_ACTION_ID in firstField;
  const openedForParts = keyPartActionId(0) in firstField;
  if (openedForBasic !== (target.basic !== undefined) || openedForParts !== (target.parts !== undefined)) {
    return fail('invalid', 'This connection changed after this form opened. Close this window and open the form again.', row);
  }
  if (target.parts) {
    // The form fills part N with its field N, so one drawn for other parts would send a value elsewhere.
    if (!metadata.layout || metadata.layout !== target.layout) {
      return fail('invalid', 'This connection changed after this form opened. Close this window and open the form again.', row);
    }
    const values: string[] = [];
    for (const [index, { label: part }] of target.parts.entries()) {
      const field = (cardId: string) => keyPartBlockId(cardId, index);
      const typed = input.submission.state[field(metadata.cardId)]?.[keyPartActionId(index)]?.value;
      const value = typeof typed === 'string' ? typed.trim() : '';
      if (!value) return fail('invalid', `Paste the ${clampDisplay(part, 120)}.`, row, field);
      if (/[\u0000-\u001f\u007f]/.test(value)) return fail('invalid', 'Paste the value on one line.', row, field);
      if (value.length > MAX_KEY_LENGTH) return fail('invalid', `This is ${tooLong}. Ask ${name} for a setup link instead.`, row, field);
      values.push(value);
    }
    return { ok: true, key: { values, layout: metadata.layout }, row, target };
  }
  if (target.basic) {
    const typed = (blockId: string, actionId: string) => {
      const value = input.submission.state[blockId]?.[actionId]?.value;
      return typeof value === 'string' ? value.trim() : '';
    };
    const basic = {
      username: typed(keyFieldBlockId(metadata.cardId), KEY_USERNAME_ACTION_ID),
      password: typed(keyPasswordBlockId(metadata.cardId), KEY_PASSWORD_ACTION_ID),
    };
    const problem = basicFieldsProblem(basic);
    if (problem) return fail('invalid', problem.message, row, problem.field === 'password' ? keyPasswordBlockId : keyFieldBlockId);
    const long = basic.username.length > MAX_KEY_LENGTH ? keyFieldBlockId
      : basic.password.length > MAX_KEY_LENGTH ? keyPasswordBlockId : undefined;
    if (long) return fail('invalid', `This is ${tooLong}. Ask ${name} for a setup link instead.`, row, long);
    return { ok: true, key: basic, row, target };
  }
  const value = input.submission.state[keyFieldBlockId(metadata.cardId)]?.[KEY_FIELD_ACTION_ID]?.value;
  const key = withoutRepeatedScheme(typeof value === 'string' ? value.trim() : '', target.valuePrefix);
  if (!key) return fail('invalid', 'Paste the key.', row);
  if (/\s/.test(key)) return fail('invalid', 'Paste only the key. It can\'t contain spaces or line breaks.', row);
  if (key.length > MAX_KEY_LENGTH) {
    return fail('invalid', `This key is ${tooLong}. Ask ${name} for a setup link instead.`, row);
  }
  return { ok: true, key, row, target };
}

function withoutRepeatedScheme(key: string, prefix: string): string {
  const scheme = prefix.trim();
  if (!scheme || key.length <= scheme.length) return key;
  const head = key.slice(0, scheme.length);
  return head.toLowerCase() === scheme.toLowerCase() && /\s/.test(key[scheme.length]!)
    ? key.slice(scheme.length).trimStart()
    : key;
}
