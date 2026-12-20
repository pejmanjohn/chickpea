// Shared with synchronous funding and membership checks. Keep this inventory
// independent of the lazy credential handlers and their keyring imports.
export const CLAUDE_CREDENTIAL_PREFIX = 'engine_subscription.claude-code.';
export const CODEX_CREDENTIAL_PREFIX = 'engine_subscription.codex.';
export const CODEX_REFRESH_PREFIX = 'engine_subscription.codex-refresh.';
export const CODEX_PENDING_PREFIX = 'engine_subscription.codex-pending.';
export const CODEX_STATE_PREFIX = 'engine_subscription_state.codex.';

export function codexKeys(owner: string) {
  return [CODEX_CREDENTIAL_PREFIX + owner, CODEX_REFRESH_PREFIX + owner, CODEX_PENDING_PREFIX + owner] as const;
}
