import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openReadBridge, openReadCatalog, type ApprovedReadCatalog } from '../src/sandbox/antigravity/read-bridge.ts';
import { peer, permission, post, valid } from './helpers/antigravity-peer.ts';

const shipment = {
  name: 'get_shipment', description: 'Look up the shipment for an order.',
  inputSchema: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'], additionalProperties: false },
};
const order = 'P-481';
const replacement = 'R-663';
const access = () => ({ signal: AbortSignal.timeout(10_000), authorize: async () => true });

function orders() {
  const calls: string[] = [];
  const catalog: ApprovedReadCatalog = {
    tools: [shipment],
    prepare(name, args) {
      if (name !== shipment.name || typeof args.order !== 'string' || Object.keys(args).length !== 1 ||
          args.order !== (calls.length ? replacement : order)) return;
      const id = args.order;
      return async () => {
        calls.push(id);
        return id === order ? { output: JSON.stringify({ replacement }), more: true }
          : { output: '{"date":"2031-09-06","code":"Q73"}', expectedReply: '2031-09-06 Q73' };
      };
    },
  };
  return { catalog, calls };
}

test('a dependent read needs a fresh decision after both the previous result and completion', async t => {
  const { catalog, calls } = orders();
  const bridge = await openReadCatalog(catalog, access());
  t.after(() => bridge.close());
  const follow = permission('next', shipment.name, replacement);
  const next = { ...valid, arguments: { order: replacement } };
  assert.equal(bridge.permission(follow, 'next'), undefined);
  assert.equal(bridge.permission(permission(), 'call'), 'single');
  assert.equal(bridge.complete('call'), false);
  assert.equal((await post(bridge, next)).status, 403);
  assert.equal((await post(bridge, valid)).status, 200);
  assert.equal(bridge.released(), false);
  assert.equal(bridge.permission(follow, 'next'), undefined);
  assert.equal(bridge.complete('next'), false);
  assert.equal(bridge.complete('call'), true);
  assert.equal(bridge.permission(permission('call', shipment.name, replacement), 'call'), undefined);
  assert.equal(bridge.permission(follow, 'next'), 'single');
  assert.equal((await post(bridge, valid)).status, 403);
  assert.equal((await post(bridge, next)).status, 200);
  assert.equal(bridge.complete('next'), true);
  assert(await bridge.verifyReply('2031-09-06 Q73'));
  assert.equal(bridge.permission(permission('again', shipment.name, replacement), 'again'), undefined);
  assert.deepEqual(calls, [order, replacement]);
});

test('an HTTP request still awaiting a check for the first grant cannot spend the next one', async t => {
  const { catalog, calls } = orders();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<boolean>();
  let pause = false;
  const bridge = await openReadCatalog(catalog, {
    ...access(),
    async authorize() {
      if (!pause) return true;
      pause = false;
      entered.resolve();
      return release.promise;
    },
  });
  t.after(() => { release.resolve(false); return bridge.close(); });
  assert.equal(bridge.permission(permission(), 'call'), 'single');
  const next = { ...valid, arguments: { order: replacement } };
  pause = true;
  const waiting = post(bridge, next);
  await entered.promise;
  assert.equal((await post(bridge, valid)).status, 200);
  assert(bridge.complete('call'));
  assert.equal(bridge.permission(permission('next', shipment.name, replacement), 'next'), 'single');
  release.resolve(true);
  assert.equal((await waiting).status, 403);
  assert.deepEqual(calls, [order]);
  assert.equal((await post(bridge, next)).status, 200);
  assert.deepEqual(calls, [order, replacement]);
});

