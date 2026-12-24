export const ENGINE_STOPS = ['end_turn', 'tool_use', 'max_tokens', 'refusal', 'pause', 'none', 'other'] as const;
export const ENGINE_BLOCKS = ['thinking', 'text', 'tool', 'unknown_tool'] as const;

export function engineStop(reason: unknown) {
  if (reason == null) return 'none';
  if (reason === 'pause_turn') return 'pause';
  return ENGINE_STOPS.find(stop => stop === reason) ?? 'other';
}

export function isBlankReply(stop: string | null, hasContent: boolean) {
  return !hasContent && (stop === 'end_turn' || stop === 'max_tokens');
}
