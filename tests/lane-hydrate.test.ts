import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { adoptEnvironmentLease, projectEnvironmentLeases, readEnvironmentRegistry, stableEnvironmentJson } from '../scripts/lib/environment-registry.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { hydrateLane, resolveLaneState } from '../scripts/lib/lane-hydrate.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { importLaneSql, laneSchemaSql, laneTriggerSql, leaseCall, leaseSql } from '../scripts/lib/lane-lease.mjs';
// @ts-expect-error Executable JavaScript modules intentionally have no declarations.
import { readLaneTable } from '../scripts/lib/lane-projection.mjs';
import { baseline, fixture, localContract } from './environment-preflight.fixture.ts';

type Row = Record<string, unknown>;

const SCHEMA = 'd1:0002_mcp_oauth;do:v9';
const NEXT_SCHEMA = 'd1:0003_reviewed;do:v9';
const NONCE = '11111111-1111-4111-8111-111111111111';
const OLD_NONCE = '22222222-2222-4222-8222-222222222222';
const REVISION = 'abc1234abc1234abc1234abc1234abc1234abc123';
const NEW_REVISION = 'def5678def5678def5678def5678def5678def567';
const ISSUED_AT = '2026-09-02T08:00:00.000Z';
const digest = (value: unknown) => `sha256:${createHash('sha256').update(stableEnvironmentJson(value)).digest('hex')}`;

const registration = {
  target: 'amber', role: 'branch', transport: 'gateway', workerName: 'chickpea-amber-live', authDatabaseBinding: 'AUTH_DB',
  authDatabaseName: 'chickpea-auth-db-amber-live', authDatabaseId: 'd1-amber', workspaceId: 'T_AMBER', workspaceLabel: 'amber workspace',
  slackAppId: 'A_AMBER', slackAppLabel: 'amber app', botUserId: 'U_AMBER_BOT', providerProjectId: 'provider-amber',
  providerAuthConfigId: 'provider-read-amber', timezone: 'America/Los_Angeles', bindingIdentities: { AUTH_DB: 'd1-amber', TAG_STATE: 'tag-amber' },
  schemaGeneration: SCHEMA, servingVersion: 'version-registered', sourceRevision: REVISION, sourceDirty: false, reachable: true,
  identityMatches: true, computerUseSurfaces: { bridgeAvailable: true, windowCaptureAvailable: true, slackVisible: true, adminVisible: true },
  missingActorAliases: [],
};

function deployed(input: { sourceRevision?: string; claimNonce?: string; activeVersion?: string; schemaGeneration?: string } = {}) {
  const laneBaseline = baseline();
  const stamp = {
    target: 'amber', sourceRevision: input.sourceRevision ?? REVISION, sourceDirty: false, claimNonce: input.claimNonce ?? OLD_NONCE,
    registryRevision: 7, schemaGeneration: input.schemaGeneration ?? SCHEMA, workerName: registration.workerName,
    authDatabaseId: registration.authDatabaseId, tagStateId: 'tag-amber', slackTeamId: 'T_AMBER', slackAppId: 'A_AMBER',
    slackBotUserId: 'U_AMBER_BOT', manifestDigest: laneBaseline.manifestDigest, setupContractDigest: laneBaseline.setupContractDigest,
    baselineDigest: digest(laneBaseline),
  };
  const activeVersion = input.activeVersion ?? 'version-one';
  const unsigned = {
    schemaVersion: 'chickpea-environment-deploy-receipt/v1', ...stamp, authDatabaseBinding: 'AUTH_DB', transport: 'gateway',
    activeVersion, setupFlowUnprovenSince: null, issuedAt: '2026-09-01T12:00:00.000Z',
  };
  return { stamp, receipt: { ...unsigned, receiptDigest: digest(unsigned) }, live: { activeVersion, schemaGeneration: stamp.schemaGeneration, stampedMetadata: stamp } };
}

const resolve = (input: Row) => resolveLaneState({
  lane: 'amber', registration, receipt: null, intent: null, issuedAt: ISSUED_AT, schemaHistory: () => localContract().schemaHistory, ...input,
});

test('live equals the last receipt: the receipt is used as it is', () => {
  const one = deployed();
  const state = resolve({ receipt: one.receipt, live: one.live });
  assert.deepEqual([state.resolution, state.settle, state.unrecordedDeploy, state.schemaAhead], ['receipt', false, false, false]);
  assert.equal(state.receipt, one.receipt);
  assert.deepEqual([state.registration.servingVersion, state.registration.sourceRevision, state.registration.schemaGeneration],
    ['version-one', REVISION, SCHEMA]);
  const stale = resolve({ receipt: one.receipt, live: one.live, intent: { claimNonce: NONCE, priorServingVersion: 'version-one' } });
  assert.deepEqual([stale.resolution, stale.settle], ['receipt', true]);
});

