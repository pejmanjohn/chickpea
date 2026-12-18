import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  LANE_TABLES,
  LANE_TRIGGERS,
  acquireLease,
  createLaneCoordinator,
  importLaneSql,
  laneNotesReadSql,
  laneNotesSql,
  laneSchemaSql,
  laneStatementProbeSql,
  laneStatusSql,
  laneTriggerSql,
  leaseCall,
  leaseSql,
  parseLaneNotes,
  parseLaneStatus,
  parseLeaseRows,
  readLease,
  readinessSql,
  // @ts-expect-error Executable JavaScript modules intentionally have no declarations.
} from '../scripts/lib/lane-lease.mjs';

type Row = Record<string, unknown>;
type Execute = (statements: string[]) => Row[][];

const NONCE_A = '11111111-1111-4111-8111-111111111111';
const NONCE_B = '22222222-2222-4222-8222-222222222222';
const ACTOR = { machine: 'sha256:machine-a', hostname: 'desk' };
const HOLDER_A = { ...ACTOR, worktree: '/work/a', branch: 'fix/routing', head: 'abc1234' };
const HOLDER_B = { machine: 'sha256:machine-b', hostname: 'lap', worktree: '/work/b', branch: 'main', head: 'def5678' };
const DEAD_PID = 2_147_483_647;

function rejectsCode(code: string) {
  return (error: unknown) => (error as { code?: unknown }).code === code;
}

/** The statements the client sends to D1, run on SQLite with the clock passed in. */
function shared() {
  const db = new DatabaseSync(':memory:');
  // Wrangler answers in JSON, so rows reach the client as plain objects.
  const execute: Execute = (statements) => statements.map((sql) => db.prepare(sql).all().map((row) => ({ ...row })));
  execute([...laneSchemaSql(), ...laneTriggerSql()]);
  execute([importLaneSql({ lane: 'amber', registration: { target: 'amber' }, actor: ACTOR }, '0')]);
  const call = (operation: string, args: object, at: number) => leaseCall(execute, operation, args, String(at));
  const acquire = (at: number, nonce = NONCE_A, holder = HOLDER_A) => call('acquire', { lane: 'amber', nonce, holder }, at);
  const log = () => (db.prepare('SELECT op, epoch FROM lease_log ORDER BY id').all() as Row[])
    .map((row) => `${row.op}@${row.epoch}`);
  return { db, execute, call, acquire, log };
}

const A1 = { lane: 'amber', epoch: 1, nonce: NONCE_A };

test('acquire takes a free lane: next epoch, new nonce, progress and expiry from the injected clock', () => {
  const { acquire } = shared();
  assert.deepEqual(acquire(1000), {
    ok: true,
    lease: {
      lane: 'amber', epoch: 1, nonce: NONCE_A, holder: HOLDER_A, renewedAt: 1000, progressAt: 1000,
      expiresAt: 2800, phase: 'idle', intent: null, holdReason: null, live: true, now: 1000,
    },
  });
});

test('idle expiry: a silent holder keeps the lane until expiry plus grace, 31 minutes after its last command', () => {
  const { acquire, call } = shared();
  acquire(1000);
  assert.deepEqual(acquire(1001, NONCE_B, HOLDER_B), { ok: false, code: 'HELD' });
  assert.deepEqual(acquire(2800, NONCE_B, HOLDER_B), { ok: false, code: 'HELD' }, 'expired but inside the grace');
  assert.deepEqual(acquire(2860, NONCE_B, HOLDER_B), { ok: false, code: 'HELD' }, 'the grace is exclusive');
  const taken = acquire(2860.001, NONCE_B, HOLDER_B);
  assert.equal(taken.ok && taken.lease.epoch, 2);
  assert.deepEqual(taken.ok && taken.lease.holder, HOLDER_B);
  assert.deepEqual(call('renew', A1, 2861), { ok: false, code: 'LEASE_LOST' });
});

test('lazy expiry: an expired lease nobody took renews under the same epoch', () => {
  const { acquire, call } = shared();
  acquire(1000);
  const renewed = call('renew', A1, 5000);
  assert.equal(renewed.ok && renewed.lease.epoch, 1);
  assert.equal(renewed.ok && renewed.lease.expiresAt, 6800);
  assert.equal(renewed.ok && renewed.lease.live, true);
  assert.deepEqual(acquire(5001, NONCE_B, HOLDER_B), { ok: false, code: 'HELD' });
});

test('renew extends by the idle TTL and never shortens an expiry a hold granted', () => {
  const { acquire, call } = shared();
  acquire(1000);
  const renewed = call('renew', A1, 1500);
  assert.equal(renewed.ok && renewed.lease.expiresAt, 3300);
  assert.equal(renewed.ok && renewed.lease.renewedAt, 1500);
  assert.equal(renewed.ok && renewed.lease.progressAt, 1000, 'a renewal is not progress');
  call('hold', { ...A1, seconds: 3600, reason: 'long suite' }, 1600);
  const after = call('renew', A1, 1700);
  assert.equal(after.ok && after.lease.expiresAt, 5200);
});

test('progress cap: renewals stop 4 hours after the last progress, then answer live = false', () => {
  const { acquire, call } = shared();
  acquire(1000);
  const capped = call('renew', A1, 14_000);
  assert.equal(capped.ok && capped.lease.expiresAt, 15_400, 'progress 1000 + cap 14400, not now + TTL');
  const past = call('renew', A1, 15_500);
  assert.equal(past.ok && past.lease.epoch, 1, 'the holder still gets its row');
  assert.equal(past.ok && past.lease.expiresAt, 15_400, 'with its old expiry');
  assert.equal(past.ok && past.lease.live, false);
  assert.deepEqual(call('checkpoint', { ...A1, steps: ['egress'], intent: { runId: 'r1' } }, 15_500),
    { ok: false, code: 'LEASE_LOST' }, 'a checkpoint needs a live lease');
  const restamped = call('restamp', A1, 15_600);
  assert.equal(restamped.ok && restamped.lease.live, true);
  assert.equal(restamped.ok && restamped.lease.progressAt, 15_600);
  assert.equal(restamped.ok && restamped.lease.expiresAt, 17_400);
});

test('progress cap: a hold that lands before anyone acquires makes the lease live again; otherwise the lane is taken', () => {
  const held = shared();
  held.acquire(1000);
  held.call('renew', A1, 15_500);
  const again = held.call('hold', { ...A1, seconds: 600, reason: 'due-time case' }, 15_600);
  assert.equal(again.ok && again.lease.live, true);
  assert.equal(again.ok && again.lease.expiresAt, 16_200);

  const taken = shared();
  taken.acquire(1000);
  taken.call('renew', A1, 15_500);
  const other = taken.acquire(15_500, NONCE_B, HOLDER_B);
  assert.equal(other.ok && other.lease.epoch, 2);
  assert.deepEqual(taken.call('hold', { ...A1, seconds: 600, reason: 'due-time case' }, 15_600), { ok: false, code: 'LEASE_LOST' });
});

test('restamp counts as progress, then renews', () => {
  const { acquire, call } = shared();
  acquire(1000);
  const restamped = call('restamp', A1, 2000);
  assert.equal(restamped.ok && restamped.lease.progressAt, 2000);
  assert.equal(restamped.ok && restamped.lease.expiresAt, 3800);
  assert.deepEqual(restamped.ok && restamped.lease.holder, HOLDER_A);
});

test('hold: a declared quiet wait keeps the lane past idle expiry, capped at 2 hours, with its reason', () => {
  const { acquire, call } = shared();
  acquire(1000);
  const held = call('hold', { ...A1, seconds: 5400, reason: 'due-time case' }, 1100);
  assert.equal(held.ok && held.lease.expiresAt, 6500);
  assert.equal(held.ok && held.lease.progressAt, 1100);
  assert.equal(held.ok && held.lease.holdReason, 'due-time case');
  assert.deepEqual(acquire(6000, NONCE_B, HOLDER_B), { ok: false, code: 'HELD' }, 'idle expiry alone ended at 2860');
  const capped = call('hold', { ...A1, seconds: 86_400, reason: 'too long' }, 1200);
  assert.equal(capped.ok && capped.lease.expiresAt, 8400, 'now + the 2 hour cap');
  const shorter = call('hold', { ...A1, seconds: 60, reason: 'brief' }, 1300);
  assert.equal(shorter.ok && shorter.lease.expiresAt, 8400);
});

