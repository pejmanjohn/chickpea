// Dotted strings can be hostnames. Only admit paths through Responses fields,
// never arbitrary schema property names, tool names or metadata keys.
const fields = new Set([
  'model', 'instructions', 'input', 'content', 'type', 'id', 'role', 'phase', 'text', 'verbosity', 'format', 'schema',
  'tools', 'function', 'name', 'description', 'parameters', 'properties', 'items', 'required', 'strict',
  'arguments', 'call_id', 'output', 'tool_choice', 'reasoning', 'effort', 'summary', 'encrypted_content',
  'response_format', 'json_schema', 'include', 'client_metadata', 'originator', 'session_id', 'thread_id', 'turn_id', 'root_turn_id',
  'x-codex-installation-id', 'x-codex-window-id', 'x-codex-turn-metadata',
]);

const codes = new Set([
  'invalid_function_parameters', 'model_not_found', 'unsupported', 'unsupported-value', 'unsupported_value',
  'invalid_value', 'invalid_type', 'missing_required_parameter', 'unknown_parameter', 'context_length_exceeded',
  'rate_limit_exceeded', 'usage_limit_reached', 'insufficient_quota', 'invalid_api_key', 'server_error',
]);

function safeParameter(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[a-z0-9_.\[\]-]{1,80}$/.test(value)) return false;
  if (fields.has(value)) return true;
  if (value.includes('.') || value.includes('[')) {
    const path = value.replace(/\[(\d{1,4})\]/g, '.$1').split('.');
    return path.every((part, i) => fields.has(part) ||
      (i > 0 && fields.has(path[i - 1]!) && /^\d{1,4}$/.test(part)));
  }
  return false;
}

export function codexErrorFields({ code, param }: Record<string, unknown>) {
  return {
    ...(typeof code === 'string' && codes.has(code) ? { errorCode: code } : {}),
    ...(safeParameter(param) ? { errorParam: param } : {}),
  };
}
