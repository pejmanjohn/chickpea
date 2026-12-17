import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { PracticeRead } from '../src/agents/native-practice.ts';
import { startMcpBridge } from '../src/sandbox/native/mcp-bridge.ts';

const schema = { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] };

function rpc(url: string, method: string, params?: unknown, id: number | string | null = 1) {
  return fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}), ...(id === null ? {} : { id }) }),
    signal: AbortSignal.timeout(5000),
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
    assert.deepEqual(init.result, { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'practice', version: '1.0' } });
    assert.equal((await rpc(bridge.url, 'notifications/initialized', undefined, null)).status, 202);
    assert.equal((await fetch(bridge.url, { headers: { accept: 'text/event-stream' } })).status, 405);
    assert.equal((await rpc(url.origin + '/mcp', 'tools/list')).status, 404, 'only the random path answers');

    const list = await (await rpc(bridge.url, 'tools/list', {}, 2)).json();
    assert.deepEqual(list.result, { tools: [{ name: 'lookup', description: 'Look up an order', inputSchema: schema }] });

    const call = await (await rpc(bridge.url, 'tools/call', {
      name: 'lookup', arguments: { order: '43' }, _meta: { 'claudecode/toolUseId': 'toolu_1', progressToken: 2 },
    }, 3)).json();
    assert.deepEqual(call, { jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: 'shipped' }] } });
    assert.deepEqual(events, ['read {"order":"43"} toolu_1', 'permit']);

    const unknown = await (await rpc(bridge.url, 'tools/call', { name: 'write', arguments: {} }, 4)).json();
    assert.equal(unknown.error.code, -32602);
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
