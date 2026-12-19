// Dotted strings can be hostnames. Only admit paths through Responses fields,
// never arbitrary schema property names, tool names or metadata keys.
const fields = new Set([
  'model', 'instructions', 'input', 'content', 'type', 'id', 'role', 'phase', 'text', 'verbosity', 'format', 'schema',
  'tools', 'function', 'name', 'description', 'parameters', 'properties', 'items', 'required', 'strict',
  'arguments', 'call_id', 'output', 'tool_choice', 'reasoning', 'effort', 'summary', 'encrypted_content',
  'response_format', 'json_schema', 'include', 'client_metadata', 'originator', 'session_id', 'thread_id', 'turn_id', 'root_turn_id',
  'x-codex-installation-id', 'x-codex-window-id', 'x-codex-turn-metadata',
]);

function safeLabel(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[a-z0-9_.\[\]-]{1,80}$/.test(value)) return false;
  if (fields.has(value)) return true;
  if (value.includes('.') || value.includes('[')) {
    const path = value.replace(/\[(\d{1,4})\]/g, '.$1').split('.');
    return path.every((part, i) => fields.has(part) ||
      (i > 0 && fields.has(path[i - 1]!) && /^\d{1,4}$/.test(part)));
  }
  // Reject opaque tokens, hexadecimal IDs and ID prefixes even inside a code.
  return /^[a-z]+\d{0,2}(?:[_-][a-z]+\d{0,2})*$/.test(value) &&
    !/[a-f0-9]{8}|[a-z0-9]{24}/.test(value) &&
    !/(?:^|[-_])(?:acct|account|user|org|organization|proj|project|req|request_id|resp|msg|sess|session|thread|turn|file|id)[-_]/.test(value) &&
    !/(?:^|[-_])(?:sk|key|token|bearer|cpe|chatcmpl|xox[baprs])[-_]/.test(value);
}

export function codexErrorFields({ code, param }: Record<string, unknown>) {
  return {
    ...(safeLabel(code) ? { errorCode: code } : {}),
    ...(safeLabel(param) ? { errorParam: param } : {}),
  };
}