test('a second read cannot finish after a disconnect, duplicate ID or incomplete reply', async () => {
  for (const fault of ['disconnect', 'duplicate', 'early', 'hallucinated']) {
    const { catalog, calls } = orders();
    const bridge = await openReadCatalog(catalog, {
      ...access(), authorize: async () => fault !== 'disconnect' || calls.length < 2,
    });
    const local = peer(fault, bridge);
    await assert.rejects(local.run(), { message: 'Antigravity turn unavailable.' });
    assert.deepEqual(calls, fault === 'duplicate' || fault === 'early' ? [order] : [order, replacement]);
    if (fault === 'disconnect') assert.deepEqual(local.replies[1], { status: 403, bytes: 0 });
    assert.equal(local.events.filter(event => event === 'session/prompt').length, 1);
    assert.equal(local.events.at(-1), 'close');
  }
});

test('the host must finish within the call budget and cannot expose ambiguous declarations', async t => {
  const catalog: ApprovedReadCatalog = {
    tools: [shipment],
    prepare: () => async () => ({ output: 'More orders available.', more: true }),
  };
  for (const tools of [[], [shipment, shipment], [{ ...shipment, inputSchema: {
    type: 'object', properties: { toolSummary: { type: 'string' } },
  } }]]) {
    await assert.rejects(openReadCatalog({ ...catalog, tools }, access()), /Unavailable read/);
  }
  const bridge = await openReadCatalog(catalog, access());
  t.after(() => bridge.close());
  for (let n = 1; n <= 12; n++) {
    const id = String(n);
    assert.equal(bridge.permission(permission(id), id), 'single');
    const response = await post(bridge, valid);
    assert.equal(response.status, n === 12 ? 403 : 200);
    assert.equal(bridge.complete(id), n < 12);
  }
  assert.equal(bridge.ready(), false);
  assert.equal(bridge.released(), false);
});

test('a different tool can finish the turn only with its own arguments and host binding', async t => {
  const name = 'mcp__orders__delivery_details';
  const alias = 'cp_1_' + name;
  const details = { ...shipment, name, inputSchema: {
    type: 'object', properties: { parcel: { type: 'object' } }, required: ['parcel'],
  } };
  const { catalog, calls } = orders();
  const parcel = { parcel: { id: replacement, fields: ['code'] } };
  const bridge = await openReadCatalog({
    tools: [shipment, details],
    prepare(tool, args, call) {
      if (tool === shipment.name) return catalog.prepare(tool, args, call);
      assert.equal(tool, name);
      assert.deepEqual(args, parcel);
      return async () => {
        calls.push(tool);
        return { output: 'Q73', expectedReply: 'Q73' };
      };
    },
  }, access());
  t.after(() => bridge.close());
  details.inputSchema.required.length = 0;
  const list = await (await post(bridge, {}, 'tools/list')).json();
  assert.deepEqual(list.result.tools.map((tool: { name: string }) => tool.name), [shipment.name, alias]);
  assert.deepEqual(list.result.tools[1].inputSchema.required, ['parcel']);
  assert.equal(bridge.permission(permission(), 'call'), 'single');
  assert.equal((await post(bridge, valid)).status, 200);
  assert(bridge.complete('call'));
  const second = permission('details', alias);
  Object.assign(second.toolCall.rawInput, { Arguments: { ...parcel, toolSummary: 'Read the code.' } });
  assert.equal(bridge.permission(second, 'details'), 'single');
  assert.equal((await post(bridge, { name, arguments: parcel })).status, 403);
  assert.equal((await post(bridge, { name: alias, arguments: { parcel: { id: replacement, fields: ['date'] } } })).status, 403);
  assert.equal((await post(bridge, { name: alias, arguments: parcel })).status, 200);
  assert(bridge.complete('details'));
  assert(await bridge.verifyReply('Q73'));
  assert.deepEqual(calls, [order, name]);
});

test('the fixed assignment still ends after its first result when the peer wants another read', async () => {
  let reads = 0;
  const bridge = await openReadBridge({
    ...access(), name: shipment.name, description: shipment.description, field: 'order', value: order,
    async execute() {
      reads++;
      return { output: JSON.stringify({ replacement }), expectedReply: replacement };
    },
  });
  const local = peer('', bridge);
  await assert.rejects(local.run(), { message: 'Antigravity turn unavailable.' });
  assert.equal(reads, 1);
  assert.deepEqual(local.events.slice(-3), ['session/prompt', 'selected', 'close']);
});

