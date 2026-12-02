/**
 * A tool call an MCP server refused with 403 `insufficient_scope`: what the
 * turn reads instead of the server's answer. A sign-in can ask for more
 * scopes, so the note tells the Agent to send a link that signs in again with
 * the scopes the connection has plus the ones the server named (MCP's
 * step-up). A key can't, so the person needs a key that has them. Nothing is
 * turned off: one tool lacking a scope says nothing about the others.
 *
 * The refusal is also recorded for the connection (recordScopeChallenge), so
 * a step-up that adds only scopes the server named skips the person's
 * approval in Slack; any other step-up waits for it (stepUpChallenged).
 */

import { connectionAccountOAuthRef } from '../config/api-oauth.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import { insufficientScopeChallenge, showableScopes } from './connection-reason.ts';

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
  const key = scopeSet(scopes);
  if (offers.scopes.has(key)) return 'repeat';
  if (offers.times.length >= STEP_UP_OFFERS_PER_WINDOW) return 'capped';
  offers.scopes.set(key, now);
  offers.times.push(now);
  return 'offer';
}

/** How long a server's refusal for a scope lets a step-up that adds it skip the person's approval. */
export const SCOPE_CHALLENGE_TTL_MS = 30 * 60_000;
/** Refusals one connection's record keeps, newest first; each names one scope set. */
const MAX_SCOPE_CHALLENGES = 5;
/** How recent a record of the same scopes is for a repeat refusal to leave it as it is. */
const RECORD_REFRESH_MS = 60_000;
/** How far ahead of this clock another isolate's record may be dated and still count. */
const CLOCK_SKEW_MS = 60_000;

interface ScopeChallenge {
  scopes: string[];
  at: number;
}

/**
 * The settings key of a connection's recorded scope refusals, beside its
 * sign-in's own records (mcpOAuthSettingKeys). It holds scope names and
 * times, no secret, so it stays plaintext as the sign-in's leases do.
 */
export function scopeChallengeKey(connectionAccountId: string): string {
  const { agentId, connectionId } = connectionAccountOAuthRef(connectionAccountId);
  return `mcp.${agentId}.${connectionId}.oauth.scope-challenge`;
}

/**
 * Records what a tool call's 403 `insufficient_scope` named for a connection
 * whose sign-in Chickpea can widen: its scopes and when. A refusal naming no
 * scope Chickpea can show records nothing. A record keeps the newest
 * MAX_SCOPE_CHALLENGES scope sets, and a reader ignores one older than
 * SCOPE_CHALLENGE_TTL_MS. Two refusals recorded at once may keep only one;
 * the other's step-up then waits for approval.
 */
export async function recordScopeChallenge(
  settings: Pick<SettingsStore, 'getSetting' | 'applySettingsPatch'>,
  connectionAccountId: string,
  wwwAuthenticate: string | undefined,
  now = Date.now(),
): Promise<void> {
  const scopes = [...new Set(insufficientScopeChallenge(wwwAuthenticate)?.scopes ?? [])];
  if (scopes.length === 0) return;
  const key = scopeChallengeKey(connectionAccountId);
  const named = scopeSet(scopes);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const raw = await settings.getSetting(key);
    const current = unexpiredChallenges(raw, now);
    // A server refusing every call in a loop rewrites the record at most once a minute.
    if (current.some(({ scopes: recorded, at }) => scopeSet(recorded) === named && at <= now && now - at < RECORD_REFRESH_MS)) return;
    const kept = current.filter((challenge) => scopeSet(challenge.scopes) !== named);
    const value = JSON.stringify({ challenges: [{ scopes, at: now }, ...kept].slice(0, MAX_SCOPE_CHALLENGES) });
    if (await settings.applySettingsPatch({ expected: { key, value: raw ?? null }, set: [{ key, value }] })) return;
  }
}

/**
 * Whether one unexpired refusal recorded for this connection named every
 * scope in `adds`, the scopes a step-up asks for beyond those the sign-in
 * already asks for or holds. Nothing to add needs no refusal. Another
 * connection's refusals, an expired one, or scopes split across refusals
 * don't count.
 */
export async function stepUpChallenged(
  settings: Pick<SettingsStore, 'getSetting'>,
  connectionAccountId: string,
  adds: readonly string[],
  now = Date.now(),
): Promise<boolean> {
  if (adds.length === 0) return true;
  const challenges = unexpiredChallenges(await settings.getSetting(scopeChallengeKey(connectionAccountId)), now);
  return challenges.some(({ scopes }) => adds.every((scope) => scopes.includes(scope)));
}

/** A record's refusals still in force; an unreadable record has none. */
function unexpiredChallenges(raw: string | undefined, now: number): ScopeChallenge[] {
  if (!raw) return [];
  let challenges: unknown;
  try {
    challenges = (JSON.parse(raw) as { challenges?: unknown } | null)?.challenges;
  } catch {
    return [];
  }
  if (!Array.isArray(challenges)) return [];
  return challenges.flatMap((challenge: unknown): ScopeChallenge[] => {
    if (typeof challenge !== 'object' || challenge === null) return [];
    const { scopes, at } = challenge as { scopes?: unknown; at?: unknown };
    if (typeof at !== 'number' || !Number.isFinite(at) || now - at >= SCOPE_CHALLENGE_TTL_MS || at - now > CLOCK_SKEW_MS) {
      return [];
    }
    if (!Array.isArray(scopes) || !scopes.every((scope) => typeof scope === 'string') || !showableScopes(scopes)) return [];
    return [{ scopes: [...scopes], at }];
  });
}

function scopeSet(scopes: readonly string[]): string {
  return [...new Set(scopes)].sort().join(' ');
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
      `Tell the person, and which permission it needs if the service's docs say. With the scope's name, request_setup for MCP connection ${call.connectionId} with addScopes asks the person to approve adding it, then makes a link that signs in again with it. ` +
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
