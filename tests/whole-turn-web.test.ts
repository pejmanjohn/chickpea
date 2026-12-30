import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_READS, type ApprovedReadCatalog } from '../src/sandbox/antigravity/read-catalog.ts';
import { createReadSession, sessionCatalog } from '../src/sandbox/antigravity/read-session.ts';
import { MAX_WEB_URL_CHARS, WEB_CONTENT_INSTRUCTION, WEB_PAGE_MAX_TEXT_CHARS, type WebPage } from '../src/web/page.ts';
import { WEB_SEARCH_MAX_QUERY_CHARS } from '../src/web/search.ts';
import { READ_WEB_PAGE_DESCRIPTION, WEB_SEARCH_DESCRIPTION, webRequest } from '../src/web/tools.ts';
import { createWebTurn, WEB_READS_PER_TURN, WEB_SEARCHES_PER_TURN, type WebTurnState } from '../src/web/turn.ts';
import { wholeTurnWebReaders, type WebReadPolicy } from '../src/web/whole-turn-readers.ts';

const search = 'web_search', page = 'read_web_page';
const typed = 'https://fair.example/program?day=1';
const linked = 'https://fair.example/stage?day=1';
const hit = 'https://venue.example/gates?day=1';
const query = 'Harbor Fair hours';
const answer = 'The gates open at ten. ' + hit;
const first = { callId: 'lookup', remainingAfter: MAX_READS - 1 };
const signal = new AbortController().signal;
const allow = async () => true;

function result(url: URL, text = 'Gates open at ten.'): WebPage {
  return {
    outcome: 'read', status: 200, url: url.href, untrusted: true, instruction: WEB_CONTENT_INSTRUCTION,
    links: url.href === typed ? [linked] : [], text, truncated: false,
  };
}

function fixture() {
  const events: string[] = [], saved: WebTurnState[] = [];
  const turnKey = 'fair';
  const turn = createWebTurn(turnKey, { turnKey, reads: 0, searches: 0, sourced: [] }, state => saved.push(state));
  const policy: WebReadPolicy = {
    authorized: allow,
    input: {
      turn, request: webRequest('Read <' + typed + '|schedule>'), agentSpaces: [],
      async readPage(url, active) {
        active.throwIfAborted();
        events.push(url.href);
        return result(url);
      },
      async searchProvider(key, id) {
        events.push('provider ' + key + ' ' + id);
        return {
          async reserve() { events.push('reserve'); return undefined; },
          async search(value) {
            events.push(value);
            return [{ title: 'Harbor Fair', url: hit, text: 'See the opening hours.' }];
          },
        };
      },
    },
    async execute({ name, read }) { return read(() => events.push('start ' + name)); },
    async screen({ name, raw }) {
      events.push('screen ' + name);
      return { output: JSON.parse(raw).outcome, reviewReply: allow };
    },
  };
  return { policy, saved, events };
}

function reader(catalog: ApprovedReadCatalog) {
  let sequence = 0;
  return async (name: string, args: Record<string, string>) => {
    const run = catalog.prepare(name, args, { callId: String(++sequence), remainingAfter: MAX_READS - sequence });
    assert(run);
    return (await run(signal)).output;
  };
}

test('web declarations use ordinary inputs and only configured search mounts', () => {
  const { policy, events, saved } = fixture();
  const { searchProvider: _, ...input } = policy.input;
  const onlyPages = wholeTurnWebReaders({ ...policy, input });
  assert.deepEqual(onlyPages.tools.map(tool => tool.name), [page]);
  assert.equal(onlyPages.prepare(search, { query }, first), undefined);
  const catalog = wholeTurnWebReaders(policy);
  assert.deepEqual(catalog.tools.map(tool => [tool.name, tool.description]),
    [[page, READ_WEB_PAGE_DESCRIPTION], [search, WEB_SEARCH_DESCRIPTION]]);
  for (const { inputSchema } of catalog.tools) {
    assert.equal(inputSchema.additionalProperties, false);
    assert.equal(inputSchema.$schema, undefined);
  }
  assert(catalog.prepare(search, { query }, first));
  assert.equal(catalog.prepare(search, { query, url: hit }, first), undefined);
  assert.equal(catalog.prepare(search, { query: 'a'.repeat(WEB_SEARCH_MAX_QUERY_CHARS + 1) }, first), undefined);
  assert.equal(catalog.prepare(page, { url: 'a'.repeat(MAX_WEB_URL_CHARS + 1) }, first), undefined);
  assert.equal(catalog.prepare(page, { url: typed, typed: true }, first), undefined);
  assert.deepEqual([events, saved], [[], []]);
});

