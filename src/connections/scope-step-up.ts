/**
 * A tool call an MCP server refused with 403 `insufficient_scope`: what the
 * turn reads instead of the server's answer. A sign-in can ask for more
 * scopes, so the note tells the Agent to send a link that signs in again with
 * the scopes the connection has plus the ones the server named (MCP's
 * step-up). A key can't, so the person needs a key that has them. Nothing is
 * turned off: one tool lacking a scope says nothing about the others.
 */

import { insufficientScopeChallenge } from './connection-reason.ts';

/** How long one offer to add a scope stands in a conversation, before the next refusal offers it again. */
export const STEP_UP_OFFER_WINDOW_MS = 10 * 60_000;

/**
 * The note for a tool call's 403, when its challenge is `insufficient_scope`;
 * undefined for any other 403, which keeps its usual path. `offers` is the
 * conversation's record of scopes already offered (claimStepUpOffer).
 */
export function insufficientScopeRefusal(
  wwwAuthenticate: string | undefined,
  call: Omit<InsufficientScopeCall, 'scopes'>,
  offers: Map<string, number>,
  now = Date.now(),
): string | undefined {
  const challenge = insufficientScopeChallenge(wwwAuthenticate);
  if (!challenge) return undefined;
  const scopes = challenge.scopes;
  return insufficientScopeNote({ ...call, scopes }, !call.signIn || scopes.length === 0 || claimStepUpOffer(offers, scopes, now));
}

export interface InsufficientScopeCall {
  /** The connection's ID, for request_setup. */
  connectionId: string;
  /** The connection's name, as the person knows it. */
  label: string;
  /** The tool the server refused, by the server's name for it. */
  tool: string;
  /** Whether the connection signs in with OAuth, rather than sending a key. */
  signIn: boolean;
  /** The scopes the server named; empty when it named none Chickpea can show. */
  scopes: readonly string[];
}

/**
 * Whether this refusal makes the offer, rather than one already made for
 * the same scopes in the window. `offers` belongs to one conversation's
 * connection, so another conversation's offer never silences this one.
 */
export function claimStepUpOffer(
  offers: Map<string, number>,
  scopes: readonly string[],
  now = Date.now(),
): boolean {
  for (const [key, at] of offers) {
    if (now - at >= STEP_UP_OFFER_WINDOW_MS) offers.delete(key);
  }
  const key = [...new Set(scopes)].sort().join(' ');
  if (offers.has(key)) return false;
  offers.set(key, now);
  return true;
}

/** What the turn reads for the refused call. `offer` is false when the same scopes were offered moments ago. */
export function insufficientScopeNote(call: InsufficientScopeCall, offer: boolean): string {
  const { label, tool, scopes } = call;
  const name = JSON.stringify(label);
  const missing = scopes.length === 0
    ? 'a permission the server did not name'
    : `${scopes.length === 1 ? 'a permission' : 'permissions'}: ${scopes.join(', ')}`;
  if (!call.signIn) {
    return `${name} refused ${tool} because its key is missing ${missing}. Signing in can't add a permission to a key. ` +
      `Tell the person which permission the key needs and that a key with it replaces this one; ask for the new key with request_setup for MCP connection ${call.connectionId}. ` +
      `Don't call ${tool} again until they save it.`;
  }
  if (scopes.length === 0) {
    return `${name} refused ${tool} because its sign-in is missing ${missing}. ` +
      `Tell the person, and which permission it needs if the service's docs say. With the scope's name, request_setup for MCP connection ${call.connectionId} with addScopes makes a link that signs in again and adds it. ` +
      `Don't call ${tool} again until then.`;
  }
  if (!offer) {
    return `${name} still needs ${scopes.join(', ')} for ${tool}. A link to sign in again and add it was offered moments ago: don't make another. ` +
      `Don't call ${tool} again until the person finishes signing in; Chickpea wakes you when they do.`;
  }
  return `${name} needs one more permission for ${tool}: ${scopes.join(', ')}. Its sign-in didn't grant it, and signing in again can add it. ` +
    `Call apply_workspace_changes (activate agent-authoring first if it isn't loaded) with request_setup for MCP connection ${call.connectionId} and addScopes ${JSON.stringify(scopes)}; ` +
    'it makes a link that asks for these beside the permissions the connection already has. ' +
    `Post the link with one sentence on which permission ${tool} needs and why. Chickpea wakes you when they finish; call ${tool} again then, not before. ` +
    'If the result says the person can\'t sign this connection in, tell them who can.';
}
