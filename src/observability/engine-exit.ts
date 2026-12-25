// The daemon encodes phases by position. Keep the original indices fixed.
// Main accepts only these words from the companion, never a vendor message.
export const codexPhases = [
  'codex_invalid_request', 'codex_params', 'codex_internal', 'codex_model', 'codex_auth', 'codex_limit',
  'codex_connection', 'codex_context', 'codex_sandbox', 'codex_warning', 'codex_turn', 'codex_protocol',
] as const;
export const claudePhases = [
  'claude_startup', 'claude_claim', 'claude_initialize', 'claude_attach', 'claude_steer',
  'claude_status', 'claude_result', 'claude_drain', 'claude_proof', 'claude_permit',
  'claude_restore', 'claude_tool', 'claude_cleanup',
  'claude_limit', 'claude_auth', 'claude_context', 'claude_model', 'claude_api',
] as const;
export const exitCauses = [...codexPhases, ...claudePhases, 'engine_container_gone'] as const;
export type ExitCause = typeof exitCauses[number];

export function exitCause(value: unknown) {
  return exitCauses.find(word => word === value);
}
