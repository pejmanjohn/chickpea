import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { SlackCanvasService } from '../src/slack/canvases/service.ts';
import { ListWriteLedger } from '../src/slack/lists/writes.ts';
import { SLACK_READ_NOTICE } from '../src/slack/reading/service.ts';
import { SLACK_READ_TOOL_NAMES } from '../src/slack/reading/tools.ts';
import { CANVAS_INCOMPLETE_REPLY } from '../src/slack/whole-turn-canvas.ts';
import { wholeTurnReaders } from '../src/slack/whole-turn-readers.ts';

const workspaceId = 'TDEMO';
const tool = 'read_slack_canvas';
const canvasUrl = 'https://example.slack.com/docs/TDEMO/FORDERS';
const first = { callId: 'first', remainingAfter: 11 };
const second = { callId: 'second', remainingAfter: 10 };

function service(): never { assert.fail('opened the ordinary channel reader'); }

test('the optional canvas reader admits only ordinary read targets before host approval', () => {
  function execute(): never { assert.fail('called the host during preparation'); }
  const ordinary = wholeTurnReaders({ service, execute });
  assert.deepEqual(ordinary.tools.map(t => t.name), [...SLACK_READ_TOOL_NAMES]);
  assert.equal(ordinary.prepare(tool, {}, first), undefined);

  const catalog = wholeTurnReaders({
    service, execute, canvas: { workspaceId, service() { return assert.fail('opened the canvas service'); } },
  });
  assert.deepEqual(catalog.tools.map(t => t.name), [...SLACK_READ_TOOL_NAMES, tool]);
  const schema = catalog.tools.find(t => t.name === tool)!.inputSchema;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties as object).sort(), ['canvasUrl', 'channel', 'offset']);
  for (const args of [
    {}, { offset: 0 }, { canvasUrl }, { channel: 'CPLANS' }, { channel: '<#CPLANS|plans>' },
    { channel: 'https://example.slack.com/archives/CPLANS' },
  ]) assert(catalog.prepare(tool, args, first));
  for (const args of [
    { extra: true }, { offset: -1 }, { offset: 0.5 }, { offset: '0' }, { offset: 1 },
    { canvasUrl, channel: 'CPLANS' }, { canvasUrl: 'FORDERS' }, { canvasUrl: canvasUrl.replace('TDEMO', 'TOTHER') },
    { channel: ' ' }, { channel: 'DOTHER' }, { channel: 'Dweb_abcdefghijklmnop' },
    { channel: 'https://example.slack.com/archives/DOTHER' },
    { channel: 'https://example.slack.com/archives/CPLANS/p1750000000000100' },
  ]) assert.equal(catalog.prepare(tool, args, first), undefined, JSON.stringify(args));
  assert.equal(catalog.prepare('create_slack_canvas', { title: 'Plans', markdown: '# Plans' }, first), undefined);
  assert.equal(catalog.prepare('update_slack_canvas', { operation: 'append', markdown: 'More' }, first), undefined);
});

test('declining the operation leaves the canvas service unopened and expires the read callback', async () => {
  let deferred: (() => Promise<string>) | undefined;
  const catalog = wholeTurnReaders({
    service, canvas: { workspaceId, service() { return assert.fail('opened the canvas service'); } },
    async execute({ read }) {
      deferred = read;
      return { output: 'unavailable', expectedReply: 'Cannot read this canvas.' };
    },
  });
  const execute = catalog.prepare(tool, {}, first);
  assert(execute);
  assert.equal((await execute(new AbortController().signal)).output, 'unavailable');
  assert(deferred);
  await assert.rejects(deferred(), /Unavailable Slack read/);
});

function fixture(t: TestContext, markdown = '# Orders') {
  const store = new SqliteSettingsStore(':memory:');
  t.after(() => store.close());
  const ledger = new ListWriteLedger(store, workspaceId, 'turn_canvas', 'canvas');
  const state = { markdown, canvasId: 'FORDERS', granted: true, finishEarly: false, explain: false, problem: '', onFetch() {} };
  const events: string[] = [];
  const pages: string[] = [];
  const signals: AbortSignal[] = [];
  const catalog = wholeTurnReaders({
    service,
    canvas: {
      workspaceId,
      async service(signal: AbortSignal) {
        events.push('service');
        signals.push(signal);
        return new SlackCanvasService({
          workspaceId, botUserId: 'UBOT', signal, ledger,
          authority: {
            workspaceId, managementAgent: false, requesterSlackUserId: 'UREADER',
            current: { channelId: 'CORDERS', threadTs: '1750000000.000100', messageTs: '1750000001.000100' },
            async assertActive() { events.push('authority'); },
            async conversation(id) {
              return {
                id, im: false, mpim: false, private: false, member: true, shared: false,
                canvasIds: [id === 'CORDERS' ? state.canvasId : 'FPLANS'],
              };
            },
            async isMember() { return true; },
            async hasActiveGrant() { return state.granted; },
          },
          async call(method, input) {
            events.push(method + '/' + input.canvas_id);
            assert.equal(method, 'canvases.getContent');
            assert.equal(input.content_type, 'markdown');
            state.onFetch();
            if (state.problem) return { ok: false, error: state.problem };
            return { ok: true, content: state.markdown };
          },
        });
      },
    },
    async execute({ name, callId, remainingAfter, read }) {
      events.push([name, callId, remainingAfter].join('/'));
      const raw = await read(() => events.push('started'));
      pages.push(raw);
      await assert.rejects(read(), /Unavailable Slack read/);
      if (state.explain && JSON.parse(raw).status !== 'read') {
        return { output: CANVAS_INCOMPLETE_REPLY, expectedReply: CANVAS_INCOMPLETE_REPLY };
      }
      return state.finishEarly || JSON.parse(raw).nextOffset === undefined
        ? { output: 'screened', expectedReply: 'Reviewed' }
        : { output: 'screened', more: true };
    },
  });
  function prepare(args: Record<string, unknown>, call = first) {
    const execute = catalog.prepare(tool, args, call);
    assert(execute);
    return execute;
  }
  return { catalog, state, prepare, pages, signals, events };
}

