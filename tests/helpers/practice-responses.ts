import { randomUUID } from 'node:crypto';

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
