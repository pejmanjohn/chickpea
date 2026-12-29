import { randomBytes, randomUUID } from 'node:crypto';

export const body = { model: 'gpt-5.4', stream: true, store: false, reasoning: { effort: 'medium', summary: 'auto' } };
export const context = ['Fixture skills', 'Fixture permissions'];

export function message(role: string, ...texts: string[]) {
  return { type: 'message', role, id: 'msg_' + randomUUID(), content: texts.map((text) => ({ type: 'input_text', text })) };
}

export function environment(day: string) {
  return '<environment_context>\n  <current_date>' + day + '</current_date>\n  <timezone>Etc/UTC</timezone>\n</environment_context>';
}

export function openingMessages(turn: { instructions: string; message: string }) {
  return [
    message('developer', turn.instructions), message('developer', ...context),
    message('user', environment(new Date().toISOString().slice(0, 10))), message('user', turn.message),
  ];
}

export const tokens = { input_tokens: 20, output_tokens: 4, total_tokens: 24,
  input_tokens_details: { cached_tokens: 7 }, output_tokens_details: { reasoning_tokens: 2 } };
export const finalAnswer = (...parts: string[]) => ({
  type: 'message', role: 'assistant', phase: 'final_answer', id: 'msg_final',
  content: parts.map((text) => ({ type: 'output_text', text, annotations: [] })),
});
export const event = (usage: unknown = tokens, id = 'resp_test', output: unknown[] = [finalAnswer('Tuesday')]) => 'data: ' + JSON.stringify({
  type: 'response.completed', response: { id, model: body.model, status: 'completed', usage, output },
}) + '\n\n';
export const stream = (text = event()) => new Response(text, { headers: { 'content-type': 'text/event-stream' } });

export function rehearseResponses(n: number, date: string, read: { name: string; order: string }, cutoff = false) {
  const call = { type: 'function_call', status: 'completed', id: 'fc_test', call_id: 'call_' + randomUUID(),
    name: read.name, arguments: JSON.stringify({ order: read.order }) };
  const message = { type: 'message', id: 'msg_final', status: 'completed', role: 'assistant', phase: 'final_answer',
    content: [{ type: 'output_text', text: date, annotations: [], logprobs: [] }] };
  const output = cutoff ? [] : [{ type: 'reasoning', id: 'rs_' + n, content: [],
    summary: [{ type: 'summary_text', text: 'Checking shipping.' }], encrypted_content: 'c3ludGhldGlj' },
    n === 1 ? call : message];
  const generated = cutoff ? 16 : 29;
  // Codex keeps only IDs of OpenAI's own shape as the next request's predecessor.
  const response = { id: 'resp_' + randomBytes(24).toString('hex'), model: 'gpt-5.4-2026-03-05', status: cutoff ? 'incomplete' : 'completed', output,
    incomplete_details: cutoff ? { reason: 'max_output_tokens' } : null,
    usage: { input_tokens: 100 * n, output_tokens: generated, total_tokens: 100 * n + generated,
      input_tokens_details: { cached_tokens: 10 }, output_tokens_details: { reasoning_tokens: 12 } } };
  const frame = (type: string, data: object) => 'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n';
  return stream(frame('response.created', { response: { id: response.id, status: 'in_progress' } }) +
    output.map((item, output_index) => frame('response.output_item.added', { item, output_index }) +
      frame('response.output_item.done', { item, output_index })).join('') + frame('response.' + response.status, { response }));
}