test('each approved target reads once under its own signal and only the host result is returned', async t => {
  for (const [args, id] of [[{}, 'FORDERS'], [{ canvasUrl }, 'FORDERS'], [{ channel: '<#CPLANS|plans>' }, 'FPLANS']] as const) {
    const f = fixture(t);
    const execute = f.prepare(args);
    assert.deepEqual(f.events, []);
    const signal = new AbortController().signal;
    assert.deepEqual(await execute(signal), { output: 'screened', expectedReply: 'Reviewed' });
    assert.equal(f.signals[0], signal);
    assert.deepEqual(f.events, [
      'read_slack_canvas/first/11', 'started', 'service', 'authority', 'canvases.getContent/' + id,
    ]);
    const page = JSON.parse(f.pages[0]!);
    assert.deepEqual([page.status, page.canvas.id, page.content, page.notice], ['read', id, f.state.markdown, SLACK_READ_NOTICE]);
  }
});

test('a named channel without an active grant yields the ordinary refusal before fetching Markdown', async t => {
  const f = fixture(t);
  f.state.granted = false;
  await f.prepare({ channel: 'CPLANS' })(new AbortController().signal);
  const page = JSON.parse(f.pages[0]!);
  assert.deepEqual([page.status, page.code, page.content], ['not_read', 'needs_agent_access', undefined]);
  assert.deepEqual(f.events, ['read_slack_canvas/first/11', 'started', 'service', 'authority']);
});

test('an interrupted canvas read never reaches screening as a result or ordinary refusal', async t => {
  const f = fixture(t);
  await assert.rejects(f.prepare({})(AbortSignal.abort()));
  assert.deepEqual(f.events, []);
  const controller = new AbortController();
  f.state.onFetch = () => controller.abort();
  await assert.rejects(f.prepare({})(controller.signal));
  assert(controller.signal.aborted);
  assert.deepEqual(f.pages, []);
});

test('a shortened canvas page requires a new approved read at its exact source offset', async t => {
  const f = fixture(t, '"🥕\\'.repeat(3_000));
  const start = new AbortController().signal;
  assert.equal((await f.prepare({})(start)).more, true);
  const page = JSON.parse(f.pages[0]!);
  assert(f.pages[0]!.length <= 16_384 && page.content.length > 0 && page.content.isWellFormed());
  assert.equal(page.totalCharacters, f.state.markdown.length);
  assert.equal(page.nextOffset, page.content.length);
  assert.equal(f.catalog.prepare(tool, {}, second), undefined);
  assert.equal(f.catalog.prepare('lookup_slack_user', { user: 'UREADER' }, second), undefined);
  assert.equal(f.catalog.prepare(tool, { offset: page.nextOffset + 1 }, second), undefined);
  assert.equal(f.catalog.prepare(tool, { channel: 'CPLANS', offset: page.nextOffset }, second), undefined);
  const resume = f.prepare({ offset: page.nextOffset }, second);
  assert.equal(f.signals.length, 1);
  const next = new AbortController().signal;
  assert.equal((await resume(next)).expectedReply, 'Reviewed');
  const last = JSON.parse(f.pages[1]!);
  assert.deepEqual([last.offset, last.nextOffset, last.notice], [page.nextOffset, undefined, SLACK_READ_NOTICE]);
  assert.equal(page.content + last.content, f.state.markdown);
  assert.equal(f.signals[0], start);
  assert.equal(f.signals[1], next);
  assert.deepEqual(f.events, [
    'read_slack_canvas/first/11', 'started', 'service', 'authority', 'canvases.getContent/FORDERS',
    'read_slack_canvas/second/10', 'started', 'service', 'authority', 'canvases.getContent/FORDERS',
  ]);
});

