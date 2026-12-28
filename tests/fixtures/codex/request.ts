import { CODEX_VERSION } from '../../../src/sandbox/native/engine-spec.ts';
const base = 'https://chatgpt.com/backend-api/';
const endpoint = base + 'codex/responses';
const session = '11111111-1111-7111-b111-111111111111';
const turn = '22222222-2222-4222-b222-222222222222';
const install = '33333333-3333-4333-a333-333333333333';
const placeholder = 'cpe-codex-' + 'a'.repeat(32);
const model = 'gpt-5.5';
const effort = 'low';
const inputSchema = { type: 'object', properties: { word: { type: 'string' } } };
const binding = { model, effort, placeholder, tools: [{ name: 'echo', description: 'Echo', inputSchema }] };
const headers = {
  'content-type': 'application/json', accept: 'text/event-stream', originator: 'chickpea',
  authorization: 'Bearer ' + placeholder, 'chatgpt-account-id': 'synthetic-account',
  'user-agent': 'chickpea/' + CODEX_VERSION + ' (Debian 13.0.0; x86_64) unknown (chickpea; 1)',
  'x-ignored': 'sensitive', 'x-codex-beta-features': 'untrusted',
};
const meta = {
  installation_id: install, session_id: session, thread_id: session, agent_name: '/root', turn_id: turn,
  window_id: session + ':0', window_number: 0, context_window_id: turn, request_kind: 'turn',
  history_initialization: 'new', root_turn_id: turn, sandbox: 'seccomp', sandbox_mode: 'read-only',
  auto_review_enabled: false, node_repl_auto_review_required: false, node_repl_disabled: false,
  turn_started_at_unix_ms: 123, analytics_enabled: false, model, reasoning_effort: effort,
};
const tool = { type: 'function', name: 'echo', description: 'Echo', strict: false,
  parameters: { properties: inputSchema.properties, type: 'object' } };
const message = { type: 'message', id: 'msg_1', role: 'user', content: [{ type: 'input_text', text: 'Explain https://example.org' }] };
const body = {
  model, stream: true, store: false, input: [
    message, { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'echo', arguments: '{}' },
    { type: 'function_call_output', id: 'fco_1', call_id: 'call_1', output: 'echoed' },
  ],
  tools: [tool], tool_choice: 'auto', parallel_tool_calls: true, reasoning: { effort },
  include: ['reasoning.encrypted_content'], prompt_cache_key: session, text: { verbosity: 'low' },
  client_metadata: {
    originator: 'chickpea', 'x-codex-installation-id': install, 'x-codex-window-id': session + ':0',
    'x-codex-turn-metadata': JSON.stringify(meta), session_id: session, thread_id: session, turn_id: turn, root_turn_id: turn,
  },
};
export const defaultBody = { ...body, reasoning: { effort: 'medium' },
  client_metadata: { ...body.client_metadata, 'x-codex-turn-metadata': JSON.stringify({ ...meta, reasoning_effort: 'medium' }) },
};
export { base, endpoint, placeholder, binding, headers, body, model, effort, meta, session, turn, install, tool, inputSchema, message };
