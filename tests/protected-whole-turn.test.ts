import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { expireProtectedTurn } from '../src/slack/protected-whole-turn.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { protectedFixture } from './helpers/protected-whole-turn.ts';

function fixture(t: TestContext, admit = true) {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const f = protectedFixture(db);
  if (admit) f.admit();
  return f;
}

test('a missing slot cannot launch or accept a Stop, and a foreign target cannot consume a fresh slot', async t => {
  const f = fixture(t, false);
  await assert.rejects(f.execute(), { kind: 'unavailable', message: 'Whole-turn runner unavailable.' });
  assert.throws(f.stop, { kind: 'unavailable' });
  assert.equal(f.row(), undefined);
  f.admit();
  await assert.rejects(f.driver().stop({ ...f.target, digest: 'a'.repeat(64) }));
  assert.deepEqual(f.read().checkpoint, { kind: 'fresh' });
  f.stop();
  await assert.rejects(f.execute(), { kind: 'stopped' });
  assert.deepEqual(f.events, []);
});

test('one launch and a protected answer survive lost acknowledgement and repeated SQLite restarts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-private-turn-'));
  const path = join(dir, 'test.sqlite');
  let db = openStateDb(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const f = protectedFixture(db);
  f.admit();
  f.runner.start = async () => { f.events.push('sent'); throw new Error('lost receipt'); };
  await assert.rejects(f.execute(), { kind: 'unavailable' });
  assert.equal(f.read().checkpoint.kind, 'uncertain');
  db.close();
  db = openStateDb(path);
  const g = protectedFixture(db);
  g.flags.answer = 'xoxb-' + 'a'.repeat(24) + ' ' + crypto.randomUUID();
  const answer = await g.execute();
  assert.match(answer.text, /^\[credential redacted\]/);
  assert(!String(g.row()).includes(answer.text));
  assert(!String(g.row()).includes(g.flags.answer));
  assert(!String(g.row()).includes(g.input.message));
  assert.deepEqual(g.events, ['lookup', 'observe']);
  assert.equal(g.read().checkpoint.kind, 'sealed');
  const original = g.row();
  db.close();
  db = openStateDb(path);
  const h = protectedFixture(db);
  h.flags.ring = g.flags.ring;
  assert.deepEqual(await h.execute(), answer);
  assert.equal(h.row(), original);
  assert.deepEqual(h.events, []);
  h.rotate(true);
  assert.deepEqual(await h.execute(), answer);
  h.rotate(false);
  await assert.rejects(h.execute(), { kind: 'unavailable' });
  h.flags.ring = undefined;
  h.flags.active = false;
  h.stop();
  assert.deepEqual(h.read().checkpoint, { kind: 'stopped', receipt: h.receipt });
  assert.deepEqual(h.events, []);
});

for (const operation of ['seal', 'open']) {
  for (const fault of ['Stop', 'changed key generation', 'lease lost', 'expiry', 'clock regression', 'new revision']) {
    test(fault + ' during ' + operation + ' prevents return or commit', async t => {
      const f = fixture(t);
      if (operation === 'open') await f.execute();
      f.flags.now += 50;
      f.flags.duringKeyRead = () => {
        if (f.flags.keyReads === 1) return;
        if (fault === 'Stop') f.stop();
        if (fault === 'changed key generation') f.rotate(true);
        if (fault === 'lease lost') f.flags.fence++;
        if (fault === 'expiry') f.flags.now += 15_000;
        if (fault === 'clock regression') f.flags.now--;
        if (fault === 'new revision') f.write({ ...f.read(), revision: f.read().revision + 1 });
      };
      await assert.rejects(f.driver().execute({ ...f.input, onSettlementObserved: () => assert.fail() }));
      assert.equal(f.read().checkpoint.kind, fault === 'Stop' ? 'stopped' : operation === 'seal' ? 'running' : 'sealed');
      assert.deepEqual(f.events, ['start', 'observe']);
    });
  }
}

for (const fault of ['ciphertext', 'plaintext', 'receipt', 'expiry', 'missing body', 'key ID', 'fresh marker']) {
  test('a damaged ' + fault + ' never permits re-execution and cannot prevent owner Stop', async t => {
    const f = fixture(t);
    await f.execute();
    const slot = f.read();
    const { checkpoint } = slot;
    if (fault === 'ciphertext') checkpoint.envelope.ciphertext = checkpoint.envelope.ciphertext.slice(4);
    if (fault === 'plaintext') checkpoint.answer = { text: 'not approved' };
    if (fault === 'receipt') checkpoint.receipt.receiptId = 'other';
    if (fault === 'expiry') checkpoint.expiresAt++;
    if (fault === 'missing body') delete checkpoint.envelope;
    if (fault === 'key ID') checkpoint.envelope.keyId = 'unknown';
    if (fault === 'fresh marker') slot.checkpoint = { kind: 'fresh' };
    f.write(slot);
    await assert.rejects(f.execute());
    f.flags.ring = undefined;
    f.flags.now += 90_000;
    f.flags.fence++;
    await assert.rejects(f.driver().stop(f.target));
    f.stop();
    assert.equal(f.read().checkpoint.kind, 'stopped');
    assert(!String(f.row()).includes('envelope'));
    const stopped = f.row();
    f.stop();
    assert.equal(f.row(), stopped);
    assert.deepEqual(f.events, ['start', 'observe']);
  });
}

