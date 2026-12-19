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
    assert.deepEqual(list.result, { tools: [{ name: 'lookup', description: 'Look up an order', inputSchema: schema, _meta: { 'anthropic/maxResultSizeChars': 128000 } }] });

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

test('a second tool call while one is open gets an error result and never reaches the read', async () => {
  const pending = Promise.withResolvers<string>();
  let calls = 0;
  let permits = 0;
  const bridge = await startMcpBridge([{
    name: 'lookup', description: 'Look up an order', inputSchema: schema,
    call() { calls++; return pending.promise; },
  }], async () => { permits++; });
  try {
    const first = rpc(bridge.url, 'tools/call', { name: 'lookup', arguments: { order: '43' } }, 1);
    while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await (await rpc(bridge.url, 'tools/call', { name: 'lookup', arguments: { order: '44' } }, 2)).json();
    assert.equal(second.result.isError, true);
    assert.equal(calls, 1);
    pending.resolve('shipped');
    assert.deepEqual((await (await first).json()).result, { content: [{ type: 'text', text: 'shipped' }] });
    assert.equal(permits, 1, 'only the answered call asked for a permit');
  } finally {
    await bridge.close();
  }
});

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
        const concurrent = await (await rpc(bridge.url, 'tools/call', { name: 'lookup' }, 2)).json();
        assert.equal(concurrent.result.isError, true);
        await new Promise((resolve) => setTimeout(resolve, 80));
        const listing = performance.now();
        const list = await (await rpc(bridge.url, 'tools/list', {}, 3)).json();
        assert.equal(list.result.tools[0].name, 'lookup');
        assert.equal(list.result.tools[0]._meta['anthropic/maxResultSizeChars'], 128000);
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

test('the bridge holds the complete ordered image result until the process is verified again', async () => {
  const images = [
    { mediaType: 'image/png', bytes: 'iVBORw0KGgo=' },
    { mediaType: 'image/jpeg', bytes: '/9j/' },
  ] as const;
  const events: string[] = [];
  const gate = Promise.withResolvers<void>();
  const checking = Promise.withResolvers<void>();
  const bridge = await startMcpBridge([{
    name: 'lookup', description: '', inputSchema: schema, async call() { throw new Error('Missing call ID.'); },
    async callWithImages(_args, callId) {
      events.push(callId);
      return { output: 'receipt', images: [...images] };
    },
  }], async () => { events.push('permit'); }, undefined, undefined, async () => {
    events.push('verify');
    checking.resolve();
    await gate.promise;
  });
  try {
    const response = rpc(bridge.url, 'tools/call', { name: 'lookup', _meta: { 'claudecode/toolUseId': 'toolu_2' } });
    assert.equal(await Promise.race([checking.promise.then(() => 'held'), response.then(() => 'sent')]), 'held');
    assert.deepEqual(events, ['toolu_2', 'permit', 'verify']);
    assert.equal(await Promise.race([response, new Promise(resolve => setTimeout(resolve, 50))]), undefined);
    gate.resolve();
    assert.deepEqual((await (await response).json()).result, { content: [
      { type: 'text', text: 'receipt' }, { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
      { type: 'image', mimeType: 'image/jpeg', data: '/9j/' },
    ] });
  } finally {
    gate.resolve();
    await bridge.close();
  }
});

test('failed process proof withholds the entire result and visual errors contain only fixed text', async () => {
  const bridge = await startMcpBridge([{
    name: 'read_slack_file', description: '', inputSchema: schema,
    async call() { throw new ToolFailure('private failure'); },
    async callWithImages() { return { output: 'private receipt', images: [{ mediaType: 'image/png', bytes: 'iVBORw0KGgo=' }] }; },
  }], async () => {}, undefined, undefined, async () => { throw new Error('private proof'); });
  try {
    const params = { name: 'read_slack_file', arguments: { view: true } };
    const failed = await rpc(bridge.url, 'tools/call', { ...params, _meta: { 'claudecode/toolUseId': 'toolu_2' } });
    assert.equal(failed.status, 403);
    assert.equal(await failed.text(), '');
    const error = await rpc(bridge.url, 'tools/call', params);
    assert.deepEqual((await error.json()).result, { isError: true, content: [{ type: 'text', text: 'Tool call failed' }] });
  } finally {
    await bridge.close();
  }
});
