import type { ConnectionAccount, ConnectionAttention, ConnectionAttentionCode } from '../config/types.ts';

const KEY = 'They enter a working key with Set up';
const SIGN_IN = 'They sign in again with Sign in';

/** Each reason's sentence, with no time in it (each surface shows when), and how its owner fixes it in Admin. */
const ATTENTION: Readonly<Record<ConnectionAttentionCode, readonly [(name: string) => string, string]>> = {
  key_rejected: [(name) => `${name} stopped accepting its saved key.`, KEY],
  needs_sign_in: [(name) => `${name} now asks for a sign-in instead of a key.`, 'It must sign in instead: they choose Sign in with OAuth'],
  sign_in_expired: [(name) => `The sign-in to ${name} expired and couldn't be renewed.`, SIGN_IN],
  sign_in_app_changed: [(name) => `The app Chickpea uses to sign in to ${name} changed, so it needs a new sign-in.`, SIGN_IN],
  sign_in_failed: [(name) => `The last sign-in to ${name} didn't finish.`, SIGN_IN],
  switched_to_sign_in: [(name) => `${name} now signs in instead of using a key, and nobody has signed in yet.`, SIGN_IN],
  key_missing: [(name) => `${name} has no saved key.`, KEY],
  oauth_client_rejected: [(name) => `The service refused ${name}'s OAuth app.`, 'They check the app with the service, then enter it again with Reconnect'],
  sign_in_not_renewable: [
    (name) => `${name}'s sign-in ended, and the service gave Chickpea no way to renew it. Sign in again; to stay signed in, the app usually needs offline access.`,
    SIGN_IN,
  ],
};

/** Why Chickpea turned the account off: only while it needs attention, and only a code this build knows. */
export function attentionOf(account: Pick<ConnectionAccount, 'lifecycle' | 'policy'>): ConnectionAttention | undefined {
  const { policy } = account;
  if (account.lifecycle !== 'needs_attention' || policy.kind === 'managed' || !policy.attention) return undefined;
  return Object.hasOwn(ATTENTION, policy.attention.code) ? policy.attention : undefined;
}

export function attentionSummary(code: ConnectionAttentionCode, name: string): string {
  return ATTENTION[code][0](name);
}

/** For the owner of a connection that is off: why, if Chickpea recorded why, and how they turn it back on. */
export function ownConnectionNote(account: Pick<ConnectionAccount, 'lifecycle' | 'policy' | 'label'>): string {
  const attention = attentionOf(account);
  const fix = attention ? ATTENTION[attention.code][1]
    : account.policy.kind !== 'managed' && account.policy.authMode === 'oauth' ? SIGN_IN : KEY;
  return `${attention ? `${attentionSummary(attention.code, account.label)} ` : ''}${fix} on this Agent's Connections tab in Chickpea Admin.`;
}

/** Why a connection isn't working: why Chickpea turned it off, or why a saved key isn't in use, whichever is newer. */
export function connectionReason(
  account: Pick<ConnectionAccount, 'lifecycle' | 'policy' | 'label'>,
): { from: 'attention' | 'pendingKey'; summary: string; since: number } | undefined {
  const attention = attentionOf(account);
  const pendingKey = account.lifecycle !== 'ready' && account.policy.kind !== 'managed' ? account.policy.pendingKey : undefined;
  if (attention && (!pendingKey || attention.at >= pendingKey.checkedAt)) {
    return { from: 'attention', summary: attentionSummary(attention.code, account.label), since: attention.at };
  }
  return pendingKey && { from: 'pendingKey', summary: pendingKey.summary, since: pendingKey.checkedAt };
}
