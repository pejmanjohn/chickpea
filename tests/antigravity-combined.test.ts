import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { MAX_READS, type ApprovedReadCatalog, type ExecuteRead } from '../src/sandbox/antigravity/read-catalog.ts';
import { createReadSession } from '../src/sandbox/antigravity/read-session.ts';
import { combineReads } from '../src/sandbox/antigravity/combine-reads.ts';

type Policy = Parameters<typeof combineReads>[0];
type Result = Awaited<ReturnType<ExecuteRead>>;
const allow = async () => true;
const optional = (output: string): Result => ({ output, reviewReply: allow });
const answer = 'Meet at the pier at noon.';

function family(names: string[], run: (...input: Parameters<ApprovedReadCatalog['prepare']>) => Result): ApprovedReadCatalog {
  return {
    tools: names.map(name => ({ name, description: 'Read ' + name, inputSchema: { type: 'object' } })),
    reviewWithoutRead: allow,
    prepare: (...input) => async () => run(...input),
  };
}

function session(t: TestContext, groups: ApprovedReadCatalog[], options: Partial<Omit<Policy, 'groups'>> = {}) {
  const stop = new AbortController();
  const catalog = combineReads({ groups, authorized: allow, review: allow, ...options });
  const owner = createReadSession(catalog, { signal: stop.signal, authorize: allow });
  t.after(owner.close);
  let sequence = 0;
  const header = () => ({ version: 1, id: owner.descriptor.id, sequence: ++sequence });
  return {
    ...owner, stop,
    read(name: string, args: Record<string, unknown> = {}) {
      const address = header();
      return owner.exchange({ ...address, kind: 'read', name, args, callId: 'r' + address.sequence });
    },
    reply: (text = answer) => owner.exchange({ ...header(), kind: 'review', text }),
  };
}

test('a name selects one family and final review sees only ordered, screened evidence', async t => {
  const calls: unknown[] = [];
  const group = (name: string, output: string) => family([name], (...input) => {
    calls.push([name, ...input]);
    return optional(output);
  });
  const f = session(t, [group('thread', 'pier'), group('page', 'noon')], {
    async review({ reads, text }) {
      assert.deepEqual(reads, [
        { name: 'page', callId: 'r1', output: 'noon' }, { name: 'thread', callId: 'r2', output: 'pier' },
      ]);
      return text === answer;
    },
  });
  const first = await f.read('page', { day: 1 });
  assert(first.kind === 'result' && first.next === 'either');
  await f.read('thread', { topic: 'meeting' });
  assert.deepEqual(calls, [
    ['page', 'page', { day: 1 }, { callId: 'r1', remainingAfter: MAX_READS - 1 }],
    ['thread', 'thread', { topic: 'meeting' }, { callId: 'r2', remainingAfter: MAX_READS - 2 }],
  ]);
  await f.reply();
  assert(f.approved(answer));
  assert(!f.approved(answer + ' '));
});

test('ambiguous or empty names cannot mount and child context cannot approve a reply alone', async t => {
  const a = family(['page'], optional);
  for (const groups of [
    [], [a, family(['page'], optional)], [family(['page', 'page'], optional)], [family([' '], optional)],
  ]) {
    assert.throws(() => combineReads({ groups, authorized: allow, review: allow }), /unavailable/);
  }
  assert.throws(() => combineReads({
    groups: [], authorized: allow, review: allow, reviewWithoutRead: allow,
  }), /unavailable/);
  const f = session(t, [a]);
  assert.equal(f.descriptor.context, false);
  await assert.rejects(f.reply(), /unavailable/);
  assert(!f.approved(answer));
});