test('checkpoint opens the step window, marks the lane mutating and writes the intent', () => {
  const { acquire, call } = shared();
  acquire(1000);
  const first = call('checkpoint', { ...A1, steps: ['d1_migrations'], intent: { runId: 'r1' } }, 2700);
  assert.equal(first.ok && first.lease.phase, 'mutating');
  assert.equal(first.ok && first.lease.progressAt, 2700);
  assert.equal(first.ok && first.lease.expiresAt, 3300, '10 minute window past the idle expiry of 2800');
  assert.deepEqual(first.ok && first.lease.intent, { runId: 'r1' });
  const activation = call('checkpoint', { ...A1, steps: ['activation'], intent: { runId: 'r1' } }, 2800);
  assert.equal(activation.ok && activation.lease.expiresAt, 3700, '15 minute window');
  const egress = call('checkpoint', { ...A1, steps: ['egress'], intent: { runId: 'r1' } }, 2900);
  assert.equal(egress.ok && egress.lease.expiresAt, 3700, 'a 5 minute window never shortens the expiry');
  assert.deepEqual(call('checkpoint', { ...A1, epoch: 2, steps: ['egress'], intent: {} }, 2900), { ok: false, code: 'LEASE_LOST' });
});

test('checkpoint needs a live lease: it works until expiry plus grace, and not at it', () => {
  const inside = shared();
  inside.acquire(1000);
  assert.equal(inside.call('checkpoint', { ...A1, steps: ['egress'], intent: {} }, 2859.999).ok, true);
  const at = shared();
  at.acquire(1000);
  assert.deepEqual(at.call('checkpoint', { ...A1, steps: ['egress'], intent: {} }, 2860), { ok: false, code: 'LEASE_LOST' });
});

test('a hold reason ends with the hold: a takeover, a release and a force each clear it', () => {
  const reason = (w: ReturnType<typeof shared>) => w.db.prepare("SELECT hold_reason FROM lanes WHERE lane = 'amber'").get()?.hold_reason;
  const held = () => {
    const w = shared();
    w.acquire(1000);
    assert.equal(w.call('hold', { ...A1, seconds: 60, reason: 'due-time case' }, 1100).ok, true);
    assert.equal(reason(w), 'due-time case');
    return w;
  };
  const takeover = held();
  assert.equal(takeover.acquire(5000, NONCE_B, HOLDER_B).ok, true);
  assert.equal(reason(takeover), null);
  const released = held();
  assert.equal(released.call('release', A1, 1200).ok, true);
  assert.equal(reason(released), null);
  const forced = held();
  assert.equal(forced.call('force', { lane: 'amber', actor: ACTOR }, 1200).ok, true);
  assert.equal(reason(forced), null);
});

test('commit stores the receipt, clears the intent, returns to idle and renews', () => {
  const { acquire, call, db } = shared();
  acquire(1000);
  assert.equal(call('checkpoint', { ...A1, steps: ['activation'], intent: { runId: 'r1' } }, 2800).ok, true);
  const committed = call('commit', { ...A1, receipt: { activeVersion: 'version-2' } }, 3000);
  assert.equal(committed.ok && committed.lease.phase, 'idle');
  assert.equal(committed.ok && committed.lease.intent, null);
  assert.equal(committed.ok && committed.lease.expiresAt, 4800);
  assert.deepEqual(JSON.parse(String(db.prepare("SELECT receipt FROM lanes WHERE lane = 'amber'").get()?.receipt)),
    { activeVersion: 'version-2' });
});

test('release frees an idle lane at once', () => {
  const { acquire, call } = shared();
  acquire(1000);
  const released = call('release', A1, 1200);
  assert.equal(released.ok && released.lease.nonce, null);
  assert.equal(released.ok && released.lease.holder, null);
  assert.equal(released.ok && released.lease.expiresAt, 1200);
  const next = acquire(1200, NONCE_B, HOLDER_B);
  assert.equal(next.ok && next.lease.epoch, 2);
});

test('a release during a mutating step keeps the window, which blocks acquire until it ends plus grace', () => {
  const { acquire, call } = shared();
  acquire(1000);
  call('checkpoint', { ...A1, steps: ['activation'], intent: { runId: 'r1' } }, 2500);
  const released = call('release', A1, 2600);
  assert.equal(released.ok && released.lease.nonce, null);
  assert.equal(released.ok && released.lease.phase, 'mutating');
  assert.equal(released.ok && released.lease.expiresAt, 3400, 'the window, not the release time');
  assert.deepEqual(acquire(2601, NONCE_B, HOLDER_B), { ok: false, code: 'HELD' });
  assert.deepEqual(acquire(3400, NONCE_B, HOLDER_B), { ok: false, code: 'HELD' }, 'a killed step gets the grace a holder gets');
  assert.deepEqual(acquire(3460, NONCE_B, HOLDER_B), { ok: false, code: 'HELD' }, 'window plus grace is exclusive');
  assert.deepEqual(call('force', { lane: 'amber', actor: ACTOR }, 2700), { ok: false, code: 'LEASE_LOST' },
    'a force cannot close an open window either');
  const next = acquire(3460.001, NONCE_B, HOLDER_B);
  assert.equal(next.ok && next.lease.epoch, 2);
  assert.equal(next.ok && next.lease.phase, 'idle');
  assert.deepEqual(next.ok && next.lease.intent, { runId: 'r1' }, 'the open intent stays for the next holder to resolve');
});

test('force evicts an idle holder, refuses while a step window is open, and evenIfMutating drops that condition', () => {
  const idle = shared();
  idle.acquire(1000);
  const evicted = idle.call('force', { lane: 'amber', actor: ACTOR }, 1001);
  assert.equal(evicted.ok && evicted.lease.epoch, 2);
  assert.equal(evicted.ok && evicted.lease.nonce, null);
  assert.equal(evicted.ok && evicted.lease.expiresAt, 1001);
  assert.deepEqual(idle.call('renew', A1, 1002), { ok: false, code: 'LEASE_LOST' }, 'the epoch bump fences the old holder');
  assert.equal(idle.acquire(1002, NONCE_B, HOLDER_B).ok, true);

  const open = shared();
  open.acquire(1000);
  open.call('checkpoint', { ...A1, steps: ['activation'], intent: { runId: 'r1' } }, 2500);
  assert.deepEqual(open.call('force', { lane: 'amber', actor: ACTOR }, 2600), { ok: false, code: 'LEASE_LOST' });
  assert.deepEqual(open.call('force', { lane: 'amber', actor: ACTOR }, 3460), { ok: false, code: 'LEASE_LOST' }, 'window plus grace is exclusive');
  const late = open.call('force', { lane: 'amber', actor: ACTOR }, 3461);
  assert.equal(late.ok && late.lease.phase, 'idle');
  assert.equal(late.ok && late.lease.epoch, 2);

  const override = shared();
  override.acquire(1000);
  override.call('checkpoint', { ...A1, steps: ['activation'], intent: { runId: 'r1' } }, 2500);
  const forced = override.call('force', { lane: 'amber', actor: ACTOR, evenIfMutating: true }, 2600);
  assert.equal(forced.ok && forced.lease.epoch, 2);
  assert.deepEqual(override.call('checkpoint', { ...A1, steps: ['activation'], intent: { runId: 'r1' } }, 2601),
    { ok: false, code: 'LEASE_LOST' });
});