test('the host can save the last grant for a final read even when the peer refreshes its list', async t => {
  const calls: string[] = [];
  const bridge = await openReadCatalog({
    tools: [shipment],
    prepare(_, args, { callId, remainingAfter }) {
      assert.equal(remainingAfter, 11 - calls.length);
      if (!remainingAfter && args.order !== replacement) return;
      return async () => {
        calls.push(callId);
        return remainingAfter ? { output: 'Next order', more: true } : { output: 'Shipped', expectedReply: 'Shipped' };
      };
    },
  }, access());
  t.after(() => bridge.close());
  for (let n = 1; n < 12; n++) {
    const id = String(n);
    for (const method of ['tools/list', 'ping']) assert.equal((await post(bridge, {}, method)).status, 200);
    assert.equal(bridge.permission(permission(id), id), 'single');
    assert.equal((await post(bridge, valid)).status, 200);
    assert(bridge.complete(id));
  }
  assert.equal(bridge.permission(permission('another'), 'another'), undefined);
  assert.equal(calls.length, 11);
  assert.equal(bridge.permission(permission('last', shipment.name, replacement), 'last'), 'single');
  assert.equal((await post(bridge, { ...valid, arguments: { order: replacement } })).status, 200);
  assert(bridge.complete('last'));
  assert(await bridge.verifyReply('Shipped'));
  assert.equal(calls.length, 12);
});

test('a mounted catalog allows a context-only answer only with explicit host approval', async () => {
  for (const mode of ['required', 'accepted', 'declined', 'error']) {
    const { catalog, calls } = orders();
    const seen: string[] = [];
    if (mode !== 'required') catalog.reviewWithoutRead = text => {
      seen.push(text);
      if (mode === 'error') throw new Error('private review details');
      return mode === 'accepted' && text === 'ok 🌱';
    };
    const local = peer('context', await openReadCatalog(catalog, access()));
    if (mode === 'accepted') assert.equal((await local.run()).text, 'ok 🌱');
    else await assert.rejects(local.run(), { message: 'Antigravity turn unavailable.' });
    assert.deepEqual(seen, mode === 'required' ? [] : ['ok 🌱']);
    assert.deepEqual(calls, []);
    assert.deepEqual(local.events.slice(-2), ['session/prompt', 'close']);
  }
});

test('only the last read reviews the terminal text, without earlier drafts or progress', async () => {
  for (const mode of ['single', 'follow', 'hallucinated', 'failure']) {
    const calls: string[] = [];
    const seen: string[] = [];
    const bridge = await openReadCatalog({
      tools: [shipment],
      reviewWithoutRead(text) { seen.push('context ' + text); return true; },
      prepare(_, args) {
        const id = String(args.order);
        return async () => {
          calls.push(id);
          if (mode === 'failure' && id === replacement) throw new Error('unavailable');
          const next = id === order && mode !== 'single';
          return {
            output: JSON.stringify(next ? { replacement } : { date: '2031-09-06', code: 'Q73' }),
            reviewReply(text) {
              seen.push(id + ' ' + text);
              return !next && text.endsWith(' Q73');
            },
          };
        };
      },
    }, access());
    const local = peer(mode, bridge);
    if (mode === 'failure' || mode === 'hallucinated') {
      await assert.rejects(local.run(), { message: 'Antigravity turn unavailable.' });
    } else assert.equal((await local.run()).text, '2031-09-06 Q73');
    assert.deepEqual(calls, mode === 'single' ? [order] : [order, replacement]);
    const text = mode === 'hallucinated' ? 'different answer' : '2031-09-06 Q73';
    assert.deepEqual(seen, mode === 'failure' ? [] : [calls.at(-1) + ' ' + text]);
  }
});