test('only the host can review context alone, and the first read retires that option', async t => {
  for (const mode of ['accept', 'reject', 'revoked', 'read']) {
    const checked: string[] = [];
    let permitted = true;
    const page = family(['page'], () => ({
      output: 'noon',
      reviewReply() { checked.push('page'); return false; },
    }));
    page.reviewWithoutRead = () => { checked.push('child context'); return true; };
    const f = session(t, [page], {
      authorized: async () => permitted,
      async reviewWithoutRead(text, signal) {
        checked.push('host context');
        if (mode === 'revoked') permitted = false;
        return text === answer && !signal.aborted && mode !== 'reject';
      },
    });
    assert(f.descriptor.context);
    if (mode === 'read') await f.read('page');
    if (mode === 'accept') await f.reply();
    else await assert.rejects(f.reply(), /unavailable/);
    assert.equal(f.approved(answer), mode === 'accept');
    assert.deepEqual(checked, [mode === 'read' ? 'page' : 'host context']);
  }
});

test('a pending page must finish within its family before switching or using an earlier decision', async t => {
  for (const next of ['switch', 'reply', 'finish']) {
    let visits = 0;
    const web = family(['search', 'page'], name => name === 'search' ? { output: 'link', more: true } : optional('noon'));
    const f = session(t, [web, family(['thread'], () => { visits++; return optional('pier'); })]);
    await f.read('thread');
    const pending = await f.read('search');
    assert(pending.kind === 'result' && pending.next === 'read');
    if (next === 'finish') {
      await f.read('page');
      await f.read('thread');
      await f.reply();
    } else {
      await assert.rejects(next === 'switch' ? f.read('thread') : f.reply(), /unavailable/);
    }
    assert.equal(visits, next === 'finish' ? 2 : 1);
    assert.equal(f.approved(answer), next === 'finish');
  }
});

for (const kind of ['exact', 'replyOnly']) {
  test(kind + ' ends reads and still requires the final answer to pass all reviews', async t => {
    for (const next of ['extra', 'edit', 'family veto', 'host veto', 'accept']) {
      const f = session(t, [
        family(['page'], () => ({ output: 'noon', reviewReply: () => next !== 'family veto' })),
        family(['thread'], () => kind === 'exact'
          ? { output: 'pier', expectedReply: answer }
          : { output: 'pier', replyOnly: true, reviewReply: text => text === answer }),
      ], { review: async () => next !== 'host veto' });
      await f.read('page');
      const last = await f.read('thread');
      assert(last.kind === 'result' && last.next === 'reply');
      if (next === 'accept') await f.reply();
      else if (next === 'extra') await assert.rejects(f.read('page'), /unavailable/);
      else await assert.rejects(f.reply(next === 'edit' ? answer + ' ' : answer), /unavailable/);
      assert.equal(f.approved(answer), next === 'accept');
    }
  });
}

test('only the latest decision in each used family counts, and every family and the host must agree', async t => {
  for (const veto of ['none', 'page', 'thread', 'host']) {
    const checked: string[] = [];
    const result = (name: string): Result => ({
      output: name,
      reviewReply: text => {
        checked.push(name);
        return text === answer && (name === 'old' ? veto === 'page' : name !== veto);
      },
    });
    const f = session(t, [family(['old', 'page'], result), family(['thread'], result)], {
      async review() { checked.push('host'); return veto !== 'host'; },
    });
    await f.read('old');
    await f.read('thread');
    await f.read('page');
    if (veto === 'none') {
      await f.reply();
      assert.deepEqual(checked.sort(), ['host', 'page', 'thread']);
    } else {
      await assert.rejects(f.reply(), /unavailable/);
      assert(checked.includes(veto));
      assert(!checked.includes('old'));
      await assert.rejects(f.reply(), /unavailable/);
    }
    assert.equal(f.approved(answer), veto === 'none');
  }
});

test('cancellation or loss of combined permission during final review withholds approval', async t => {
  for (const reason of ['cancel', 'permission']) {
    let permitted = true;
    const f = session(t, [family(['page'], optional)], {
      authorized: async () => permitted,
      async review(): Promise<boolean> {
        await Promise.resolve();
        if (reason === 'cancel') f.stop.abort();
        else permitted = false;
        return true;
      },
    });
    await f.read('page');
    await assert.rejects(f.reply(), /unavailable/);
    assert(!f.approved(answer));
  }
});