test('epoch fencing: a handle from an earlier cycle never matches, even when its nonce comes back', () => {
  const { acquire, call } = shared();
  acquire(1000);
  call('release', A1, 1100);
  const other = acquire(1100, NONCE_B, HOLDER_B);
  call('release', { lane: 'amber', epoch: 2, nonce: NONCE_B }, 1200);
  const again = acquire(1200, NONCE_A);
  assert.equal(other.ok && other.lease.epoch, 2);
  assert.equal(again.ok && again.lease.epoch, 3);
  for (const operation of ['renew', 'restamp', 'release']) {
    assert.deepEqual(call(operation, A1, 1300), { ok: false, code: 'LEASE_LOST' }, `${operation} with the epoch 1 handle`);
  }
  assert.deepEqual(call('renew', { lane: 'amber', epoch: 3, nonce: NONCE_B }, 1300), { ok: false, code: 'LEASE_LOST' },
    'the right epoch with the wrong nonce');
  const current = call('renew', { ...A1, epoch: 3 }, 1300);
  assert.equal(current.ok && current.lease.epoch, 3);
});

test('hex literals carry any branch name without ending the statement', () => {
  const { execute, db } = shared();
  const names = ["it's", 'a;b', "x'); DROP TABLE lanes; --", 'ブランチ/名前', 'naïve-🚀', 'back\\slash', '"quoted"', "X'00'", '%_'];
  names.forEach((branch, index) => {
    const holder = { ...HOLDER_A, branch };
    const sql = leaseSql.acquire({ lane: 'amber', nonce: NONCE_A, holder }, String(1000 + index));
    assert.equal(sql.includes(';'), false, branch);
    assert.equal(sql.includes(branch), false, branch);
    const acquired = parseLeaseRows(execute([sql])[0]);
    assert.equal(acquired.holder.branch, branch);
    const reason = `waiting on ${branch}`;
    const held = leaseCall(execute, 'hold', { lane: 'amber', epoch: acquired.epoch, nonce: NONCE_A, seconds: 1, reason }, String(1000 + index));
    assert.equal(held.ok && held.lease.holdReason, reason);
    leaseCall(execute, 'release', { lane: 'amber', epoch: acquired.epoch, nonce: NONCE_A }, String(1000 + index));
  });
  assert.equal(db.prepare('SELECT count(*) AS lanes FROM lanes').get()?.lanes, 1);
});

test('every write refuses secret-like fields and values before a statement exists', () => {
  const secret = rejectsCode('SECRET_LIKE_FIELD');
  assert.throws(() => leaseSql.acquire({ lane: 'amber', nonce: NONCE_A, holder: { ...HOLDER_A, branch: 'ghp_0123456789' } }), secret);
  assert.throws(() => leaseSql.force({ lane: 'amber', actor: { ...ACTOR, hostname: 'xoxb-1-2-3' } }), secret);
  assert.throws(() => leaseSql.hold({ ...A1, seconds: 60, reason: 'xoxb-1-2-3' }), secret);
  assert.throws(() => leaseSql.checkpoint({ ...A1, steps: ['egress'], intent: { slackToken: 'value' } }), secret);
  assert.throws(() => leaseSql.commit({ ...A1, receipt: { nested: [{ note: 'sk-live0123' }] } }), secret);
  assert.throws(() => importLaneSql({ lane: 'amber', registration: { botPassword: 'value' }, actor: ACTOR }), secret);
  assert.throws(() => importLaneSql({ lane: 'amber', registration: {}, receipt: { sessionCookie: 'value' }, actor: ACTOR }), secret);
});

test('a baseline may name credential classes, but only with digests under them', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const baseline = { target: 'amber', credentialFingerprintsByTarget: { amber: { cookie: digest, signing: digest } } };
  const { execute, db } = shared();
  execute([importLaneSql({ lane: 'amber', registration: {}, baseline, actor: ACTOR }, '10')]);
  assert.deepEqual(JSON.parse(String(db.prepare("SELECT baseline FROM lanes WHERE lane = 'amber'").get()?.baseline)), baseline);
  const secret = rejectsCode('SECRET_LIKE_FIELD');
  for (const value of ['plain-cookie-value', 'xoxb-1-2-3', `sha256:${'a'.repeat(63)}`, 7]) {
    assert.throws(() => importLaneSql({
      lane: 'amber', registration: {}, actor: ACTOR,
      baseline: { ...baseline, credentialFingerprintsByTarget: { amber: { cookie: value } } },
    }), secret, String(value));
  }
  for (const fingerprints of [
    { 'xoxb-1-2-3': { cookie: digest } }, { Amber: { cookie: digest } }, { 'not a lane': { cookie: digest } },
    { amber: { ghp_0123456789: digest } }, { amber: { slackToken: digest } }, { amber: digest },
  ]) {
    assert.throws(() => importLaneSql({
      lane: 'amber', registration: {}, actor: ACTOR, baseline: { ...baseline, credentialFingerprintsByTarget: fingerprints },
    }), secret, JSON.stringify(fingerprints));
  }
  assert.throws(() => importLaneSql({ lane: 'amber', registration: {}, baseline: { ...baseline, password: digest }, actor: ACTOR }), secret);
});

test('numbers, names and the clock are validated before they are spliced into a statement', () => {
  const invalid = rejectsCode('INVALID_LANE_ARGUMENT');
  for (const epoch of ['1 OR 1=1', 1.5, -1, Number.NaN, '1', null]) {
    assert.throws(() => leaseSql.renew({ ...A1, epoch }), invalid, String(epoch));
  }
  for (const seconds of ['60', 0, -5, Number.POSITIVE_INFINITY, Number.NaN, 7 * 24 * 60 * 60 + 1]) {
    assert.throws(() => leaseSql.hold({ ...A1, seconds, reason: 'wait' }), invalid, String(seconds));
  }
  for (const now of ['1; DROP TABLE lanes', 'unixepoch()', '1e9', '', 5, "unixepoch('subsec') OR 1"]) {
    assert.throws(() => leaseSql.renew(A1, now), invalid, String(now));
  }
  assert.throws(() => leaseSql.renew({ ...A1, lane: "amber' OR '1'='1" }), invalid);
  assert.throws(() => leaseSql.renew({ ...A1, nonce: "' OR nonce IS NOT NULL --" }), invalid);
  assert.throws(() => leaseSql.checkpoint({ ...A1, steps: ['activation_s) OR 1'], intent: {} }), invalid);
  assert.throws(() => leaseSql.hold({ ...A1, seconds: 60, reason: 'line\nbreak' }), invalid);
  assert.throws(() => leaseSql.acquire({ lane: 'amber', nonce: NONCE_A, holder: { ...HOLDER_A, extra: 'x' } }), invalid);
  assert.throws(() => leaseSql.acquire({ lane: 'amber', nonce: NONCE_A, holder: { ...HOLDER_A, worktree: 'relative' } }), invalid);
  for (const actor of [{ machine: '', hostname: 'desk' }, { ...ACTOR, worktree: '/work/a' }, 'desk', undefined]) {
    assert.throws(() => leaseSql.force({ lane: 'amber', actor }), invalid, JSON.stringify(actor));
    assert.throws(() => importLaneSql({ lane: 'amber', registration: {}, actor }), invalid, JSON.stringify(actor));
  }
  for (const value of [null, 'text', [1]]) {
    assert.throws(() => leaseSql.checkpoint({ ...A1, steps: ['egress'], intent: value }), invalid, `intent ${JSON.stringify(value)}`);
    assert.throws(() => importLaneSql({ lane: 'amber', registration: value, actor: ACTOR }), invalid, `registration ${JSON.stringify(value)}`);
  }
  for (const value of [undefined, 'text', [1]]) {
    assert.throws(() => leaseSql.commit({ ...A1, receipt: value }), invalid, `receipt ${JSON.stringify(value)}`);
  }
  for (const steps of [[], 'egress', ['egress', 'egress'], ['egress', 'build'], undefined]) {
    assert.throws(() => leaseSql.checkpoint({ ...A1, steps, intent: {} }), invalid, `steps ${JSON.stringify(steps)}`);
  }
  assert.throws(() => leaseSql.force({ lane: 'amber', actor: { ...ACTOR, reason: 'line\nbreak' } }), invalid);
  assert.throws(() => leaseSql.restamp({ ...A1, holder: { ...HOLDER_A, extra: 'x' } }), invalid);
  const readiness = { ...ACTOR, lanes: [{ lane: 'amber', grade: 'ready', reasons: [] }] };
  assert.throws(() => readinessSql({ ...readiness, lanes: [{ lane: 'amber', grade: "ready') --", reasons: [] }] }), invalid);
  assert.throws(() => readinessSql({ ...readiness, lanes: [{ lane: "amber'", grade: 'ready', reasons: [] }] }), invalid);
  assert.throws(() => readinessSql({ ...readiness, lanes: [{ lane: 'amber', grade: 'ready', reasons: [5] }] }), invalid);
  assert.throws(() => readinessSql({ ...readiness, lanes: [] }), invalid);
});

