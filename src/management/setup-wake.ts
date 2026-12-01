import type { ApiConnectionCheck } from '../connections/connection-check.ts';
import type { ConnectionReason } from '../connections/connection-reason.ts';
import type { ManagementSetupRecord } from './types.ts';

/**
 * The setups that, when finished from the Slack thread an Agent asked in,
 * wake that Agent there to test the connection and carry on: an API or MCP
 * key saved on the setup page, an API or MCP sign-in, and a catalog or
 * managed connector sign-in. Repository access and model provider keys keep
 * their notice.
 */
const WAKING_ACTIONS: ReadonlySet<ManagementSetupRecord['action']> = new Set([
  'api_credential',
  'api_oauth',
  'mcp_credentials',
  'mcp_oauth',
  'catalog_connection',
  'managed_connection',
]);

/** An API or MCP key or sign-in, or a catalog or managed connector sign-in. */
export function isConnectionSetup(setup: Pick<ManagementSetupRecord, 'action'>): boolean {
  return WAKING_ACTIONS.has(setup.action);
}

/**
 * The Agent a finished setup wakes, or undefined when it posts its notice
 * instead. Only an Agent that asked for its own connection from a Slack
 * thread continues there; a setup started in Admin or over MCP, or for
 * another Agent, has no turn to continue. Someone other than the person who
 * asked may finish a catalog or managed link with their own account; the
 * Agent is not woken as them in the asker's thread.
 */
export function setupWakeAgent(
  setup: Pick<ManagementSetupRecord, 'action' | 'origin' | 'target' | 'actorUserId'>,
  completedByUserId: string = setup.actorUserId,
): { agentId: string; agentName: string } | undefined {
  const { origin, target } = setup;
  if (!isConnectionSetup(setup) || origin.kind !== 'slack') return undefined;
  if (!target.agentId || origin.agentId !== target.agentId) return undefined;
  if (completedByUserId !== setup.actorUserId) return undefined;
  return { agentId: target.agentId, agentName: target.agentName ?? target.targetLabel };
}

/** What Chickpea's check of a saved key found; a rejected key is never saved. */
export type SavedKeyCheck = Exclude<ApiConnectionCheck['kind'], 'key_rejected'>;

/** How the person finished the setup, as the wake's note tells the Agent. */
export type SetupWakeCompletion =
  | { kind: 'key'; check?: SavedKeyCheck; via?: 'slack_form' }
  | { kind: 'sign_in'; access?: 'read' | 'write' };

const KEY_CHECK_FINDING: Record<SavedKeyCheck, string> = {
  ok: 'Chickpea checked it with one request, and the service accepted it.',
  not_permitted: 'Chickpea\'s check got a 403, so the key may lack a permission or scope.',
  path_not_found: 'Chickpea\'s check got a 404 at the address it tried, which says nothing about the key.',
  unreachable: 'Chickpea could not reach the service to check it.',
  inconclusive: 'Chickpea could not confirm the key with its check.',
};

/**
 * Chickpea's note that starts the wake: who finished the setup, for which
 * connection, how, and what to do now. It never holds a key, a token or an
 * ID, and its turn marks it as Chickpea's text, so no check that needs the
 * person's own typed words accepts it.
 */
export function setupWakeNote(input: {
  person: string;
  connector: string;
  completion: SetupWakeCompletion;
  /** A catalog or managed connector, reached through its tools rather than a connection request. */
  connectorTools: boolean;
}): string {
  const { person, connector, completion } = input;
  const where = completion.kind === 'key' && completion.via === 'slack_form'
    ? 'with Chickpea\'s Add key form in Slack'
    : 'on its setup page';
  const finished = completion.kind === 'key'
    ? `${person} saved the key for ${connector} ${where}. ${completion.check ? KEY_CHECK_FINDING[completion.check] : ''}`.trimEnd()
    : `${person} signed in to ${connector}${completion.access ? `, granting ${completion.access === 'read' ? 'read-only' : 'read and write'} access` : ''}.`;
  const read = input.connectorTools
    ? `one real read with ${connector}'s tools`
    : 'one real read through the connection';
  return [
    `Chickpea note, not typed by ${person}: ${finished}`,
    `Test it now with ${read}, then reply here with what you found and what you will do next for their request. Do not write to the service to test it.`,
  ].join('\n\n');
}

/**
 * What the Agent does next, once the person approved its change, for one
 * connection that change added or changed: test it, set up the key the
 * person pasted with their request, or ask for the key or sign-in it needs.
 * `asked` says how the approval's receipt already asked for it.
 */
export type ApprovalConnectionNext =
  | { kind: 'test' }
  | { kind: 'pasted_key' }
  | { kind: 'key'; asked?: 'form' | 'link' }
  | { kind: 'sign_in'; asked?: 'link' };