test('all families spend one read budget and the final read cannot demand another', async t => {
  for (const more of [false, true]) {
    const f = session(t, [
      family(['thread'], optional),
      family(['page'], () => more ? { output: 'link', more: true } : optional('noon')),
    ]);
    for (let i = 1; i < MAX_READS; i++) await f.read('thread');
    if (more) await assert.rejects(f.read('page'), /unavailable/);
    else {
      const last = await f.read('page');
      assert(last.kind === 'result' && last.next === 'reply');
      await f.reply();
    }
    assert.equal(f.approved(answer), !more);
  }
});

test('a malformed result ends the session without restoring its previous approval', async t => {
  for (const bad of [
    { output: 'blank decision' }, optional(' '), optional('x'.repeat(16_385)),
    { output: 'page', expectedReply: ' ' },
    { output: 'page', expectedReply: answer, reviewReply: allow },
    { output: 'page', more: true, reviewReply: allow },
    { output: 'page', more: true, expectedReply: answer },
    { output: 'page', replyOnly: true },
    { output: 'page', replyOnly: true, more: true },
    { output: 'page', replyOnly: true, expectedReply: answer },
    { output: 'page', replyOnly: false, reviewReply: allow },
    { output: 'page', replyOnly: 'yes', reviewReply: allow },
  ]) {
    const f = session(t, [family(['thread'], optional), family(['page'], () => bad as Result)]);
    await f.read('thread');
    await assert.rejects(f.read('page'), /unavailable/);
    await assert.rejects(f.reply(), /unavailable/);
    assert(!f.approved(answer));
  }
});

test('only one prepared read can run, and later reads retire old combined decisions', async () => {
  const calls: string[] = [];
  const group = family(['page'], (_, __, call) => {
    calls.push(call.callId);
    return optional('noon');
  });
  const catalog = combineReads({ groups: [group], authorized: allow, review: allow, reviewWithoutRead: allow });
  const prepare = (callId: string, count: number) =>
    catalog.prepare('page', {}, { callId, remainingAfter: MAX_READS - count - 1 });
  const first = prepare('first', 0), stale = prepare('stale', 0);
  assert(first && stale);
  const signal = AbortSignal.timeout(5000);
  const started = first(signal);
  await assert.rejects(stale(signal), /unavailable/);
  const old = await started;
  await assert.rejects(first(signal), /unavailable/);
  assert.equal(prepare('first', 1), undefined);
  assert.equal(prepare('extra', 0), undefined);
  const second = prepare('second', 1);
  assert(second);
  const current = await second(signal);
  assert(catalog.reviewWithoutRead && old.reviewReply && current.reviewReply);
  assert.equal(await catalog.reviewWithoutRead(answer, signal), false);
  assert.equal(await old.reviewReply(answer, signal), false);
  assert.equal(await current.reviewReply(answer, signal), true);
  assert.equal(await current.reviewReply(answer, signal), false);
  assert.equal(prepare('extra', 2), undefined);
  assert.deepEqual(calls, ['first', 'second']);
});

test('a lost grant before execution or after reading withholds the result and closes the catalog', async () => {
  for (const phase of ['before', 'after']) {
    let live = phase === 'after', visits = 0;
    const page = family(['page'], () => {
      visits++;
      live = false;
      return optional('noon');
    });
    const catalog = combineReads({ groups: [page], authorized: async () => live, review: allow });
    const call = { callId: 'page', remainingAfter: MAX_READS - 1 };
    const execute = catalog.prepare('page', {}, call);
    assert(execute);
    await assert.rejects(execute(AbortSignal.timeout(5000)), /unavailable/);
    live = true;
    assert.equal(catalog.prepare('page', {}, call), undefined);
    assert.equal(visits, Number(phase === 'after'));
  }
});