test('the clock defaults to the database clock', () => {
  const { execute } = shared();
  const acquired = leaseCall(execute, 'acquire', { lane: 'amber', nonce: NONCE_A, holder: HOLDER_A });
  assert.equal(acquired.ok && Math.abs(acquired.lease.now - Date.now() / 1_000) < 30, true);
  assert.equal(acquired.ok && acquired.lease.expiresAt - acquired.lease.now, 1800);
});

test('row parsers reject a malformed row and tolerate keys a newer checkout added', () => {
  const invalid = rejectsCode('INVALID_LANE_ROW');
  const row = {
    lane: 'amber', epoch: 1, nonce: NONCE_A, holder: JSON.stringify(HOLDER_A), renewed_at: 1000, progress_at: 1000,
    expires_at: 2800, phase: 'idle', intent: null, hold_reason: null, live: 1, now: 1000,
  };
  assert.equal(parseLeaseRows([row]).epoch, 1);
  assert.equal(parseLeaseRows([]), null);
  assert.equal(parseLeaseRows([{ ...row, holder: JSON.stringify({ ...HOLDER_A, runner: 'smoke' }) }]).holder.runner, 'smoke');
  const malformed: Row[] = [
    { ...row, progress_at: undefined }, { ...row, expires_at: null }, { ...row, live: 2 }, { ...row, phase: 'paused' },
    { ...row, epoch: '1' }, { ...row, holder: null }, { ...row, nonce: null }, { ...row, holder: '{' },
    { ...row, holder: JSON.stringify({ ...HOLDER_A, head: undefined }) }, { ...row, intent: '[]' }, { ...row, now: 'soon' },
  ];
  for (const candidate of malformed) assert.throws(() => parseLeaseRows([candidate]), invalid, JSON.stringify(candidate));
  assert.throws(() => parseLeaseRows([row, row]), invalid);
  assert.throws(() => parseLeaseRows(undefined), invalid);
  assert.throws(() => parseLaneStatus([[]]), invalid);
  const statusRow = { ...row, takeable: 0, grace: 60, op: 'acquire', registration: '{"target":"amber"}', baseline: null, receipt: null };
  const logRow = { at: 1000, lane: 'amber', op: 'acquire', epoch: 1, actor: JSON.stringify(HOLDER_A) };
  const readinessRow = { machine: 'sha256:machine-a', hostname: 'desk', lane: 'amber', grade: 'ready', reasons: '[]', age: 12 };
  const parsed = parseLaneStatus([[statusRow], [], [logRow], [readinessRow]]);
  assert.deepEqual(parsed.log, [{ at: 1000, lane: 'amber', operation: 'acquire', epoch: 1, hostname: 'desk' }]);
  assert.deepEqual(parsed.lanes[0].registration, { target: 'amber' });
  assert.deepEqual(parsed.readiness, [{ machine: 'sha256:machine-a', hostname: 'desk', lane: 'amber', grade: 'ready', reasons: [], ageSeconds: 12 }]);
  assert.throws(() => parseLaneStatus([[{ ...statusRow, takeable: undefined }], [], [], []]), invalid);
  assert.throws(() => parseLaneStatus([[{ ...statusRow, registration: '[]' }], [], [], []]), invalid, 'a record is an object');
  assert.throws(() => parseLaneStatus([[{ ...statusRow, receipt: '{' }], [], [], []]), invalid);
  assert.throws(() => parseLaneStatus([[statusRow], [{ key: 'grace_s', value: 'soon' }], [], []]), invalid);
  assert.throws(() => parseLaneStatus([[statusRow], [], [{ ...logRow, epoch: 'one' }], []]), invalid);
  assert.throws(() => parseLaneStatus([[statusRow], [], [], [{ ...readinessRow, grade: 'fine' }]]), invalid);
  assert.throws(() => parseLaneStatus([[statusRow], [], [], [{ ...readinessRow, reasons: '{}' }]]), invalid);
  assert.throws(() => parseLaneStatus([[statusRow], [], []]), invalid);
});

test('the schema is idempotent, and policy comes from meta without a new checkout', () => {
  const { db, execute, acquire, call } = shared();
  db.exec("UPDATE meta SET value = 600 WHERE key = 'idle_ttl_s'");
  execute([...laneSchemaSql(), ...laneTriggerSql()]);
  assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'idle_ttl_s'").get()?.value, 600, 'init keeps a tuned value');
  const tuned = acquire(1000);
  assert.equal(tuned.ok && tuned.lease.expiresAt, 1600);
  db.exec("DELETE FROM meta WHERE key IN ('idle_ttl_s', 'grace_s')");
  const fallback = call('renew', A1, 1100);
  assert.equal(fallback.ok && fallback.lease.expiresAt, 2900, 'a missing row falls back to the default, never to NULL');
  assert.equal(fallback.ok && fallback.lease.live, true);
  assert.throws(() => db.exec("INSERT INTO meta (key, value) VALUES ('grace_s', 'soon')"), /CHECK/u);
  const names = (type: string) => (db.prepare('SELECT name FROM sqlite_master WHERE type = ? ORDER BY name').all(type) as Row[])
    .map((row) => row.name).filter((name) => name !== 'sqlite_sequence');
  assert.deepEqual(names('table'), [...LANE_TABLES]);
  assert.deepEqual(names('trigger'), [...LANE_TRIGGERS]);
});

test('the database logs each transition in the statement that made it, and nothing for a refused one', () => {
  const { acquire, call, log, db } = shared();
  acquire(1000);
  acquire(1001, NONCE_B, HOLDER_B);
  call('renew', A1, 1100);
  call('renew', { ...A1, epoch: 7 }, 1100);
  call('release', A1, 1200);
  assert.deepEqual(log(), ['import@0', 'acquire@1', 'renew@1', 'release@1']);
  const released = db.prepare("SELECT at, holder, actor FROM lease_log WHERE op = 'release'").get();
  assert.equal(released?.at, 1200);
  assert.equal(released?.holder, null);
  assert.deepEqual(JSON.parse(String(released?.actor)), HOLDER_A, 'the log names who released');
});

test('the init probe plans every write statement and changes nothing', () => {
  const { execute, log, db } = shared();
  const probe = laneStatementProbeSql();
  assert.deepEqual(probe.map((sql: string) => / op = '([a-z]+)'/u.exec(sql)?.[1] ?? /INSERT INTO ([a-z]+)/u.exec(sql)?.[1]),
    [...Object.keys(leaseSql), 'import', 'readiness', 'smoke', 'notes', 'notes']);
  // A free row with the probe's own lane name and epoch: a statement that ran would change it.
  execute([importLaneSql({ lane: 'probe', registration: { kept: true }, actor: ACTOR }, '0')]);
  const row = () => JSON.stringify(db.prepare("SELECT * FROM lanes WHERE lane = 'probe'").get());
  const before = row();
  execute(probe);
  assert.equal(row(), before);
  assert.deepEqual(log(), ['import@0', 'import@0']);
  assert.equal(db.prepare('SELECT count(*) AS lines FROM smoke_ledger').get()?.lines, 0);
});

