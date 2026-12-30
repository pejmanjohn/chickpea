// A JSON string can use six UTF-8 bytes per UTF-16 unit, plus two
// quotes. Preserve the old worst-case wire size and leave room for a
// full tool descriptor inside the one MiB dispatch frame.
export const PILOT_PROMPT_UNITS = 64_000;
export const MAX_PROMPT_JSON_BYTES = 6 * PILOT_PROMPT_UNITS + 2;

export function validTurnPrompt(text: string): boolean {
  if (typeof text !== 'string' || text.length > MAX_PROMPT_JSON_BYTES - 2 || !text.trim()) return false;
  return text.length <= PILOT_PROMPT_UNITS || Buffer.byteLength(JSON.stringify(text)) <= MAX_PROMPT_JSON_BYTES;
}

// Stop includes cancellation, closing the channel and bridge, then
// confirmation by the endpoint, connection and assignment respectively.
export const ACP_CANCEL_MS = 1_000;
export const ACP_CLOSE_MS = 4_000;
export const ENDPOINT_CLOSE_MS = ACP_CANCEL_MS + ACP_CLOSE_MS + 250;
export const CONNECTION_CLOSE_MS = ENDPOINT_CLOSE_MS + 250;
export const ASSIGNMENT_STOP_MS = CONNECTION_CLOSE_MS + 500;