test('an open intent whose nonce is in the live stamp: the deploy activated, and its receipt is rebuilt from the stamp', () => {
  const one = deployed();
  const two = deployed({ sourceRevision: NEW_REVISION, claimNonce: NONCE, activeVersion: 'version-two' });
  const intent = {
    claimNonce: NONCE, sourceRevision: NEW_REVISION, schemaGeneration: SCHEMA, priorServingVersion: 'version-one',
    priorSchemaGeneration: SCHEMA, setupFlowUnprovenSince: null,
    installContractDigest: `sha256:${'a'.repeat(64)}`, setupFlowDigest: `sha256:${'c'.repeat(64)}`,
  };
  const state = resolve({ receipt: one.receipt, intent, live: two.live });
  assert.deepEqual([state.resolution, state.settle, state.unrecordedDeploy], ['activated', true, false]);
  const { receiptDigest, issuedAt, ...rebuilt } = state.receipt;
  const { receiptDigest: _digest, issuedAt: _issuedAt, ...committed } = two.receipt;
  assert.deepEqual(rebuilt, { ...committed, installContractDigest: intent.installContractDigest, setupFlowDigest: intent.setupFlowDigest },
    'what the dead holder would have committed, with the setup facts its intent recorded');
  assert.equal(issuedAt, ISSUED_AT);
  assert.equal(receiptDigest, digest({ ...rebuilt, issuedAt }), 'signed as a recorded receipt is');
  assert.deepEqual([state.registration.servingVersion, state.registration.sourceRevision], ['version-two', NEW_REVISION]);
  assert.equal(resolve({ receipt: one.receipt, live: two.live, intent: { ...intent, setupFlowUnprovenSince: NEW_REVISION } }).receipt.setupFlowUnprovenSince, NEW_REVISION);
});

test('live equals the intent\'s prior version: the deploy never activated', () => {
  const one = deployed();
  // One lease nonce stamps every deploy of a holding. A second deploy that never went live shares it with the first.
  const sameHolding = { claimNonce: OLD_NONCE, priorServingVersion: 'version-one', installContractDigest: `sha256:${'a'.repeat(64)}`, setupFlowDigest: `sha256:${'c'.repeat(64)}` };
  const never = resolve({ intent: sameHolding, live: one.live });
  assert.deepEqual([never.resolution, never.receipt.installContractDigest], ['not_activated', undefined],
    'the rebuilt receipt carries nothing from the deploy that never ran');
  const intent = { claimNonce: NONCE, priorServingVersion: 'version-one', priorSchemaGeneration: SCHEMA, schemaGeneration: SCHEMA };
  const state = resolve({ intent, live: one.live });
  assert.deepEqual([state.resolution, state.settle, state.unrecordedDeploy, state.registration.servingVersion], ['not_activated', true, false, 'version-one']);
  assert.equal(state.receipt.claimNonce, OLD_NONCE, 'the receipt names the deploy that is live, not the one that never was');
  const unstamped = { activeVersion: 'version-registered', schemaGeneration: SCHEMA, stampedMetadata: null, textBindings: { CHICKPEA_ENV_TARGET: 'amber' } };
  assert.deepEqual(resolve({ live: unstamped }).resolution, 'registered');
  const settled = resolve({ live: unstamped, intent: { ...intent, priorServingVersion: 'version-registered' } });
  assert.deepEqual([settled.resolution, settled.settle, settled.receipt], ['not_activated', true, null]);
  // An unstamped Worker follows the same schema rule: one recorded D1 step ahead, or a mismatch.
  assert.equal(resolve({ live: { ...unstamped, schemaGeneration: NEXT_SCHEMA } }).registration.schemaGeneration, NEXT_SCHEMA);
  assert.equal(resolve({ live: { ...unstamped, schemaGeneration: 'd1:0009_unknown;do:v9' } }).resolution, 'identity_mismatch');
  assert.equal(resolve({ live: { ...unstamped, schemaGeneration: 'd1:0002_mcp_oauth;do:v10' } }).resolution, 'identity_mismatch');
});