test('import refreshes a free lane, keeps a record it was not given, and never touches a held row', () => {
  const { execute, acquire, call, db } = shared();
  const row = () => db.prepare("SELECT registration, baseline, receipt, nonce FROM lanes WHERE lane = 'amber'").get();
  const digest = `sha256:${'b'.repeat(64)}`;
  const run = (input: object, at: number) => execute([importLaneSql({ lane: 'amber', actor: ACTOR, ...input }, String(at))])[0];
  assert.deepEqual(run({ registration: { workerName: 'one' }, baseline: { manifestDigest: digest }, receipt: { activeVersion: 'v1' } }, 10),
    [{ lane: 'amber', has_baseline: 1, has_receipt: 1 }]);
  assert.deepEqual(run({ registration: { workerName: 'two' } }, 20), [{ lane: 'amber', has_baseline: 1, has_receipt: 1 }]);
  assert.equal(row()?.registration, JSON.stringify({ workerName: 'two' }));
  assert.equal(row()?.receipt, JSON.stringify({ activeVersion: 'v1' }));
  acquire(1000);
  assert.deepEqual(run({ registration: { workerName: 'three' }, receipt: { activeVersion: 'v2' } }, 1001), []);
  assert.equal(row()?.registration, JSON.stringify({ workerName: 'two' }));
  assert.equal(row()?.receipt, JSON.stringify({ activeVersion: 'v1' }));
  assert.equal(row()?.nonce, NONCE_A);
  call('checkpoint', { ...A1, steps: ['activation'], intent: { runId: 'r1' } }, 1100);
  call('release', A1, 1200);
  assert.deepEqual(run({ registration: { workerName: 'four' }, receipt: { activeVersion: 'v3' } }, 2860), [],
    'a released row whose step window is open may still be changing');
  assert.equal(row()?.receipt, JSON.stringify({ activeVersion: 'v1' }));
  assert.deepEqual(run({ registration: { workerName: 'four' }, receipt: { activeVersion: 'v3' } }, 2861),
    [{ lane: 'amber', has_baseline: 1, has_receipt: 1 }], 'the window and its grace ended, so the row is free');
  assert.equal(row()?.receipt, JSON.stringify({ activeVersion: 'v3' }));
});

test('a replacement workspace or D1 never inherits the old deployment or baseline', () => {
  const { execute, db } = shared();
  const original = { workspaceId: 'T1', authDatabaseId: 'db-one' };
  const baseline = { manifestDigest: `sha256:${'a'.repeat(64)}` };
  const receipt = { activeVersion: 'paid-version' };
  for (const change of [{ workspaceId: 'T2' }, { authDatabaseId: 'db-two' }]) {
    execute([importLaneSql({ lane: 'cobalt', registration: original, baseline, receipt, actor: ACTOR }, '10')]);
    execute([importLaneSql({ lane: 'cobalt', registration: { ...original, ...change }, actor: ACTOR }, '20')]);
    const row = db.prepare("SELECT receipt, baseline FROM lanes WHERE lane = 'cobalt'").get();
    assert.equal(row?.receipt, null);
    assert.equal(row?.baseline, null);
  }
});

test('status judges each lane on the database clock and writes nothing', () => {
  const { execute, acquire, call, log } = shared();
  const state = (at: number) => {
    const { lanes } = parseLaneStatus(execute(laneStatusSql(String(at))));
    return { held: lanes[0].lease.nonce !== null, takeable: lanes[0].takeable, live: lanes[0].lease.live };
  };
  assert.deepEqual(state(500), { held: false, takeable: true, live: false });
  acquire(1000);
  assert.deepEqual(state(2860), { held: true, takeable: false, live: false });
  assert.deepEqual(state(2861), { held: true, takeable: true, live: false });
  call('checkpoint', { ...A1, steps: ['activation'], intent: {} }, 2500);
  call('release', A1, 2600);
  assert.deepEqual(state(2700), { held: false, takeable: false, live: true });
  assert.deepEqual(state(3460), { held: false, takeable: false, live: false });
  assert.deepEqual(state(3461), { held: false, takeable: true, live: false });
  const { meta, lanes } = parseLaneStatus(execute(laneStatusSql('3461')));
  assert.equal(meta.idle_ttl_s, 1800);
  assert.deepEqual([lanes[0].registration, lanes[0].baseline, lanes[0].receipt, lanes[0].lastOperation], [{ target: 'amber' }, null, null, 'release']);
  assert.deepEqual(log(), ['import@0', 'acquire@1', 'checkpoint@1', 'release@1']);
});

test('a lost acquire answer: the lane is held only if the row carries this nonce', () => {
  const unavailable = () => Object.assign(new Error('LANE_COORDINATOR_UNAVAILABLE'), { code: 'LANE_COORDINATOR_UNAVAILABLE' });
  const landed = shared();
  let calls = 0;
  const loseFirstAnswer: Execute = (statements) => {
    const rows = landed.execute(statements);
    calls += 1;
    if (calls === 1) throw unavailable();
    return rows;
  };
  const held = acquireLease(loseFirstAnswer, { lane: 'amber', nonce: NONCE_A, holder: HOLDER_A }, '1000');
  assert.equal(held.ok && held.lease.epoch, 1);
  assert.equal(calls, 2);

  const never = shared();
  never.acquire(1000, NONCE_B, HOLDER_B);
  let first = true;
  const failBeforeRunning: Execute = (statements) => {
    if (first) { first = false; throw unavailable(); }
    return never.execute(statements);
  };
  assert.throws(() => acquireLease(failBeforeRunning, { lane: 'amber', nonce: NONCE_A, holder: HOLDER_A }, '1001'),
    rejectsCode('LANE_COORDINATOR_UNAVAILABLE'));
  assert.equal(readLease(never.execute, 'amber', '1002').nonce, NONCE_B);

  let reads = 0;
  const malformed: Execute = () => { reads += 1; return [[{ lane: 'amber' }]]; };
  assert.throws(() => acquireLease(malformed, { lane: 'amber', nonce: NONCE_A, holder: HOLDER_A }, '1000'), rejectsCode('INVALID_LANE_ROW'));
  assert.equal(reads, 1, 'only a lost answer is re-read');
});

function coordinatorHome(context: { after: (fn: () => void) => void }, config: object | null = {
  schemaVersion: 'chickpea-lane-coordinator/v1',
  databaseName: 'lanes-fixture',
  databaseId: '0f0f0f0f-aaaa-4bbb-8ccc-123456789abc',
  accountId: 'feedfacefeedfacefeedfacefeedface',
}) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'chickpea-lane-coordinator-')));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const paths = { config: join(directory, 'lane-coordinator.json'), lock: join(directory, 'lane-coordinator.lock'), statusCache: join(directory, 'status-cache.json') };
  if (config) writeFileSync(paths.config, JSON.stringify(config), { mode: 0o600 });
  return paths;
}

const answered = (...resultSets: Row[][]) => ({
  status: 0, stderr: '', stdout: JSON.stringify(resultSets.map((results) => ({ success: true, results, meta: { changes: results.length } }))),
});

