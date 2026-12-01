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
/** Offers one conversation makes for one connection in a window, whatever scopes a server names. */
export const STEP_UP_OFFERS_PER_WINDOW = 3;

/** A refusal's offer: made now, made for the same scopes moments ago, or held back after too many. */
export type StepUpOffer = 'offer' | 'repeat' | 'capped';

/**
 * The note for a tool call's 403, when its challenge is `insufficient_scope`;
 * undefined for any other 403, which keeps its usual path. `offers` is the
 * conversation's record of scopes already offered (claimStepUpOffer).
 */
export function insufficientScopeRefusal(
  wwwAuthenticate: string | undefined,
  call: Omit<InsufficientScopeCall, 'scopes'>,
  offers: StepUpOffers,
  now = Date.now(),
): string | undefined {
  const challenge = insufficientScopeChallenge(wwwAuthenticate);
  if (!challenge) return undefined;
  const scopes = challenge.scopes;
  const offers_ = call.credential === 'sign_in' && scopes.length > 0;
  return insufficientScopeNote({ ...call, scopes }, offers_ ? claimStepUpOffer(offers, scopes, now) : 'offer');
}

/**
 * What the connection sends that a permission could belong to: a sign-in
 * Chickpea can ask more of; a reviewed sign-in whose scopes are fixed (Meta
 * Ads); a saved key, which only a new key changes; or nothing of the
 * person's.
 */
export type ScopeCredential = 'sign_in' | 'reviewed_sign_in' | 'key' | 'none';

export interface InsufficientScopeCall {
  /** The connection's ID, for request_setup. */
  connectionId: string;
  /** The connection's name, as the person knows it. */
  label: string;
  /** The tool the server refused, by the server's name for it. */
  tool: string;
  credential: ScopeCredential;
  /** The scopes the server named; empty when it named none Chickpea can show. */
  scopes: readonly string[];
}

/**
 * One conversation's offers for one connection: the scope sets offered, which
 * a new sign-in token forgets, and every offer's time, which it doesn't, so
 * renewals can't reopen the cap.
 */
export interface StepUpOffers {
  scopes: Map<string, number>;
  times: number[];
}

export function stepUpOffers(): StepUpOffers {
  return { scopes: new Map(), times: [] };
}

/**
 * Whether this refusal makes the offer. The offers belong to one
 * conversation's connection, so another conversation's never silence this
 * one. The same scopes are offered once per window, and at most
 * STEP_UP_OFFERS_PER_WINDOW offers are made in a window, so a server that
 * names a new scope on every refusal, or renews its tokens on every call,
 * can't drive a link per call.
 */
export function claimStepUpOffer(
  offers: StepUpOffers,
  scopes: readonly string[],
  now = Date.now(),
): StepUpOffer {
  for (const [key, at] of offers.scopes) {
    if (now - at >= STEP_UP_OFFER_WINDOW_MS) offers.scopes.delete(key);
  }
  offers.times = offers.times.filter((at) => now - at < STEP_UP_OFFER_WINDOW_MS);
  const key = [...new Set(scopes)].sort().join(' ');
  if (offers.scopes.has(key)) return 'repeat';
  if (offers.times.length >= STEP_UP_OFFERS_PER_WINDOW) return 'capped';
  offers.scopes.set(key, now);
  offers.times.push(now);
  return 'offer';
}

/** What the turn reads for the refused call, by whether it makes the offer (claimStepUpOffer). */
export function insufficientScopeNote(call: InsufficientScopeCall, offer: StepUpOffer): string {
  const { label, tool, scopes } = call;
  const name = JSON.stringify(label);
  const missing = scopes.length === 0
    ? 'a permission the server did not name'
    : `${scopes.length === 1 ? 'a permission' : 'permissions'}: ${scopes.join(', ')}`;
  if (call.credential === 'key') {
    return `${name} refused ${tool} because its key is missing ${missing}. Signing in can't add a permission to a key. ` +
      `Tell the person which permission the key needs and that a key with it replaces this one; ask for the new key with request_setup for MCP connection ${call.connectionId}. ` +
      `Don't call ${tool} again until they save it.`;
  }
  if (call.credential === 'none' || call.credential === 'reviewed_sign_in') {
    const why = call.credential === 'none'
      ? `Chickpea sends no key or sign-in of the person's to ${name}, so it can't add a permission here`
      : `${name}'s sign-in asks for a reviewed set of permissions, so Chickpea can't add one`;
    return `${name} refused ${tool} because it is missing ${missing}. ${why}. Tell the person which permission ${tool} needs. Don't call ${tool} again in this turn.`;
  }
  if (scopes.length === 0) {
    return `${name} refused ${tool} because its sign-in is missing ${missing}. ` +
      `Tell the person, and which permission it needs if the service's docs say. With the scope's name, request_setup for MCP connection ${call.connectionId} with addScopes makes a link that signs in again and adds it. ` +
      `Don't call ${tool} again until then.`;
  }
  if (offer === 'capped') {
    return `${name} refused ${tool} because its sign-in is missing ${missing}. Chickpea offered several sign-in links for ${name} in the last few minutes, so it makes no more for now: ` +
      `tell the person which permission ${tool} needs, and that you can ask for it again in a few minutes. Don't call ${tool} again until then.`;
  }
  if (offer === 'repeat') {
    return `${name} still needs ${scopes.join(', ')} for ${tool}. A link to sign in again and add it was offered in this conversation moments ago: ` +
      `don't make another unless the person says they declined it or it didn't work, and then make it as before (request_setup for MCP connection ${call.connectionId} with addScopes ${JSON.stringify(scopes)}). ` +
      `Don't call ${tool} again until they finish signing in; Chickpea wakes you when they do.`;
  }
  return `${name} needs one more permission for ${tool}: ${scopes.join(', ')}. Its sign-in didn't grant it, and signing in again can add it. ` +
    `Call apply_workspace_changes (activate agent-authoring first if it isn't loaded) with request_setup for MCP connection ${call.connectionId} and addScopes ${JSON.stringify(scopes)}; ` +
    'it makes a link that asks for these beside the permissions the connection already has. ' +
    `Post the link with one sentence on which permission ${tool} needs and why. Chickpea wakes you when they finish; call ${tool} again then, not before. ` +
    'If the result says the person can\'t sign this connection in, tell them who can.';
}