test('losing channel access between pages stops the read before a second fetch', async t => {
  const f = fixture(t, 'a'.repeat(19_000));
  const channel = 'CPLANS';
  await f.prepare({ channel })(new AbortController().signal);
  const offset = JSON.parse(f.pages[0]!).nextOffset;
  const resume = f.prepare({ channel, offset }, second);
  f.state.granted = false;
  await assert.rejects(resume(new AbortController().signal));
  assert.equal(f.pages.length, 2);
  assert.equal(JSON.parse(f.pages[1]!).status, 'not_read');
  assert.deepEqual(f.events.slice(-4), ['read_slack_canvas/second/10', 'started', 'service', 'authority']);
});

test('a final permitted read cannot release an unfinished canvas', async t => {
  const f = fixture(t, 'a'.repeat(19_000));
  const execute = f.prepare({}, { callId: 'last', remainingAfter: 0 });
  await assert.rejects(execute(new AbortController().signal));
  assert.equal(f.signals.length, 1);
  assert.equal(f.events.at(-1), 'canvases.getContent/FORDERS');
});

test('changed Markdown or a different resolved canvas withholds all second-page content', async t => {
  for (const change of ['earlier text', 'later text', 'canvas']) {
    const f = fixture(t, 'a'.repeat(50_000));
    await f.prepare({})(new AbortController().signal);
    const offset = JSON.parse(f.pages[0]!).nextOffset;
    const resume = f.prepare({ offset }, second);
    // Keep both the length and the entire requested page identical.
    if (change === 'earlier text') f.state.markdown = 'b' + f.state.markdown.slice(1);
    if (change === 'later text') f.state.markdown = f.state.markdown.slice(0, -1) + 'b';
    if (change === 'canvas') f.state.canvasId = 'FREPLACEMENT';
    await assert.rejects(resume(new AbortController().signal));
    assert.equal(f.pages.length, 2);
    assert.deepEqual(JSON.parse(f.pages[1]!), { status: 'result_unavailable', message: CANVAS_INCOMPLETE_REPLY });
    assert.equal(f.events.at(-1), 'canvases.getContent/' + f.state.canvasId);
  }
});

test('the host cannot finish on an intermediate page or reuse a prepared read', async t => {
  const f = fixture(t, 'a'.repeat(19_000));
  f.state.finishEarly = true;
  const execute = f.prepare({});
  await assert.rejects(execute(new AbortController().signal), /Unavailable/);
  await assert.rejects(execute(new AbortController().signal), /Unavailable/);
  assert.equal(f.pages.length, 1);
  assert.equal(f.signals.length, 1);
});

test('a document that cannot fit in the remaining calls permits only an approved explanation', async t => {
  const f = fixture(t, 'a'.repeat(220_000));
  f.state.explain = true;
  const result = await f.prepare({})(new AbortController().signal);
  assert.equal(result.expectedReply, CANVAS_INCOMPLETE_REPLY);
  assert.equal(f.signals.length, 1);
  assert.deepEqual(JSON.parse(f.pages[0]!), { status: 'result_unavailable', message: CANVAS_INCOMPLETE_REPLY });
});

test('volatile exports and a rate limit mid-read allow an explanation without changing fee classification', async t => {
  for (const problem of ['changed', 'ratelimited', 'shortened']) {
    const f = fixture(t, 'a'.repeat(20_000));
    f.state.explain = true;
    const signal = new AbortController().signal;
    await f.prepare({})(signal);
    const offset = JSON.parse(f.pages[0]!).nextOffset;
    if (problem === 'changed') f.state.markdown = 'b'.repeat(20_000);
    else if (problem === 'shortened') f.state.markdown = 'short';
    else f.state.problem = problem;
    const result = await f.prepare({ offset }, second)(signal);
    assert.deepEqual(result, { output: CANVAS_INCOMPLETE_REPLY, expectedReply: CANVAS_INCOMPLETE_REPLY });
    const refused = JSON.parse(f.pages[1]!);
    assert.equal(refused.status, problem === 'changed' ? 'result_unavailable' : 'not_read');
    assert.equal(refused.content, undefined);
    assert.equal(f.signals.length, 2);
  }
});

test('three authorized pages can name the same canvas by current channel, explicit id and link', async t => {
  const f = fixture(t, 'a'.repeat(40_000));
  const signal = new AbortController().signal;
  await f.prepare({})(signal);
  const some = JSON.parse(f.pages[0]!);
  assert.equal(f.catalog.prepare(tool, { canvasUrl: canvasUrl.replace('FORDERS', 'FOTHER'), offset: some.nextOffset }, second), undefined);
  await f.prepare({ channel: 'CORDERS', offset: some.nextOffset }, second)(signal);
  const more = JSON.parse(f.pages[1]!);
  const end = await f.prepare({ canvasUrl, offset: more.nextOffset }, { callId: 'third', remainingAfter: 9 })(signal);
  assert.equal(end.expectedReply, 'Reviewed');
  assert.equal(f.pages.length, 3);
  assert.equal(f.pages.map(raw => JSON.parse(raw).content).join(''), f.state.markdown);
  assert.equal(f.events.filter(event => event === 'authority').length, 3);
});