test('the runner sends one remote JSON command to the configured database and returns one row set per statement', (context) => {
  const paths = coordinatorHome(context);
  const calls: { args: string[]; env: Record<string, string>; timeoutMs: number; lockHeld: string }[] = [];
  const coordinator = createLaneCoordinator({
    paths,
    runWrangler: (args: string[], env: Record<string, string>, timeoutMs: number) => {
      calls.push({ args, env, timeoutMs, lockHeld: readFileSync(paths.lock, 'utf8').trim() });
      return answered([{ n: 1 }], []);
    },
  });
  assert.deepEqual(coordinator.execute(['SELECT 1 AS n', 'SELECT 2 WHERE 0']), [[{ n: 1 }], []]);
  assert.deepEqual(calls[0]?.args, ['d1', 'execute', '0f0f0f0f-aaaa-4bbb-8ccc-123456789abc', '--remote', '--json',
    '--command', 'SELECT 1 AS n;\nSELECT 2 WHERE 0']);
  assert.deepEqual(calls[0]?.env, { CLOUDFLARE_ACCOUNT_ID: 'feedfacefeedfacefeedfacefeedface' });
  assert.equal(calls[0]?.timeoutMs, 15_000);
  assert.equal(calls[0]?.lockHeld, String(process.pid), 'the call runs under this process\'s lock');
  assert.equal(existsSync(paths.lock), false, 'and gives the lock back');
});

test('a machine without a coordinator file has no coordinator; an unsafe or foreign file is refused', (context) => {
  assert.equal(createLaneCoordinator({ paths: coordinatorHome(context, null) }), null);
  const invalid = rejectsCode('INVALID_LANE_COORDINATOR');
  const readable = coordinatorHome(context);
  chmodSync(readable.config, 0o644);
  assert.throws(() => createLaneCoordinator({ paths: readable }), invalid);
  const valid = { schemaVersion: 'chickpea-lane-coordinator/v1', databaseName: 'lanes', databaseId: 'database', accountId: 'account' };
  for (const config of [{ ...valid, schemaVersion: 'chickpea-lane-coordinator/v2' }, { ...valid, databaseId: '--local' }, { ...valid, accountId: undefined }, []]) {
    assert.throws(() => createLaneCoordinator({ paths: coordinatorHome(context, config) }), invalid, JSON.stringify(config));
  }
});

test('the coordinator file speaks for the home registry only', (context) => {
  const paths = coordinatorHome(context);
  assert.equal(createLaneCoordinator({ paths, registryRoot: join(tmpdir(), 'fixture-registry') }), null);
  assert.notEqual(createLaneCoordinator({ paths, registryRoot: join(homedir(), '.chickpea', 'environments') }), null);
});

test('a time budget is shared by every call, and a spent budget refuses before Wrangler runs', (context) => {
  const paths = coordinatorHome(context);
  const timeouts: number[] = [];
  let clock = 0;
  context.mock.method(Date, 'now', () => clock);
  const coordinator = createLaneCoordinator({
    paths, budgetMs: 10_000,
    runWrangler: (_args: string[], _env: object, timeoutMs: number) => { timeouts.push(timeoutMs); clock += 6_000; return answered([]); },
  });
  coordinator.execute(['SELECT 1']);
  coordinator.execute(['SELECT 1']);
  assert.deepEqual(timeouts, [10_000, 4_000]);
  assert.throws(() => coordinator.execute(['SELECT 1']),
    (error: unknown) => (error as { code?: unknown; details?: { reason?: unknown } }).code === 'LANE_COORDINATOR_UNAVAILABLE'
      && (error as { details: { reason: unknown } }).details.reason === 'time budget spent');
  assert.equal(timeouts.length, 2);
  assert.equal(existsSync(paths.lock), false);
});