test('D1 one recorded step ahead of the serving Worker: the live generation is adopted', () => {
  const one = deployed();
  const ahead = { ...one.live, schemaGeneration: NEXT_SCHEMA };
  const byIntent = resolve({
    receipt: one.receipt, live: ahead, schemaHistory: undefined,
    intent: { claimNonce: NONCE, priorServingVersion: 'version-one', priorSchemaGeneration: SCHEMA, schemaGeneration: NEXT_SCHEMA },
  });
  assert.deepEqual([byIntent.resolution, byIntent.schemaAhead, byIntent.registration.schemaGeneration, byIntent.registration.servingVersion],
    ['receipt', true, NEXT_SCHEMA, 'version-one'], 'the dead deploy recorded the step in the row');
  const byHistory = resolve({ receipt: one.receipt, live: ahead });
  assert.deepEqual([byHistory.schemaAhead, byHistory.registration.schemaGeneration], [true, NEXT_SCHEMA], 'this checkout records the step');
  assert.equal(byHistory.receipt.schemaGeneration, SCHEMA, 'the receipt still names what the Worker was deployed with');
  for (const [name, live] of [
    ['the Durable Object generation differs', { ...one.live, schemaGeneration: 'd1:0003_reviewed;do:v10' }],
    ['behind', { ...one.live, schemaGeneration: 'd1:0001_old;do:v9' }],
    ['unknown', { ...one.live, schemaGeneration: 'd1:0009_unknown;do:v9' }],
  ] as const) {
    assert.equal(resolve({ receipt: one.receipt, live }).resolution, 'identity_mismatch', name);
  }
  assert.equal(resolve({ receipt: one.receipt, live: ahead, schemaHistory: undefined }).resolution, 'identity_mismatch', 'nothing records the step');
});

test('a complete stamp that matches the registration and that nothing recorded: adopted and flagged', () => {
  const one = deployed();
  const late = deployed({ sourceRevision: NEW_REVISION, claimNonce: '33333333-3333-4333-8333-333333333333', activeVersion: 'version-late' });
  const state = resolve({ receipt: one.receipt, live: late.live });
  assert.deepEqual([state.resolution, state.unrecordedDeploy, state.settle], ['unrecorded', true, true]);
  assert.deepEqual([state.registration.servingVersion, state.registration.sourceRevision], ['version-late', NEW_REVISION]);
  assert.equal(state.receipt.setupFlowUnprovenSince, NEW_REVISION, 'nobody recorded that its setup flow was proven');
  assert.equal(resolve({ receipt: one.receipt, live: late.live, intent: { claimNonce: NONCE, priorServingVersion: 'version-one' } }).resolution, 'unrecorded');
});

test('anything else is an identity mismatch: a forged receipt, a stamp for other resources, or no stamp', () => {
  const one = deployed();
  const forged = { ...one.receipt, activeVersion: 'version-forged' };
  assert.notEqual(resolve({ receipt: forged, live: one.live }).receipt.activeVersion, 'version-forged');
  const lying = { ...one.receipt, sourceRevision: NEW_REVISION };
  const replaced = resolve({ receipt: lying, live: one.live });
  assert.deepEqual([replaced.resolution, replaced.receipt.sourceRevision, replaced.registration.sourceRevision], ['unrecorded', REVISION, REVISION]);
  for (const [field, value] of [['target', 'cobalt'], ['workerName', 'chickpea-cobalt-live'], ['authDatabaseId', 'd1-cobalt'],
    ['tagStateId', 'tag-cobalt'], ['slackTeamId', 'T_COBALT'], ['slackAppId', 'A_COBALT'], ['slackBotUserId', 'U_COBALT_BOT']] as const) {
    const live = { ...one.live, stampedMetadata: { ...one.stamp, [field]: value } };
    assert.equal(resolve({ receipt: one.receipt, live }).resolution, 'identity_mismatch', field);
  }
  const unstamped = { activeVersion: 'version-registered', schemaGeneration: SCHEMA, stampedMetadata: null, textBindings: { CHICKPEA_ENV_TARGET: 'amber' } };
  assert.equal(resolve({ live: unstamped }).resolution, 'registered');
  assert.equal(resolve({ receipt: one.receipt, live: unstamped }).resolution, 'identity_mismatch', 'a receipt exists, so a stamp must too');
  assert.equal(resolve({ live: { ...unstamped, activeVersion: 'version-other' } }).resolution, 'identity_mismatch');
  // An unstamped Worker must still say which lane it is, or any Worker in the account could be adopted.
  assert.equal(resolve({ live: { ...unstamped, textBindings: {} } }).resolution, 'identity_mismatch');
  assert.equal(resolve({ live: { ...unstamped, textBindings: { CHICKPEA_ENV_TARGET: 'cobalt' } } }).resolution, 'identity_mismatch');
});