test('declining a proposed query or page leaves all budgets and transports untouched', async () => {
  for (const [name, args] of [[search, { query: query + ' and the team meeting place' }], [page, { url: typed }]] as const) {
    const { policy, events, saved } = fixture();
    let deferred: (() => Promise<string>) | undefined;
    const catalog = wholeTurnWebReaders({
      ...policy,
      async execute(call) {
        assert.deepEqual([call.name, call.args, call.callId, call.remainingAfter], [name, args, first.callId, first.remainingAfter]);
        deferred = call.read;
        return undefined;
      },
    });
    await assert.rejects(catalog.prepare(name, args, first)!(signal));
    assert(deferred);
    await assert.rejects(deferred());
    assert.deepEqual([events, saved], [[], []]);
  }
});

test('the host approves one immutable request and can screen only its original result', async () => {
  for (const replace of [false, true]) {
    const { policy, events } = fixture();
    const catalog = wholeTurnWebReaders({
      ...policy,
      async execute(call) {
        assert.deepEqual(call.args, { query });
        const pending = policy.execute(call);
        await assert.rejects(call.read());
        const raw = await pending;
        return replace ? '{"outcome":"results"}' : raw;
      },
    });
    const args = { query };
    const run = catalog.prepare(search, args, first)!;
    args.query = 'changed';
    if (replace) await assert.rejects(run(signal));
    else assert.equal((await run(signal)).output, 'results');
    await assert.rejects(run(signal));
    assert.deepEqual(events, ['start ' + search, 'provider fair lookup', 'reserve', query, ...(replace ? [] : ['screen ' + search])]);
  }
});

test('only the typed URL and links returned this turn can supply a query string', async () => {
  for (const source of [undefined, 'click'] as const) {
    const { policy, saved } = fixture();
    const request = webRequest('Read <' + typed + '|' + hit + '>', source);
    const run = reader(wholeTurnWebReaders({ ...policy, input: { ...policy.input, request } }));
    for (const url of [hit, linked, typed + '2']) assert.equal(await run(page, { url }), 'refused');
    assert.equal(saved.length, 0);
    assert.equal(await run(page, { url: typed }), source ? 'refused' : 'read');
    assert.equal(await run(page, { url: linked }), source ? 'refused' : 'read');
    assert.equal(saved.at(-1)?.reads ?? 0, source ? 0 : 2);
  }
});

test('the ordinary turn keeps independent page and search budgets across catalog changes', async () => {
  const { policy, saved, events } = fixture();
  const run = reader(wholeTurnWebReaders(policy));
  for (let i = 0; i < WEB_SEARCHES_PER_TURN; i++) assert.equal(await run(search, { query }), 'results');
  for (let i = 0; i < WEB_READS_PER_TURN; i++) assert.equal(await run(page, { url: hit }), 'read');
  const turn = createWebTurn(policy.input.turn.turnKey, saved.at(-1)!);
  const resumed = reader(wholeTurnWebReaders({ ...policy, input: { ...policy.input, turn } }));
  assert.equal(await resumed(search, { query }), 'refused');
  assert.equal(await resumed(page, { url: hit }), 'refused');
  assert.equal(events.filter(value => value === 'reserve').length, WEB_SEARCHES_PER_TURN);
  assert.equal(events.filter(value => value === hit).length, WEB_READS_PER_TURN);
});

test('cancellation reaches both injected transports and a late response never reaches screening', async () => {
  for (const name of [page, search]) {
    const { policy, events } = fixture();
    const stop = new AbortController();
    let cancelled = false;
    function cancel(active: AbortSignal) {
      stop.abort();
      cancelled = active.aborted;
    }
    const catalog = wholeTurnWebReaders({ ...policy, input: {
      ...policy.input,
      async readPage(url, active) { cancel(active); return result(url); },
      async searchProvider() {
        return { async reserve() { return undefined; }, async search(_, active) { cancel(active); return []; } };
      },
    } });
    const run = catalog.prepare(name, name === search ? { query } : { url: typed }, first)!;
    await assert.rejects(run(stop.signal));
    assert(cancelled);
    assert.deepEqual(events, ['start ' + name]);
  }
});

