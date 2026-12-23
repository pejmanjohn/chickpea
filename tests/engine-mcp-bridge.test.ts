import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { PracticeRead } from '../src/agents/native-practice.ts';
import { startMcpBridge } from '../src/sandbox/native/mcp-bridge.ts';
import { ToolFailure } from '../src/sandbox/native/practice-worker.ts';

const schema = { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] };

function rpc(url: string, method: string, params?: unknown, id: number | string | null = 1) {
  return fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}), ...(id === null ? {} : { id }) }),
    signal: AbortSignal.timeout(8000),
  });
}

test('the bridge answers the CLI handshake and runs one read, asking for a permit before the result returns', async () => {
  const events: string[] = [];
  const read: PracticeRead = {
    name: 'lookup', description: 'Look up an order', inputSchema: schema,
    async call(args, callId) {
      events.push(`read ${JSON.stringify(args)} ${callId}`);
      return 'shipped';
    },
  };
  const bridge = await startMcpBridge([read], async () => { events.push('permit'); });
  try {
    const url = new URL(bridge.url);
    assert.equal(url.hostname, '127.0.0.1');
    assert.match(url.pathname, /^\/[0-9a-f-]{36}$/);

    const discover = await (await rpc(bridge.url, 'server/discover', {}, 'probe')).json();
    assert.deepEqual(discover, { jsonrpc: '2.0', id: 'probe', error: { code: -32601, message: 'Method not found' } });
    const init = await (await rpc(bridge.url, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} })).json();
    assert.deepEqual(init.result, { protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'chickpea', version: '1.0' } });
    assert.equal((await rpc(bridge.url, 'notifications/initialized', undefined, null)).status, 202);
    const stream = await fetch(bridge.url, { headers: { accept: 'text/event-stream' } });
    assert.equal(stream.status, 200);
    await stream.body!.cancel();
    assert.equal((await rpc(url.origin + '/mcp', 'tools/list')).status, 404, 'only the random path answers');

    const list = await (await rpc(bridge.url, 'tools/list', {}, 2)).json();
    assert.deepEqual(list.result, { tools: [{ name: 'lookup', description: 'Look up an order', inputSchema: schema, _meta: { 'anthropic/maxResultSizeChars': 2 * 1024 * 1024 - 64 * 1024 } }] });

    const call = await (await rpc(bridge.url, 'tools/call', {
      name: 'lookup', arguments: { order: '43' }, _meta: { 'claudecode/toolUseId': 'toolu_1', progressToken: 2 },
    }, 3)).json();
    assert.deepEqual(call, { jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: 'shipped' }] } });
    assert.deepEqual(events, ['read {"order":"43"} toolu_1', 'permit']);

    const unknown = await (await rpc(bridge.url, 'tools/call', { name: 'write', arguments: {} }, 4)).json();
    assert.equal(unknown.result.isError, true);
    assert.equal(events.length, 2);
  } finally {
    await bridge.close();
  }
  await assert.rejects(fetch(bridge.url));
});

for (const count of [3, 4]) {
  test(count + ' overlapping Claude calls run in order with their own ids, results and permits', async () => {
    const first = Promise.withResolvers<void>();
    const order: string[] = [];
    const bridge = await startMcpBridge([{
      name: 'lookup', description: 'Look up an order', inputSchema: schema,
      async call(args, callId) {
        order.push(String(callId));
        await first.promise;
        if (args.order === '2') throw new ToolFailure('denied 2');
        return 'shipped ' + args.order;
      },
    }], async () => { order.push('permit'); });
    try {
      const replies = [];
      for (let id = 1; id <= count; id++) {
        replies.push(rpc(bridge.url, 'tools/call', {
          name: 'lookup', arguments: { order: String(id) }, _meta: { 'claudecode/toolUseId': 'call_' + id },
        }, id).then(response => response.json()));
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.deepEqual(order, ['call_1']);
      first.resolve();
      assert.deepEqual(await Promise.all(replies), Array.from({ length: count }, (_, i) => ({
        jsonrpc: '2.0', id: i + 1, result: {
          ...(i === 1 ? { isError: true } : {}),
          content: [{ type: 'text', text: i === 1 ? 'denied 2' : 'shipped ' + (i + 1) }],
        },
      })));
      assert.deepEqual(order, Array.from({ length: count }, (_, i) => ['call_' + (i + 1), 'permit']).flat());
    } finally {
      first.resolve();
      await bridge.close();
    }
  });
}

test('a read that fails or a permit that is refused returns an error, not a result', async () => {
  const bridge = await startMcpBridge([{
    name: 'lookup', description: 'Look up an order', inputSchema: schema, async call() { return 'shipped'; },
  }], async () => { throw new Error('stopped'); });
  try {
    const call = await (await rpc(bridge.url, 'tools/call', { name: 'lookup', arguments: { order: '43' } })).json();
    assert.equal(call.result, undefined);
    assert.equal(call.error.code, -32603);
  } finally {
    await bridge.close();
  }
});

test('a failed read waits for the permit before returning its text as an error result', async () => {
  const permit = Promise.withResolvers<void>();
  let asked = false;
  const bridge = await startMcpBridge([{
    name: 'lookup', description: '', inputSchema: schema, async call() { throw new ToolFailure('Policy refused'); },
  }], () => { asked = true; return permit.promise; });
  try {
    const response = rpc(bridge.url, 'tools/call', { name: 'lookup' });
    const early = await Promise.race([response, new Promise((resolve) => setTimeout(resolve, 100))]);
    assert.equal(early, undefined);
    assert.ok(asked);
    permit.resolve();
    assert.deepEqual((await (await response).json()).result, { isError: true, content: [{ type: 'text', text: 'Policy refused' }] });
  } finally {
    permit.resolve();
    await bridge.close();
  }
});

test('a withdrawn tool is refused locally without running it or asking for a permit', async () => {
  const events: string[] = [];
  const bridge = await startMcpBridge([{
    name: 'lookup', description: '', inputSchema: schema, async call() { events.push('read'); return 'shipped'; },
  }], async () => { events.push('permit'); });
  try {
    bridge.retool([]);
    const call = await (await rpc(bridge.url, 'tools/call', { name: 'lookup' })).json();
    assert.equal(call.result.isError, true);
    assert.deepEqual(events, []);
  } finally {
    await bridge.close();
  }
});

for (const relist of [true, false]) {
  test(`a tool change streams the notification, then the result after ${relist ? 'the new list settles' : 'the five second fallback'}`, async () => {
    const bridge = await startMcpBridge([{
      name: 'activate', description: '', inputSchema: schema,
      async call() {
        bridge.retool([{ name: 'lookup', description: '', inputSchema: schema, async call() { return 'shipped'; } }]);
        return 'ready';
      },
    }], async () => {});
    try {
      const start = performance.now();
      const response = await rpc(bridge.url, 'tools/call', { name: 'activate' });
      assert.match(response.headers.get('content-type')!, /^text\/event-stream/);
      const reader = response.body!.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      assert.deepEqual(JSON.parse(first.split('data: ')[1]!), { jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      const result = reader.read().then(({ value }) => ({ text: new TextDecoder().decode(value), at: performance.now() }));
      if (relist) {
        const concurrent = rpc(bridge.url, 'tools/call', { name: 'lookup' }, 2);
        await new Promise((resolve) => setTimeout(resolve, 80));
        const listing = performance.now();
        const list = await (await rpc(bridge.url, 'tools/list', {}, 3)).json();
        assert.equal(list.result.tools[0].name, 'lookup');
        assert.equal(list.result.tools[0]._meta['anthropic/maxResultSizeChars'], 2 * 1024 * 1024 - 64 * 1024);
        assert.deepEqual((await (await concurrent).json()).result, { content: [{ type: 'text', text: 'shipped' }] });
        assert.ok((await result).at - listing >= 48, 'the CLI needs 50 ms after the list is written');
        assert.ok((await result).at - start < 4000, 'the list releases the result before the fallback');
      } else {
        assert.ok((await result).at - start >= 4990);
      }
      assert.deepEqual(JSON.parse((await result).text.split('data: ')[1]!), {
        jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'ready' }] },
      });
      assert.equal((await reader.read()).done, true);
    } finally {
      await bridge.close();
    }
  });
}

