import assert from 'node:assert/strict';
import type { FlueObservation } from '@flue/runtime';

/** Inspect the actual requests, including the step after the model completes the check. */
export function fileCheckRequests() {
  const requests: { tools: string[]; system: string | undefined; users: string[] }[] = [];
  return {
    observe(event: FlueObservation) {
      if (event.type !== 'turn_request' || event.purpose !== 'agent') return;
      const { messages, tools, systemPrompt } = event.request.input;
      requests.push({
        tools: (tools ?? []).map(tool => tool.name),
        system: systemPrompt,
        users: messages.flatMap(message => message.role !== 'user' ? [] : typeof message.content === 'string'
          ? [message.content] : message.content.flatMap(part => part.type === 'text' ? [part.text] : [])),
      });
    },
    assertStable() {
      const check = (text: string) => text.startsWith('<slack_file_delivery_check ');
      const index = requests.findIndex(request => request.users.some(check));
      assert.ok(index > 0, 'the shell turn continued with a file check');
      const before = requests[index - 1]!;
      assert.ok(before.tools.includes('bash'));
      assert.ok(before.tools.includes('read_slack_thread'));
      for (const request of requests.slice(index)) {
        assert.deepEqual(request.users.filter(text => /<signal type="(resources|instructions)"/.test(text)), []);
        assert.ok(check(request.users.at(-1)!), 'the check is the last user content');
        assert.deepEqual(request.tools, before.tools);
        assert.equal(request.system, before.system);
      }
    },
  };
}