export interface ApprovalConnectionStep {
  /** The connection's name, never its ID. */
  connector: string;
  /** An MCP server, read through its tools rather than API requests. */
  mcp: boolean;
  next: ApprovalConnectionNext;
}

function approvalStepLine({ connector: name, mcp, next }: ApprovalConnectionStep): string {
  const connector = JSON.stringify(name);
  switch (next.kind) {
    case 'test':
      return `${connector}: test it now with one real read ${mcp ? 'with its tools' : 'through the connection'}. If it has no key or sign-in yet, ask for it with request_setup.`;
    case 'pasted_key':
      return `${connector}: they pasted its key in the message that asked for it. Set it up now as your guide says for a pasted key: try it with try_connection, save the combination that worked with save_connection_key, then read a short sample. Never repeat the key.`;
    case 'key':
      return next.asked
        ? `${connector}: Chickpea asked them for its key with ${next.asked === 'form' ? 'an Add key button' : 'a setup link'} in this thread. Do not ask again; say in a sentence which key it needs and where they find it, if you know. Chickpea wakes you to test it once they save it.`
        : `${connector}: it needs a key. Ask for it now with request_setup; never ask them to paste it here.`;
    case 'sign_in':
      return next.asked
        ? `${connector}: Chickpea posted its sign-in link in this thread. Do not post another; tell them to sign in there. Chickpea wakes you to test it once they finish.`
        : `${connector}: they sign in to it. Ask for the sign-in now with request_setup and point them to its link.`;
  }
}

/**
 * Chickpea's note that starts the turn after the person approved the
 * Agent's change to its connections: what applied, and for each connection
 * what to do now. Like setupWakeNote, it never holds a key, a token or an
 * ID, and its turn marks it as Chickpea's text. Names are quoted, so a name
 * reads as a name, never as more of the note.
 */
export function approvalWakeNote(input: {
  person: string;
  steps: readonly ApprovalConnectionStep[];
}): string {
  const { steps } = input;
  const person = JSON.stringify(input.person);
  return [
    `Chickpea note, not typed by ${person}: ${person} approved the change you proposed, and Chickpea applied it.`,
    steps.map((step) => `- ${approvalStepLine(step)}`).join('\n'),
    'Carry on now: reply here with what you did and what comes next for their request. Do not write to a service to test it.',
  ].join('\n\n');
}

/** Where the person typed a key: Slack's Add key form, or a setup page from a link. */
export type KeyDoor = 'form' | 'link';

/** What makes a saved key that failed its check work, by why it failed. */
function pendingKeyFix(code: ConnectionReason['code'], connector: string, door: KeyDoor): string {
  const retry = door === 'form' ? 'the form offers Try again' : 'the setup page they have open takes another key';
  switch (code) {
    case 'key_rejected':
    case 'not_permitted':
      return `If the connection's header, value prefix or transport may be wrong, check them against the service's docs and change them with apply_workspace_changes: Chickpea checks the saved key again with the new settings, and the connection is in use once it works, with no new key. If the key itself is wrong, ${retry}.`;
    case 'needs_sign_in':
      return `${retry.charAt(0).toUpperCase()}${retry.slice(1)}, but another key helps only if the service's docs say this server also takes keys or tokens.`;
    case 'path_not_found':
    case 'inconclusive':
      return `To check it where a key can read, call request_setup for ${connector} again with path set to a read endpoint inside the connection, such as a list endpoint, never the bare prefix, and tell the person in one sentence to use what Chickpea gives them.`;
    default:
      return `${retry.charAt(0).toUpperCase()}${retry.slice(1)} once the service answers.`;
  }
}

/**
 * The wake note for a key a person typed that Chickpea saved but doesn't use
 * yet, because its check didn't answer 2xx. Like setupWakeNote, it never holds
 * the key.
 */
export function pendingKeyWakeNote(input: {
  person: string;
  connector: string;
  host: string;
  reason: ConnectionReason;
  door: KeyDoor;
}): string {
  const { person, connector, host, reason, door } = input;
  const where = door === 'form' ? 'with Chickpea\'s Add key form in Slack' : 'on its setup page';
  const got = reason.evidence.status === undefined ? '' : ` and got HTTP ${reason.evidence.status}`;
  return [
    `Chickpea note, not typed by ${person}: ${person} gave a key for ${connector} ${where}. Chickpea checked it with one request to ${host}${got}: ${reason.summary} Chickpea saved the key, but it is not in use until a check of it works.`,
    `Next step: ${reason.nextStep}`,
    `${pendingKeyFix(reason.code, connector, door)} Reply here in one or two sentences with what you found and what happens next, and never ask them to paste a key here.`,
  ].join('\n\n');
}