test('the bridge returns text then images in order on the ordinary result permit', async () => {
  const images = [
    { mediaType: 'image/png', bytes: 'iVBORw0KGgo=' }, { mediaType: 'image/jpeg', bytes: '/9j/' },
    { mediaType: 'image/gif', bytes: 'R0lGODlh' }, { mediaType: 'image/webp', bytes: 'UklGRjEyMzRXRUJQ' },
  ] as const;
  const calls: unknown[] = [];
  const bridge = await startMcpBridge([{
    name: 'read_slack_file', description: '', inputSchema: schema, async call() { throw new Error('Unexpected fallback.'); },
    async callWithImages(args, id) {
      calls.push(id);
      if (args.view) throw new ToolFailure('host failure');
      return { output: 'receipt', images: [...images] };
    },
  }], async () => { calls.push('permit'); });
  try {
    for (const id of ['toolu_2', undefined]) {
      const result = await rpc(bridge.url, 'tools/call', { name: 'read_slack_file', _meta: { 'claudecode/toolUseId': id } });
      assert.deepEqual((await result.json()).result, { content: [
        { type: 'text', text: 'receipt' }, ...images.map(image => ({ type: 'image', mimeType: image.mediaType, data: image.bytes })),
      ] });
    }
    const error = await rpc(bridge.url, 'tools/call', { name: 'read_slack_file', arguments: { view: true } });
    assert.deepEqual((await error.json()).result, { isError: true, content: [{ type: 'text', text: 'host failure' }] });
    assert.deepEqual(calls, ['toolu_2', 'permit', undefined, 'permit', undefined, 'permit']);
  } finally {
    await bridge.close();
  }
});

test('a long tool keeps the separate MCP subscription alive without releasing a result or a permit', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const running = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<string>();
  let permits = 0;
  const bridge = await startMcpBridge([{
    name: 'slow', description: '', inputSchema: schema,
    call() { running.resolve(); return finish.promise; },
  }], async () => { permits++; });
  try {
    const subscription = await fetch(bridge.url, { headers: { accept: 'text/event-stream' } });
    const reader = subscription.body!.getReader();
    const response = rpc(bridge.url, 'tools/call', { name: 'slow' });
    await running.promise;
    // The pinned CLI reconnects a silent GET after six minutes, then aborts
    // the unrelated pending POST even when the subscription has recovered.
    for (let elapsed = 0; elapsed < 600; elapsed += 60) {
      t.mock.timers.tick(60_000);
      const timeout = setTimeout(() => void reader.cancel(), 1000);
      const chunk = await reader.read();
      clearTimeout(timeout);
      assert.match(new TextDecoder().decode(chunk.value), /^(?::[^\n]*\n\n)+$/, 'expected only SSE comments');
      assert.equal(permits, 0);
    }
    finish.resolve('ready');
    assert.equal((await (await response).json()).result.content[0].text, 'ready');
    assert.equal(permits, 1);
    await reader.cancel();
  } finally {
    finish.resolve('ready');
    await bridge.close();
  }
});