test('lost authority prevents the query after reservation and blocks release after screening', async () => {
  for (const loss of ['reserve', 'screen']) {
    const { policy, events } = fixture();
    let live = true;
    const catalog = wholeTurnWebReaders({
      ...policy, authorized: async () => live,
      input: { ...policy.input, async searchProvider() {
        return {
          async reserve() { if (loss === 'reserve') live = false; return undefined; },
          async search() { events.push('queried'); return []; },
        };
      } },
      async screen(call) { live = false; return policy.screen(call); },
    });
    await assert.rejects(catalog.prepare(search, { query }, first)!(signal));
    assert.deepEqual(events, ['start ' + search, ...(loss === 'reserve' ? [] : ['queried', 'screen ' + search])]);
  }
});

test('a sourced page can exceed the bridge limit before screening and end reads with an exact or reviewed reply', async t => {
  for (const exact of [true, false]) for (const outcome of ['accept', 'edit', 'revoke']) {
    const { policy } = fixture();
    let live = true;
    const full = 'a'.repeat(WEB_PAGE_MAX_TEXT_CHARS);
    const catalog = wholeTurnWebReaders({
      ...policy, authorized: async () => live,
      input: { ...policy.input, async readPage(url) { return result(url, full); } },
      async screen({ name, raw }) {
        const value = JSON.parse(raw);
        assert(value.untrusted);
        if (name === search) return { output: value.results[0].url, more: true };
        assert.equal(value.text, full);
        assert.equal(value.url, hit);
        const output = 'Screened hours';
        return exact ? { output, expectedReply: answer } : { output, replyOnly: true, reviewReply: text => text === answer };
      },
    });
    const owner = createReadSession(catalog, { signal, authorize: allow });
    t.after(owner.close);
    const client = sessionCatalog(owner.descriptor, owner.exchange);
    const lookup = await client.prepare(search, { query }, first)!(signal);
    assert(lookup.more && lookup.output === hit);
    const detail = await client.prepare(page, { url: lookup.output }, { callId: 'page', remainingAfter: MAX_READS - 2 })!(signal);
    assert.equal(detail.output, 'Screened hours');
    assert(detail.replyOnly && detail.reviewReply);
    assert.equal(client.prepare(page, { url: typed }, { callId: 'later', remainingAfter: MAX_READS - 3 }), undefined);
    // Session access remains active so the web family's live check must veto.
    if (outcome === 'revoke') live = false;
    if (outcome === 'accept') assert(await detail.reviewReply(answer, signal));
    else await assert.rejects(async () => detail.reviewReply!(outcome === 'edit' ? answer + '!' : answer, signal));
    assert.equal(owner.approved(answer), outcome === 'accept');
  }
});

test('neither an oversized screened result nor a continuation past the last read is released', async () => {
  for (const oversized of [false, true]) {
    const { policy } = fixture();
    const catalog = wholeTurnWebReaders({
      ...policy,
      async screen() {
        return oversized ? { output: 'a'.repeat(16_385), expectedReply: answer } : { output: 'link', more: true };
      },
    });
    await assert.rejects(catalog.prepare(page, { url: typed }, { ...first, remainingAfter: 0 })!(signal));
  }
});

test('leaving admission while provider selection is pending cannot start a search later', async t => {
  const { policy, events, saved } = fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let pending: Promise<string> | undefined;
  const catalog = wholeTurnWebReaders({
    ...policy,
    input: { ...policy.input, async searchProvider(key, id) {
      entered.resolve();
      await release.promise;
      return policy.input.searchProvider!(key, id);
    } },
    async execute({ read }) {
      pending = read();
      await entered.promise;
      return undefined;
    },
  });
  await assert.rejects(catalog.prepare(search, { query }, first)!(signal));
  assert(pending);
  release.resolve();
  await assert.rejects(pending);
  assert.deepEqual(events, ['provider fair lookup']);
  assert.deepEqual(saved, []);
});