function held(context: { after: (fn: () => void) => void }) {
  const f = fixture();
  context.after(() => rmSync(f.parent, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  const coordinator = { execute: (statements: string[]) => statements.map((sql) => db.prepare(sql).all().map((row) => ({ ...row }))) };
  coordinator.execute([...laneSchemaSql(), ...laneTriggerSql()]);
  const actor = { machine: 'host-fixture', hostname: 'desk' };
  for (const record of f.records) {
    const { evidenceRoot: _evidenceRoot, ...portable } = record;
    coordinator.execute([importLaneSql({ lane: record.target, registration: portable, baseline: record.target === 'amber' ? baseline() : null, actor })]);
  }
  const portable = (record: (typeof f.records)[number]) => Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'evidenceRoot'));
  projectEnvironmentLeases(f.records.map((record) => ({ target: record.target, registration: portable(record), heldNonce: null })), { ...f.options, convert: true });
  const holder = { ...actor, worktree: f.worktree, branch: 'feature/preflight', head: f.revision };
  const acquired = leaseCall(coordinator.execute, 'acquire', { lane: 'amber', nonce: NONCE, holder });
  assert.equal(acquired.ok, true);
  const options = { root: f.root, hostFingerprint: 'host-fixture', worktreePath: f.worktree };
  const hydrate = (live: Row, extra: object = {}) => {
    const row = readLaneTable(coordinator).lanes.find((entry: { lease: { lane: string } }) => entry.lease.lane === 'amber');
    return hydrateLane(coordinator, row, row.lease, { ...options, observeLaneWorker: async () => live, ...extra });
  };
  return { ...f, db, coordinator, options, hydrate, evidenceRoot: f.records[0]!.evidenceRoot };
}

test('hydrate settles an activated intent in the row, so the next holder finds a receipt and no intent', async (context) => {
  const w = held(context);
  const two = deployed({ sourceRevision: w.revision, claimNonce: OLD_NONCE, activeVersion: 'version-two' });
  w.db.prepare("UPDATE lanes SET intent = ?, phase = 'mutating' WHERE lane = 'amber'")
    .run(JSON.stringify({ claimNonce: OLD_NONCE, priorServingVersion: 'version-amber', setupFlowUnprovenSince: null }));
  const result = await w.hydrate(two.live);
  assert.deepEqual([result.resolution, result.servingVersion, result.unrecordedDeploy], ['activated', 'version-two', false]);
  const row = w.db.prepare("SELECT receipt, intent, phase, op, nonce FROM lanes WHERE lane = 'amber'").get() as Row;
  assert.deepEqual([row.intent, row.phase, row.op, row.nonce], [null, 'idle', 'commit', NONCE]);
  const local = JSON.parse(readFileSync(join(w.evidenceRoot, 'deploy-receipt.json'), 'utf8'));
  assert.deepEqual(JSON.parse(String(row.receipt)), local, 'the row and this machine hold the same rebuilt receipt');
  assert.equal(local.activeVersion, 'version-two');
  const record = readEnvironmentRegistry(w.options).targets.amber;
  assert.deepEqual([record.servingVersion, record.claim.leaseNonce, record.claim.canonicalWorktreePath], ['version-two', NONCE, w.worktree]);

  const revision = readEnvironmentRegistry(w.options).revision;
  const again = await w.hydrate(two.live);
  assert.equal(again.resolution, 'receipt');
  assert.equal(readEnvironmentRegistry(w.options).revision, revision);
  assert.deepEqual(JSON.parse(readFileSync(join(w.evidenceRoot, 'deploy-receipt.json'), 'utf8')), local);
});