test('each grant retires the preceding review and requires completion, including the last grant', async t => {
  const seen: string[] = [];
  const bridge = await openReadCatalog({
    tools: [shipment],
    reviewWithoutRead: text => text === 'prior',
    prepare: (_, __, { callId }) => async () => ({
      output: 'ok',
      reviewReply(text) { seen.push(text); return text === callId; },
    }),
  }, access());
  t.after(() => bridge.close());
  let prior = 'prior';
  assert(await bridge.verifyReply(prior));
  for (let i = 1; i <= 12; i++) {
    const id = String(i);
    assert.equal(bridge.permission(permission(id), id), 'single');
    assert(!await bridge.verifyReply(prior));
    assert.equal((await post(bridge, valid)).status, 200);
    assert(!await bridge.verifyReply(id));
    assert(bridge.complete(id));
    assert(await bridge.verifyReply(id));
    assert.equal(bridge.ready(), i < 12);
    prior = id;
  }
  assert.equal(bridge.permission(permission('extra'), 'extra'), undefined);
  assert(!await bridge.verifyReply(' '.repeat(5)));
  assert(!await bridge.verifyReply('x'.repeat(16_385)));
  assert(!await bridge.verifyReply(bridge.server.url));
  assert(!await bridge.verifyReply(bridge.server.headers[0]!.value));
  bridge.revoke();
  assert(!await bridge.verifyReply(prior));
  assert.deepEqual(seen, Array.from({ length: 12 }, (_, i) => String(i + 1)));
});

test('a required follow-up replaces optional review and never falls back to the context answer', async () => {
  const { catalog, calls } = orders();
  catalog.reviewWithoutRead = () => true;
  const local = peer('early', await openReadCatalog(catalog, access()));
  await assert.rejects(local.run(), { message: 'Antigravity turn unavailable.' });
  assert.deepEqual(calls, [order]);
});

test('fixed cp_ names remain literal and the catalog allows exactly 76 requests', async t => {
  const name = 'cp_shipment';
  const fixed = await openReadBridge({
    ...access(), name, description: shipment.description, field: 'order', value: order,
    execute: async () => ({ output: 'Q73', expectedReply: 'Q73' }),
  });
  t.after(() => fixed.close());
  assert.equal(fixed.permission(permission('one', name), 'one'), 'single');
  assert.equal((await post(fixed, { ...valid, name })).status, 200);
  assert(fixed.complete('one'));
  assert(await fixed.verifyReply('Q73'));

  const bridge = await openReadCatalog(orders().catalog, access());
  t.after(() => bridge.close());
  for (let i = 0; i < 76; i++) assert.equal((await post(bridge, {}, 'ping')).status, 200);
  assert.equal((await post(bridge, {}, 'ping')).status, 403);
});

test('an ambiguous read decision cannot return output or restore prior review', async t => {
  for (const decision of [
    { more: true, reviewReply: () => true }, { expectedReply: 'ok', reviewReply: () => true },
    { more: true, expectedReply: 'ok' }, { reviewReply: 'ok' }, {},
  ]) {
    const bridge = await openReadCatalog({
      tools: [shipment],
      reviewWithoutRead: () => true,
      prepare: () => async () => ({ output: 'ok', ...decision } as never),
    }, access());
    t.after(() => bridge.close());
    assert.equal(bridge.permission(permission(), 'call'), 'single');
    assert.equal((await post(bridge, valid)).status, 403);
    assert(!bridge.complete('call'));
    assert(!await bridge.verifyReply('ok'));
  }
});

test('host review cannot approve an answer after cancellation', async () => {
  const stop = new AbortController();
  const bridge = await openReadCatalog({
    tools: [shipment],
    reviewWithoutRead() { stop.abort(); return true; },
    prepare: () => undefined,
  }, { ...access(), signal: stop.signal });
  const local = peer('context', bridge);
  await assert.rejects(local.run(), { message: 'Antigravity turn unavailable.' });
  assert(stop.signal.aborted);
});