test('late receipt after independent Stop is cleanup evidence only', async t => {
  const f = fixture(t);
  f.runner.start = async () => {
    f.events.push('sent');
    f.flags.active = false;
    f.stop();
    return f.receipt;
  };
  await assert.rejects(f.execute());
  assert.deepEqual(f.read().checkpoint, { kind: 'stopped', receipt: f.receipt });
  f.flags.active = true;
  await assert.rejects(f.host().recordReceipt(f.target, { ...f.receipt, receiptId: 'replacement' }));
  assert.deepEqual(f.read().checkpoint, { kind: 'stopped', receipt: f.receipt });
  await assert.rejects(f.execute(), { kind: 'stopped' });
  assert.deepEqual(f.events, ['sent']);
});

test('rejection consumes the receipt without requiring an encryption key', async t => {
  const f = fixture(t);
  const observe = f.runner.observe;
  f.runner.observe = async (...args) => {
    f.flags.ring = undefined;
    return observe(...args);
  };
  f.flags.answer = '&'.repeat(801);
  await assert.rejects(f.execute(), { kind: 'unsupported' });
  await assert.rejects(f.execute(), { kind: 'settlement_refused' });
  assert.equal(f.flags.keyReads, 1);
  assert.deepEqual(f.read().checkpoint, { kind: 'rejected', receipt: f.receipt });
  assert.deepEqual(f.events, ['start', 'observe']);
});

test('missing protection at reservation costs no launch, and Stop before reservation never takes a receipt', async t => {
  const f = fixture(t);
  f.flags.ring = undefined;
  await assert.rejects(f.execute(), { kind: 'unavailable' });
  assert.equal(f.read().checkpoint.kind, 'fresh');
  f.stop();
  await assert.rejects(f.host().recordReceipt(f.target, f.receipt));
  assert.deepEqual(f.read().checkpoint, { kind: 'stopped' });
  assert.deepEqual(f.events, []);
});

test('owner expiry respects the absolute cutoff and irreversibly closes the slot without the key', async t => {
  const f = fixture(t);
  await f.execute();
  f.flags.ring = undefined;
  f.flags.active = false;
  const before = f.flags.keyReads;
  f.flags.now = f.read().checkpoint.expiresAt - 1;
  assert.equal(expireProtectedTurn(f.owner, f.target), false);
  f.flags.now++;
  assert.equal(expireProtectedTurn(f.owner, f.target), true);
  assert.equal(expireProtectedTurn(f.owner, f.target), false);
  assert.equal(f.flags.keyReads, before);
  assert.deepEqual(f.read().checkpoint, { kind: 'stopped', receipt: f.receipt });
});

test('an interrupted ciphertext commit retains the receipt and can only reobserve', async t => {
  const f = fixture(t);
  const observe = f.runner.observe;
  f.runner.observe = async (...args) => {
    f.flags.afterWrite = () => { throw new Error('synthetic private fault'); };
    return observe(...args);
  };
  await assert.rejects(f.execute(), { message: 'Whole-turn runner unavailable.' });
  assert.equal(f.read().checkpoint.kind, 'running');
  f.runner.observe = observe;
  f.flags.afterWrite = () => {};
  assert.equal((await f.execute()).text, f.flags.answer);
  assert.deepEqual(f.events, ['start', 'observe', 'observe']);
});

test('a wrong member, a changed installation and a disconnected issuer cannot release a saved reply', async t => {
  const f = fixture(t);
  await f.execute();
  f.flags.memberId = 'different';
  await assert.rejects(f.execute(), { kind: 'authority' });
  f.flags.memberId = 'member';
  const slot = f.read();
  f.write({ ...slot, installationId: 'other' });
  await assert.rejects(f.execute(), { kind: 'authority' });
  f.write(slot);
  f.flags.owner = false;
  await assert.rejects(f.execute(), { kind: 'unavailable' });
  assert.throws(f.stop, { kind: 'unavailable' });
  assert.deepEqual(f.read(), slot);
  assert.deepEqual(f.events, ['start', 'observe']);
});

test('a valid 4000-unit reply survives JSON expansion and cannot outlive the slot deadline', async t => {
  const f = fixture(t);
  f.flags.answer = 'a' + '\u0001'.repeat(3_998) + 'z';
  const slot = f.read();
  f.write({ ...slot, deadline: f.flags.now + 20 });
  const first = await f.execute();
  assert.equal(first.text, f.flags.answer);
  assert.equal(f.read().checkpoint.expiresAt, f.flags.now + 20);
  f.flags.now += 19;
  assert.deepEqual(await f.execute(), first);
  f.flags.now++;
  await assert.rejects(f.execute(), { kind: 'authority' });
  assert.deepEqual(f.events, ['start', 'observe']);
});

test('competing terminal commits leave one immutable answer', async t => {
  const f = fixture(t);
  const host = f.host();
  await host.claim(f.target, async () => {});
  await host.recordReceipt(f.target, f.receipt);
  const answer = { text: 'first', returnedModel: null, usage: null };
  const both = await Promise.allSettled(['first', 'second'].map(text =>
    host.settle(f.target, f.receipt, { ...answer, text })));
  assert.equal(both.filter(result => result.status === 'fulfilled').length, 1);
  const accepted = (await f.execute()).text;
  assert.equal(accepted, both[0]!.status === 'fulfilled' ? 'first' : 'second');
  const slot = f.read();
  await host.settle(f.target, f.receipt, { ...answer, text: accepted });
  await assert.rejects(host.settle(f.target, f.receipt, { ...answer, text: 'different' }));
  await assert.rejects(host.reject(f.target, f.receipt));
  assert.deepEqual(f.read(), slot);
  assert.deepEqual(f.events, []);
});