test('hydrate sets aside what an earlier holding left in the evidence root, and stops for a lock whose owner still runs', async (context) => {
  const w = held(context);
  const live = { activeVersion: 'version-amber', schemaGeneration: SCHEMA, stampedMetadata: null, textBindings: { CHICKPEA_ENV_TARGET: 'amber' } };
  const leftover = { 'deploy-intent.json': { claimNonce: OLD_NONCE, runId: 'environment-deploy-amber-old' }, 'deploy-prior-state.json': { old: true },
    'schema-advancement-intent.json': { claimNonce: OLD_NONCE } };
  for (const [name, value] of Object.entries(leftover)) writeFileSync(join(w.evidenceRoot, name), `${JSON.stringify(value)}\n`, { mode: 0o600 });
  const lock = { runId: 'environment-deploy-amber-old', pid: process.pid, host: 'desk', startedAt: '2026-09-01T12:00:00.000Z' };
  writeFileSync(join(w.evidenceRoot, 'target.lock'), `${JSON.stringify(lock)}\n`, { mode: 0o600 });
  await assert.rejects(w.hydrate(live, { lockHost: 'desk', isPidActive: () => true }), (error: { code?: string }) => error.code === 'TARGET_MUTATION_LOCKED');
  assert.equal(existsSync(join(w.evidenceRoot, 'deploy-intent.json')), true, 'nothing moved while the owner runs');

  const result = await w.hydrate(live, { lockHost: 'desk', isPidActive: () => false });
  assert.deepEqual(result.retired.sort(), ['deploy-intent.json', 'deploy-prior-state.json', 'schema-advancement-intent.json', 'target.lock']);
  for (const name of result.retired) assert.equal(existsSync(join(w.evidenceRoot, name)), false, name);
  const aside = join(w.evidenceRoot, 'superseded');
  assert.equal(existsSync(aside), true, 'set aside, not deleted');

  mkdirSync(w.evidenceRoot, { recursive: true });
  writeFileSync(join(w.evidenceRoot, 'schema-advancement-intent.json'), `${JSON.stringify({ claimNonce: NONCE })}\n`, { mode: 0o600 });
  assert.deepEqual((await w.hydrate(live)).retired, []);
  assert.equal(existsSync(join(w.evidenceRoot, 'schema-advancement-intent.json')), true);
});

test('hydrate reports an identity mismatch and writes nothing', async (context) => {
  const w = held(context);
  const revision = readEnvironmentRegistry(w.options).revision;
  await assert.rejects(w.hydrate({ activeVersion: 'version-unknown', schemaGeneration: SCHEMA, stampedMetadata: null, textBindings: { CHICKPEA_ENV_TARGET: 'amber' } }),
    (error: { code?: string; details?: Row }) => error.code === 'LANE_IDENTITY_MISMATCH' && error.details?.lane === 'amber');
  // An intent in the row that cannot make a valid receipt is refused the same way, not passed on as a crash.
  const two = deployed({ sourceRevision: w.revision, claimNonce: OLD_NONCE, activeVersion: 'version-two' });
  w.db.prepare("UPDATE lanes SET intent = ? WHERE lane = 'amber'")
    .run(JSON.stringify({ claimNonce: OLD_NONCE, installContractDigest: 'not a digest', setupFlowDigest: 'not a digest' }));
  await assert.rejects(w.hydrate(two.live), (error: { code?: string; details?: Row }) =>
    error.code === 'LANE_IDENTITY_MISMATCH' && error.details?.reason === 'INVALID_DEPLOY_RECEIPT');
  assert.equal(readEnvironmentRegistry(w.options).revision, revision);
  assert.equal(existsSync(join(w.worktree, '.chickpea-environment')), false);
  assert.equal(existsSync(join(w.evidenceRoot, 'deploy-receipt.json')), false);
});

test('the local registry still allows one lane per worktree, whatever the table says', async (context) => {
  const w = held(context);
  await w.hydrate({ activeVersion: 'version-amber', schemaGeneration: SCHEMA, stampedMetadata: null, textBindings: { CHICKPEA_ENV_TARGET: 'amber' } });
  const { evidenceRoot: _evidenceRoot, ...cobalt } = w.records[1]!;
  assert.throws(() => adoptEnvironmentLease('cobalt', { leaseNonce: OLD_NONCE, registration: cobalt }, w.options),
    (error: { code?: string; details?: Row }) => error.code === 'WORKTREE_ALREADY_CLAIMED');
  assert.equal(readEnvironmentRegistry(w.options).targets.cobalt.claim.branch, 'shared-lane-lease');
});

test('a row is validated before this machine acts on it: a registration that fails the registry\'s rules reaches no observer', async (context) => {
  const w = held(context);
  let observed = 0;
  w.db.prepare("UPDATE lanes SET registration = json_set(registration, '$.workerName', '--config=/tmp/elsewhere') WHERE lane = 'amber'").run();
  await assert.rejects(w.hydrate({}, { observeLaneWorker: async () => { observed += 1; return {}; } }),
    (error: { code?: string }) => error.code === 'INVALID_TARGET_RECORD');
  assert.equal(observed, 0, 'no Wrangler call was built from the row');
});

test('a lease taken away during hydrate stops it with LEASE_LOST', async (context) => {
  const w = held(context);
  const two = deployed({ sourceRevision: w.revision, activeVersion: 'version-two' });
  await assert.rejects(w.hydrate(two.live, {
    observeLaneWorker: async () => {
      w.db.prepare(leaseSql.force({ lane: 'amber', actor: { machine: 'host-other', hostname: 'lap' } })).all();
      return two.live;
    },
  }), (error: { code?: string }) => error.code === 'LEASE_LOST');
});
