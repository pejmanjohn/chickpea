import { introduction, type ThreadHistory } from './thread-history.ts';

export function codexHistory({ omitted, items }: ThreadHistory, reserved: Set<string>) {
  const user = (text: string) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  const result: object[] = [user(introduction(omitted))];
  let index = 0;
  for (const item of items) {
    if (item.role === 'tools') {
      const outputs = [];
      for (const call of item.calls) {
        let call_id: string;
        do { call_id = 'cp_history_' + ++index; } while (reserved.has(call_id));
        reserved.add(call_id);
        const name = /^[\w-]{1,128}$/.test(call.name) ? call.name : 'historical_tool';
        result.push({ type: 'function_call', call_id, name, arguments: JSON.stringify(call.args) });
        const output = (name === call.name ? '' : call.name + '\n') + (call.error ? 'Tool failed:\n' : '') + call.output;
        outputs.push({ type: 'function_call_output', call_id, output });
      }
      result.push(...outputs);
    } else if (item.role === 'assistant') {
      result.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: item.text }] });
    } else result.push(user(item.role === 'summary' ? 'Earlier summary:\n' + item.text : item.text));
  }
  return result;
}