test('a failed call reports why without the database id, the account id, an address or a token', (context) => {
  const paths = coordinatorHome(context, { schemaVersion: 'chickpea-lane-coordinator/v1', databaseId: 'db-0f0f', accountId: 'acct-feed' });
  const failures = [
    { status: 1, stderr: '', stdout: JSON.stringify({ error: { text: 'A request to /accounts/acct-feed/d1/database/db-0f0f/query failed.', notes: [{ text: 'no such table: lanes' }] } }) },
    { status: 1, stdout: '', stderr: 'Not logged in as owner@example.test with Bearer abcdefghijklmnopqrstuvwxyz0123456789 for db-0f0f' },
    { status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync node ETIMEDOUT'), { code: 'ETIMEDOUT' }) },
    answered([{ n: 1 }]),
    { status: 0, stderr: '', stdout: JSON.stringify([{ success: false, results: [] }, { success: true, results: [] }]) },
    { status: 0, stderr: '', stdout: 'not json' },
  ];
  const reasons = failures.map((failure) => {
    const coordinator = createLaneCoordinator({ paths, runWrangler: () => failure });
    try {
      coordinator.execute(['SELECT 1', 'SELECT 2']);
    } catch (error) {
      assert.equal((error as { code?: unknown }).code, 'LANE_COORDINATOR_UNAVAILABLE');
      return String((error as { details: { reason: string } }).details.reason);
    }
    return assert.fail('the call must fail');
  });
  assert.equal(reasons[0], 'A request to /accounts/<account>/d1/database/<database>/query failed. no such table: lanes');
  assert.match(reasons[2] ?? '', /ETIMEDOUT/u);
  for (const reason of reasons) {
    assert.doesNotMatch(reason, /acct-feed|db-0f0f|example\.test|abcdefghijklmnop/u);
  }
  assert.equal(existsSync(paths.lock), false, 'a failed call still gives the lock back');
});

test('a batch never carries a statement that holds a semicolon', (context) => {
  const paths = coordinatorHome(context);
  let calls = 0;
  const coordinator = createLaneCoordinator({ paths, runWrangler: () => { calls += 1; return answered([]); } });
  const invalid = rejectsCode('INVALID_LANE_ARGUMENT');
  assert.throws(() => coordinator.execute(['SELECT 1', laneTriggerSql()[0]]), invalid);
  assert.equal(calls, 0);
  assert.deepEqual(coordinator.execute([laneTriggerSql()[0]]), [[]], 'alone, a trigger body may hold one');
  assert.equal([...laneSchemaSql(), ...laneStatementProbeSql(), ...laneStatusSql()].some((sql: string) => sql.includes(';')), false);
});

test('one Wrangler call at a time per machine: a live lock is waited on, a dead or old one is replaced', (context) => {
  const paths = coordinatorHome(context);
  let calls = 0;
  const coordinator = (runWrangler = () => { calls += 1; return answered([]); }) => createLaneCoordinator({ paths, budgetMs: 80, runWrangler });
  const busy = rejectsCode('LANE_COORDINATOR_BUSY');
  const old = new Date(Date.now() - 10 * 60 * 1_000);

  writeFileSync(paths.lock, `${process.ppid}\n`, { mode: 0o600 });
  const started = Date.now();
  assert.throws(() => coordinator().execute(['SELECT 1']), busy);
  assert.ok(Date.now() - started < 5_000, 'the lock wait ends with the budget');
  assert.equal(calls, 0);
  assert.equal(readFileSync(paths.lock, 'utf8'), `${process.ppid}\n`, 'the other process keeps its lock');

  writeFileSync(paths.lock, '', { mode: 0o600 });
  assert.throws(() => coordinator().execute(['SELECT 1']), busy);
  assert.equal(readFileSync(paths.lock, 'utf8'), '', 'a lock whose owner has not written its pid yet is not taken');

  writeFileSync(paths.lock, `${DEAD_PID}\n`, { mode: 0o600 });
  coordinator().execute(['SELECT 1']);
  assert.equal(calls, 1, 'a lock whose process is gone is replaced');

  writeFileSync(paths.lock, `${process.ppid}\n`, { mode: 0o600 });
  utimesSync(paths.lock, old, old);
  coordinator().execute(['SELECT 1']);
  assert.equal(calls, 2, 'a lock older than any call can run is replaced');
  assert.equal(existsSync(paths.lock), false);

  coordinator(() => { writeFileSync(paths.lock, `${process.ppid}\n`); return answered([]); }).execute(['SELECT 1']);
  assert.equal(readFileSync(paths.lock, 'utf8'), `${process.ppid}\n`, 'a lock that changed owner during the call is left to its owner');
  rmSync(paths.lock);

  mkdirSync(paths.lock);
  utimesSync(paths.lock, old, old);
  assert.throws(() => coordinator().execute(['SELECT 1']), busy, 'a stale lock that cannot be removed still ends the wait');
  assert.equal(calls, 2);
});

test('a nonce names one holding: after a takeover the old holder gets LEASE_LOST, and getting the lane back does not revive its handle', () => {
  const { acquire, call } = shared();
  acquire(1000);
  const byNonce = { lane: 'amber', nonce: NONCE_A };
  assert.equal(call('renew', byNonce, 1100).ok, true, 'the nonce alone matches the holding');
  const taken = acquire(2961, NONCE_B, HOLDER_B);
  assert.equal(taken.ok && taken.lease.epoch, 2);
  for (const operation of ['renew', 'restamp', 'release', 'commit', 'abort']) {
    assert.deepEqual(call(operation, { ...byNonce, receipt: {} }, 3000), { ok: false, code: 'LEASE_LOST' }, operation);
  }
  assert.deepEqual(call('hold', { ...byNonce, seconds: 60, reason: 'wait' }, 3000), { ok: false, code: 'LEASE_LOST' });
  assert.deepEqual(call('checkpoint', { ...byNonce, steps: ['egress'], intent: {} }, 3000), { ok: false, code: 'LEASE_LOST' });
  assert.equal(call('release', { lane: 'amber', nonce: NONCE_B }, 3100).ok, true);
  const again = acquire(3101, '33333333-3333-4333-8333-333333333333');
  assert.equal(again.ok && again.lease.epoch, 3);
  assert.deepEqual(call('renew', byNonce, 3102), { ok: false, code: 'LEASE_LOST' });
  assert.equal(call('renew', { lane: 'amber', nonce: '33333333-3333-4333-8333-333333333333' }, 3102).ok, true);
});

test('one checkpoint can cover several steps: its window is the sum of their meta windows', () => {
  const { acquire, call, db } = shared();
  acquire(1000);
  const whole = call('checkpoint', { ...A1, steps: ['d1_migrations', 'egress', 'activation'], intent: { claimNonce: NONCE_A } }, 2000);
  assert.equal(whole.ok && whole.lease.expiresAt, 2000 + 600 + 300 + 900);
  assert.equal(whole.ok && whole.lease.phase, 'mutating');
  db.exec("UPDATE meta SET value = 60 WHERE key = 'window_egress_s'");
  const tuned = shared();
  tuned.db.exec("UPDATE meta SET value = 60 WHERE key = 'window_egress_s'");
  tuned.acquire(1000);
  const shorter = tuned.call('checkpoint', { ...A1, steps: ['d1_migrations', 'egress', 'activation'], intent: {} }, 2000);
  assert.equal(shorter.ok && shorter.lease.expiresAt, 2000 + 600 + 60 + 900, 'policy changes without a new checkout');
});

test('an open window blocks a takeover until it ends plus grace, whatever the idle expiry was', () => {
  const { acquire, call } = shared();
  acquire(1000);
  call('checkpoint', { ...A1, steps: ['d1_migrations', 'egress', 'activation'], intent: {} }, 2700);
  assert.deepEqual(acquire(2861, NONCE_B, HOLDER_B), { ok: false, code: 'HELD' }, 'past the idle expiry of 2800 plus grace');
  assert.deepEqual(acquire(4560, NONCE_B, HOLDER_B), { ok: false, code: 'HELD' }, 'the window ends at 4500, and grace at 4560');
  assert.equal(acquire(4560.001, NONCE_B, HOLDER_B).ok, true);
});

test('abort closes the window once the steps have exited: the lane returns to idle and the intent stays', () => {
  const { acquire, call, log } = shared();
  acquire(1000);
  call('checkpoint', { ...A1, steps: ['activation'], intent: { claimNonce: NONCE_A } }, 2000);
  const aborted = call('abort', A1, 2100);
  assert.equal(aborted.ok && aborted.lease.phase, 'idle');
  assert.deepEqual(aborted.ok && aborted.lease.intent, { claimNonce: NONCE_A });
  assert.equal(aborted.ok && aborted.lease.expiresAt, 3900, 'an abort is a renewal and never shortens the expiry');
  assert.equal(call('force', { lane: 'amber', actor: ACTOR }, 2200).ok, true, 'a force no longer finds a window');
  assert.deepEqual(log().slice(-3), ['checkpoint@1', 'abort@1', 'force@2']);
});

test('a commit without a receipt settles the intent and keeps the stored receipt', () => {
  const { acquire, call, db } = shared();
  const receipt = () => db.prepare("SELECT receipt FROM lanes WHERE lane = 'amber'").get()?.receipt;
  acquire(1000);
  call('checkpoint', { ...A1, steps: ['activation'], intent: { claimNonce: NONCE_A } }, 1100);
  call('commit', { ...A1, receipt: { activeVersion: 'v1' } }, 1200);
  call('checkpoint', { ...A1, steps: ['activation'], intent: { claimNonce: NONCE_A } }, 1300);
  const settled = call('commit', { ...A1, receipt: null }, 1400);
  assert.equal(settled.ok && settled.lease.phase, 'idle');
  assert.equal(settled.ok && settled.lease.intent, null);
  assert.equal(receipt(), JSON.stringify({ activeVersion: 'v1' }));
});

test('restamp can move the row to the worktree\'s new branch and HEAD', () => {
  const { acquire, call } = shared();
  acquire(1000);
  const moved = call('restamp', { ...A1, holder: { ...HOLDER_A, branch: 'fix/other', head: 'fed9876' } }, 1500);
  assert.deepEqual(moved.ok && [moved.lease.holder.branch, moved.lease.holder.head, moved.lease.progressAt], ['fix/other', 'fed9876', 1500]);
  const kept = call('restamp', A1, 1600);
  assert.equal(kept.ok && kept.lease.holder.branch, 'fix/other', 'without a holder the row keeps the one it has');
});

test('a forced release records who evicted the holder and why', () => {
  const { acquire, call, db } = shared();
  acquire(1000);
  assert.equal(call('force', { lane: 'amber', actor: { ...ACTOR, reason: 'machine lost' } }, 1100).ok, true);
  const entry = db.prepare("SELECT actor FROM lease_log WHERE op = 'force'").get();
  assert.deepEqual(JSON.parse(String(entry?.actor)), { ...ACTOR, reason: 'machine lost' });
});

test('readiness appends one verdict per lane, and status reads each machine\'s latest', () => {
  const { execute } = shared();
  const other = { machine: 'sha256:machine-b', hostname: 'lap' };
  execute([readinessSql({ ...ACTOR, lanes: [{ lane: 'amber', grade: 'unusable', reasons: ['Slack is signed out'] }] }, '100')]);
  execute([readinessSql({ ...ACTOR, lanes: [{ lane: 'amber', grade: 'ready', reasons: [] }, { lane: 'cobalt', grade: 'verify-only', reasons: ['no Docker'] }] }, '200')]);
  execute([readinessSql({ ...other, lanes: [{ lane: 'amber', grade: 'ready', reasons: [] }] }, '250')]);
  const { readiness } = parseLaneStatus(execute(laneStatusSql('300')));
  assert.deepEqual(readiness, [
    { machine: 'sha256:machine-a', hostname: 'desk', lane: 'amber', grade: 'ready', reasons: [], ageSeconds: 100 },
    { machine: 'sha256:machine-b', hostname: 'lap', lane: 'amber', grade: 'ready', reasons: [], ageSeconds: 50 },
    { machine: 'sha256:machine-a', hostname: 'desk', lane: 'cobalt', grade: 'verify-only', reasons: ['no Docker'], ageSeconds: 100 },
  ]);
});

test('two machines that acquire one lane through one database: exactly one wins each round', (context) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'chickpea-lease-contention-')));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'lanes.sqlite');
  const machine = (name: string) => {
    const home = join(directory, name);
    mkdirSync(home);
    const paths = { config: join(home, 'lane-coordinator.json'), lock: join(home, 'lane-coordinator.lock'), statusCache: join(home, 'status.json') };
    writeFileSync(paths.config, JSON.stringify({ schemaVersion: 'chickpea-lane-coordinator/v1', databaseId: 'database-fixture', accountId: 'account-fixture' }), { mode: 0o600 });
    const db = new DatabaseSync(file);
    return createLaneCoordinator({
      paths,
      runWrangler: (args: string[]) => ({
        status: 0, stderr: '',
        stdout: JSON.stringify(String(args[args.indexOf('--command') + 1]).split(';\n').map((sql) => ({ success: true, results: db.prepare(sql).all() }))),
      }),
    });
  };
  const desk = machine('desk');
  const lap = machine('lap');
  desk.execute(laneSchemaSql());
  for (const trigger of laneTriggerSql()) desk.execute([trigger]);
  desk.execute([importLaneSql({ lane: 'amber', registration: { target: 'amber' }, actor: ACTOR })]);
  const wins = { desk: 0, lap: 0 };
  for (let round = 1; round <= 8; round += 1) {
    const contenders = [
      { name: 'desk' as const, coordinator: desk, holder: HOLDER_A, nonce: `aaaaaaaa-aaaa-4aaa-8aaa-${String(round).padStart(12, '0')}` },
      { name: 'lap' as const, coordinator: lap, holder: HOLDER_B, nonce: `bbbbbbbb-bbbb-4bbb-8bbb-${String(round).padStart(12, '0')}` },
    ];
    if (round % 2 === 0) contenders.reverse();
    const results = contenders.map(({ coordinator, holder, nonce }) => acquireLease(coordinator.execute, { lane: 'amber', nonce, holder }));
    assert.deepEqual(results.map((result) => result.ok), [true, false], `round ${round}`);
    assert.equal(results[0].ok && results[0].lease.epoch, round, 'the epoch rises by one per round');
    assert.equal(results[1].ok === false && results[1].code, 'HELD');
    const [winner, loser] = contenders;
    wins[winner!.name] += 1;
    assert.equal(readLease(loser!.coordinator.execute, 'amber').nonce, winner!.nonce, 'the loser reads the winner in the row');
    assert.equal(leaseCall(winner!.coordinator.execute, 'release', { lane: 'amber', nonce: winner!.nonce }).ok, true);
  }
  assert.deepEqual(wins, { desk: 4, lap: 4 });
});

test('a force can name the holding it means to end, and then ends no other', () => {
  const { acquire, call } = shared();
  acquire(1000);
  assert.equal(acquire(2961, NONCE_B, HOLDER_B).ok, true);
  assert.deepEqual(call('force', { lane: 'amber', nonce: NONCE_A, actor: ACTOR }, 3000), { ok: false, code: 'LEASE_LOST' }, 'the holding it judged is gone');
  assert.equal(call('renew', { lane: 'amber', nonce: NONCE_B }, 3001).ok, true, 'the new holder keeps the lane');
  assert.equal(call('force', { lane: 'amber', nonce: NONCE_B, actor: ACTOR }, 3002).ok, true);
  assert.throws(() => leaseSql.force({ lane: 'amber', nonce: "' OR 1=1 --", actor: ACTOR }), rejectsCode('INVALID_LANE_ARGUMENT'));
});

test('text read back from a row is one printable line', () => {
  const row = {
    lane: 'amber', epoch: 1, nonce: NONCE_A, holder: JSON.stringify(HOLDER_A), renewed_at: 1000, progress_at: 1000,
    expires_at: 2800, phase: 'idle', intent: null, hold_reason: 'wait\u001b[2J\nnext line\u009b', live: 1, now: 1000,
  };
  assert.equal(parseLeaseRows([row]).holdReason, 'wait [2J next line ');
  const readiness = { machine: 'sha256:machine-a', hostname: 'desk', lane: 'amber', grade: 'unusable', reasons: JSON.stringify(['a\u0007b', 'x'.repeat(600)]), age: 1 };
  const parsed = parseLaneStatus([[], [], [], [readiness]]).readiness[0];
  assert.deepEqual([parsed.reasons[0], parsed.reasons[1].length], ['a b', 512]);
});

test('lane notes round trip through the row: the holder writes them by its nonce, a forced write needs a reason, and neither moves the lease', () => {
  const { execute, acquire, log, db } = shared();
  acquire(1000);
  const notes = () => parseLaneNotes(execute([laneNotesReadSql()])[0]);
  const lease = () => JSON.stringify(db.prepare('SELECT epoch, nonce, holder, renewed_at, progress_at, expires_at, phase FROM lanes').get());
  const held = lease();
  assert.deepEqual(notes(), [{ lane: 'amber', notes: null }]);

  const written = 'GitHub App: installed 2026-12-01.\n\tIt\'s on; DROP TABLE lanes; -- "q" ☃\n\n## Chrome\nSigned in.';
  assert.deepEqual(execute([laneNotesSql({ lane: 'amber', notes: written, nonce: NONCE_A }, '1001')]), [[{ lane: 'amber' }]]);
  assert.deepEqual(notes(), [{ lane: 'amber', notes: written }]);
  assert.deepEqual(execute([laneNotesSql({ lane: 'amber', notes: 'from a worktree that lost the lane', nonce: NONCE_B }, '1002')]), [[]]);
  assert.deepEqual(notes(), [{ lane: 'amber', notes: written }], 'another nonce writes nothing');

  assert.throws(() => laneNotesSql({ lane: 'amber', notes: 'forced', actor: ACTOR }), rejectsCode('INVALID_LANE_ARGUMENT'), 'a forced write names its reason');
  const forcedBy = { machine: 'sha256:machine-b', hostname: 'lap', reason: 'the holder is asleep' };
  assert.deepEqual(execute([laneNotesSql({ lane: 'amber', notes: 'forced', actor: forcedBy }, '1003')]), [[{ lane: 'amber' }]]);
  assert.deepEqual(notes(), [{ lane: 'amber', notes: 'forced' }]);
  assert.equal(lease(), held, 'notes are not lane work: they renew nothing and release nothing');
  assert.deepEqual(log(), ['import@0', 'acquire@1', 'notes@1', 'notes@1']);
  assert.deepEqual((db.prepare("SELECT actor FROM lease_log WHERE op = 'notes' ORDER BY id").all() as Row[]).map((row) => JSON.parse(String(row.actor))),
    [HOLDER_A, forcedBy], 'the log names the holder, then who forced the write and why');

  execute([laneNotesSql({ lane: 'amber', notes: null, nonce: NONCE_A }, '1004')]);
  assert.deepEqual(notes(), [{ lane: 'amber', notes: null }], 'null clears them');
  assert.equal(db.prepare('SELECT count(*) AS lanes FROM lanes').get()?.lanes, 1, 'the statement text of the notes ran nothing');
});

test('lane notes are screened before a statement exists: a token, an address, a control character and a novel are refused', () => {
  for (const notes of ['bot token xoxb-1234567890-abcdefghij', 'signed in as owner@example.com', 'bell \u0007', 'escape \u001b[2J', '', '   ', 7, 'x'.repeat(16 * 1024 + 1)]) {
    assert.throws(() => laneNotesSql({ lane: 'amber', notes, nonce: NONCE_A }),
      (error: unknown) => ['SECRET_LIKE_FIELD', 'INVALID_LANE_ARGUMENT'].includes((error as { code: string }).code), JSON.stringify(notes).slice(0, 40));
  }
  assert.throws(() => laneNotesSql({ lane: 'amber', notes: 'fine', actor: { ...ACTOR, reason: 'see xoxb-1234567890-abcdefghij' } }), rejectsCode('SECRET_LIKE_FIELD'));
  assert.throws(() => parseLaneNotes([{ lane: 'Not A Lane', notes: null }]), rejectsCode('INVALID_LANE_ROW'));
  assert.deepEqual(parseLaneNotes([{ lane: 'amber', notes: 7 }, { lane: 'cobalt', notes: ' ' }]), [{ lane: 'amber', notes: null }, { lane: 'cobalt', notes: null }]);
});
