import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { opaqueId } from '../src/work/admission.ts';
import { routeFor } from '../src/config/model-routing.ts';
import { sha256Hex } from '../src/security/digest.ts';
import { hasImplicitKeys, turnSelections } from '../src/agents/turn-selections.ts';
import type { RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { installation, withCompiler, type Scenario } from './fixtures/released-plans/compiler.ts';
import { sqlStorage } from './helpers/agent-object-sql.ts';
import { snapshotAllTables } from './helpers/config-storage.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { releasedFields, releasedPlan, releasedSettlement } from './helpers/mixed-build.ts';

// The ordinary suite uses the generated field gates. Point RELEASED_SOURCE at an
// archive to also reopen both SQLite files with that revision's own readers.
async function build(root?: string) {
  const src = root ? pathToFileURL(join(root, 'src') + '/') : new URL('../src/', import.meta.url);
  return {
    released: Boolean(root && root === process.env.RELEASED_SOURCE),
    envelope: await import(new URL('agents/turn-envelope.ts', src).href) as typeof import('../src/agents/turn-envelope.ts'),
    memory: await import(new URL('memory/store.ts', src).href) as typeof import('../src/memory/store.ts'),
    actions: await import(new URL('management/slack-memory-actions.ts', src).href) as typeof import('../src/management/slack-memory-actions.ts'),
    coding: await import(new URL('sandbox/coding-worker-binding.ts', src).href) as typeof import('../src/sandbox/coding-worker-binding.ts'),
    staging: await import(new URL('agents/coding-worker-staging.ts', src).href) as typeof import('../src/agents/coding-worker-staging.ts'),
    batch: await import(new URL('config/turn-read-batch.ts', src).href) as typeof import('../src/config/turn-read-batch.ts'),
    jobs: await import(new URL('slack/turn-jobs.ts', src).href) as typeof import('../src/slack/turn-jobs.ts'),
    db: await import(new URL('state/node-state-db.ts', src).href) as typeof import('../src/state/node-state-db.ts'),
    agent: await import(new URL('agents/turn-input.ts', src).href) as typeof import('../src/agents/turn-input.ts'),
    dispatch: await import(new URL('slack/flue-dispatch.ts', src).href) as typeof import('../src/slack/flue-dispatch.ts'),
    plans: await import(new URL('agents/runtime-plan.ts', src).href) as typeof import('../src/agents/runtime-plan.ts'),
  };
}

type Build = Awaited<ReturnType<typeof build>>;
const uid = 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const stamp = (index: number) => '1793440000.000' + (200 + index);

function open(dir: string, owner: Build) {
  const db = owner.db.openStateDb(join(dir, 'owner.db'));
  const sql = sqlStorage(join(dir, 'agent.db'));
  return { db, sql, rows: new owner.jobs.TurnJobStoreLogic(db), memory: new owner.memory.MemoryStoreLogic(db),
    close() { db.close(); sql.db.close(); } };
}

async function answer(state: Pick<ReturnType<typeof open>, 'rows' | 'sql' | 'memory'>, plan: RuntimePlanV2, index: number,
  runner: Build, agent: Build, check = false) {
  const { rows, sql } = state;
  const { channelId, workspaceId, threadTs, continuityKey } = plan.conversation;
  const id = 'turn' + index;
  const events: string[] = [];
  const turn = { workspaceId, channelId, eventId: id, text: index ? 'Remember this and send a file.' : 'Summarize.',
    ...(plan.actorMembershipId && { actorMembershipId: plan.actorMembershipId }),
    userId: 'requester', messageTs: stamp(index), threadTs, contextMode: 'thread' as const,
    source: channelId.startsWith('D') ? 'dm_message' as const : index ? 'implicit_thread_reply' as const : 'app_mention' as const };
  const configured = { id: plan.agentId, kind: 'user' as const, revision: 1, name: 'Example', instructions: 'Answer.',
    enabled: true, skills: [], mcpServers: [], apiConnections: [], repositories: [] };
  const provider = plan.model.split('/')[0]!;
  const modelRoute = routeFor(provider, provider === 'cloudflare-workers-ai' ? 'deployment-binding' :
    plan.modelCredential?.fundingSource === 'platform' ? 'platform-credit' : 'workspace-key');
  rows.enqueueInTransaction({ id, evtKey: id, msgKey: id, turn,
    assignment: { workspaceId, channelId, agentId: configured.id, agent: configured, model: plan.model,
      ...(plan.modelAttribution && { modelAttribution: plan.modelAttribution }),
      ...(!runner.released && modelRoute && index < 2 ? { modelRoute } : {}) } });
  events.push('freeze');
  if (check) releasedPlan(plan);
  const { runtimePlan, instanceId } = rows.freezeRuntimePlan(id, plan);
  assert.deepEqual(runtimePlan, plan);
  const submissionId = await runner.agent.slackTurnSubmissionId(instanceId, id);
  class Base {
    ctx = { storage: { sql } };
    constructor(_ctx: unknown, readonly env: unknown) {}
  }
  const Agent = agent.agent.slackThreadCloudflareExtension.base(Base) as unknown as new (
    ctx: unknown, env: unknown,
  ) => { chickpeaStageTurnInput(json: string, ...args: unknown[]): Promise<void> };
  const object = new Agent({ id: { name: instanceId } }, plan.installation ? { CHICKPEA_TENANCY: 'installation' } : {});
  const env = { AGENT: { idFromName: () => instanceId, get: () => ({
    async chickpeaStageTurnInput(json: string, ...args: unknown[]) {
      events.push('stage');
      if (check) releasedPlan(JSON.parse(json).runtimePlan);
      return object.chickpeaStageTurnInput(json, ...args);
    },
  }) } };
  const result = await withCloudflareUserAgent(() => runner.dispatch.promptSlackThreadAgent({
    turnId: id, message: turn.text, conversationKey: continuityKey, runtimePlan: plan, requestedModel: plan.model,
    buildTurnEnvelope: () => runner.envelope.sealTurnEnvelope({ agentId: plan.agentId, frozenAt: Date.now(), settings: {},
      agent: { id: plan.agentId, kind: 'user', revision: 1, enabled: true, repositories: [] }, githubAppConnected: false }, sha256Hex),
    state: {
      prepare: (...args) => rows.prepareFlueDispatch(id, ...args),
      reconcileExistingInstance: () => assert.fail(),
      recordReceipt(receipt) { events.push('receipt'); return rows.recordFlueReceipt(id, receipt); },
      recordSettlement(value) {
        events.push('settle');
        if (check) releasedSettlement(value);
        return rows.recordFlueSettlement(id, value);
      },
      markRecoveryRequired: reason => assert.fail(reason),
    },
    stageTurnInput: input => runner.agent.stageSlackTurnInputOnAgentObject(env, 'AGENT', input),
    handle: {
      id: instanceId,
      async dispatch(request) {
        assert.ok(typeof request !== 'string');
        if (!index) assert.deepEqual(agent.plans.parseRuntimePlanV2(request.initialData), plan);
        else assert.equal(request.initialData, undefined);
        events.push('dispatch');
        return { uid, submissionId, acceptedAt: new Date().toISOString() };
      },
      async read() {
        const data: Record<string, unknown[]> = {};
        if (index === 1) {
          const update = await runner.actions.executeSlackMemoryUpdate({
            run: { agentId: plan.agentId, runKey: id }, data: { expectedRevision: 0, body: 'Use metric units.' },
            async apply(args) {
              const op = args.operations[0]!;
              assert.equal(op.kind, 'update_agent_memory');
              const saved = state.memory.putAgentMemory({ agentId: plan.agentId, expectedRevision: op.expectedRevision, body: op.body,
                idempotencyKey: id, idempotencyDigest: await sha256Hex(op.body) });
              return { ok: true, result: { operationId: id, status: 'completed', outcomes: [{
                operationKind: op.kind, disposition: 'applied', changed: [{ kind: 'memory', id: saved.agentId, revision: saved.revision }],
              }] } };
            },
          });
          assert.ok(update.receipt);
          data.slackMemoryUpdate = [update.receipt];
        }
        return { uid, submissionId, text: 'Answered.', data,
          metadata: { fileRepairRequested: false, workspaceChangeToolsKept: true } };
      },
      async abort() {},
    },
    observeReply: ({ handle, receipt }) => handle.read(receipt),
  }));
  assert.equal(result.text, 'Answered.');
  assert.deepEqual(events, ['freeze', 'stage', 'dispatch', 'receipt', 'settle']);
  assert.equal(rows.getDispatchEnvelope(id)?.uid, index ? uid : null);
}

for (const surface of ['channel', 'web'] as const) test(`released readers continue a ${surface} after two current answers`,
  () => withCompiler(async () => {
    const scenario: Scenario = { keys: 'both', funding: 'customer', reply: 'openai', coding: true, image: true, surface };
    const current = await build();
    const released = await build(process.env.RELEASED_SOURCE);
    const owner = await installation(scenario);
    const dir = mkdtempSync(join(tmpdir(), 'turns-'));
    try {
      const plan = await owner.compile(scenario, undefined, 'member');
      assert.equal(plan.actorMembershipId, 'member');
      const state = open(dir, current);
      try {
        await answer(state, plan, 0, current, current);
        await answer(state, plan, 1, current, current);
      } finally { state.close(); }
      const previous = open(dir, released);
      try {
        const { rows, sql } = previous;
        const key = plan.conversation.continuityKey;
        const instance = rows.getAgentBinding(key)!.instanceId;
        assert.equal(rows.getAgentBinding(key)?.uid, uid);
        assert.equal(rows.listPending().length, 2);
        assert.equal(rows.listRecoveryRequired().length, 0);
        assert.equal(rows.runnerView('turn1').status, 'pending');
        assert.deepEqual(sql.db.prepare('SELECT implicit_keys FROM chickpea_turn_inputs').all().map(row => row.implicit_keys), [1, 1]);
        for (const id of ['turn0', 'turn1']) {
          const json = released.agent.readStagedTurnInputJson(sql, id)!;
          releasedFields('Slack turn input', JSON.parse(json));
          const input = released.agent.parseSlackTurnInput(json);
          releasedFields('Flue observation target', input.observation);
          releasedFields('Turn envelope', input.turnEnvelope);
          assert.deepEqual(rows.getTurnEnvelope(id), input.turnEnvelope);
          const envelope = rows.getDispatchEnvelope(id)!;
          releasedFields('Flue dispatch envelope', envelope);
          releasedFields('Flue dispatch message', envelope.message);
          if (envelope.schemaVersion === 2) releasedFields('Flue Slack signal attributes', envelope.message.attributes);
          if (envelope.initialData) releasedPlan(envelope.initialData);
          releasedPlan(input.runtimePlan);
          assert.deepEqual(input.runtimePlan, plan);
          assert.deepEqual(rows.getFrozenRuntimePlan(id)?.runtimePlan, plan);
          assert.equal(rows.getDispatchEnvelope(id)?.instanceId, instance);
          const receipt = rows.getFlueReceipt(id)!;
          releasedFields('Flue dispatch receipt', receipt);
          assert.equal(rows.matchFlueObservation(instance, receipt.submissionId)?.turnJobId, id);
          const settlement = releasedSettlement(rows.getFlueSettlement(id)!);
          assert.equal(settlement.outcome, 'completed');
          if (id === 'turn1') assert.deepEqual(settlement.result.memoryUpdate, { operationId: id, revision: 1 });
        }
        assert.deepEqual(rows.getThreadContinuation(key, instance, stamp(2))?.runtimePlan, plan);
        current.agent.useAgentObjectStorageForTests(() => ({ storage: { sql } }));
        try {
          const staged = await withCloudflareUserAgent(async () => current.agent.readStagedSlackTurnInput('turn1')!);
          assert.deepEqual(turnSelections(staged.runtimePlan), { version: 1, anthropic: 'implicit', openai: 'implicit' });
        } finally { current.agent.useAgentObjectStorageForTests(undefined); }
        assert.deepEqual(rows.getBoundRuntimePlan(key, stamp(2), plan.actorMembershipId, plan.agentId), plan);
        const held = rows.getFrozenRuntimePlan('turn1')!.runtimePlan;
        assert.equal(turnSelections(held), undefined, 'a held plan alone carries no selection');
        await answer(previous, held, 2, released, released);
      } finally { previous.close(); }
    } finally { owner.db.close(); rmSync(dir, { recursive: true, force: true }); }
  }));

const examples: Scenario[] = [
  { funding: 'customer', keys: 'both', reply: 'openai', image: true, coding: true, surface: 'channel' },
  { funding: 'customer', keys: 'anthropic', reply: 'anthropic', image: false, coding: true, surface: 'dm' },
  { funding: 'platform', keys: 'none', reply: 'anthropic', image: true, coding: false, surface: 'web' },
  { funding: 'customer', keys: 'openai', reply: 'workers', image: true, coding: false, surface: 'channel' },
  { funding: 'customer', keys: 'both', reply: 'google', image: false, coding: false, surface: 'channel' },
];

for (const scenario of examples) for (const peers of ['owner', 'Agent', 'both']) {
  test(`one ${scenario.reply} answer with released ${peers}`, () => withCompiler(async () => {
    const current = await build();
    const released = await build(process.env.RELEASED_SOURCE);
    const owner = await installation(scenario);
    const dir = mkdtempSync(join(tmpdir(), 'peers-'));
    const state = open(dir, peers === 'Agent' ? current : released);
    try {
      if (peers !== 'Agent') owner.useReleasedOwner(released.batch.answerStateReads);
      await answer(state, await owner.compile(scenario), 0, current, peers === 'owner' ? current : released, true);
      releasedSettlement(state.rows.getFlueSettlement('turn0')!);
    } finally {
      owner.db.close();
      state.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }));
}

// Re-run with BASE_SOURCE pointing at the previous writer to compare its
// serialized records as well as guarding the four stored choices in isolation.
// A Disconnect leaves no stored choice, so it belongs with the installations
// that never chose and is covered there.
for (const vendor of ['anthropic', 'openai'] as const) for (const method of ['subscription', 'api_key'] as const) {
  test(`a stored ${vendor} ${method} keeps the routed turn and continuation`, async () => {
    async function records(root?: string) {
      const writer = await build(root);
      const base = root ? pathToFileURL(root + '/') : new URL('../', import.meta.url);
      const load = (path: string) => import(new URL(path, base).href);
      const compiler: typeof import('./fixtures/released-plans/compiler.ts') = await load('tests/fixtures/released-plans/compiler.ts');
      return compiler.withCompiler(async () => {
        const scenario: Scenario = { surface: 'channel', reply: 'workers', keys: 'both', funding: 'customer', image: true, coding: true };
        const owner = await compiler.installation(scenario);
        const dir = mkdtempSync(join(tmpdir(), 'choices-'));
        const state = open(dir, writer);
        try {
          const { db } = owner;
          const { seedSubscription, workspaceEnv } = await load('tests/fixtures/workspace-subscription.ts');
          const { keyCandidate, saveConnection } = await load('src/config/workspace-connection-record.ts');
          if (method === 'subscription') await seedSubscription(db, vendor);
          else {
            const { identity, settings } = (await load('src/state/tag-state-stores.ts')).buildTagStateStores(db, owner.env, { gatewayLeaseOwner: 'fixture' });
            const store = { db, identity, settings, env: workspaceEnv };
            const scope = { installationId: 'deployment_' + 'x'.repeat(32), workspaceId: 'workspace', vendor };
            const key = method === 'api_key' ? await withCloudflareUserAgent(async () => keyCandidate(store, scope)) : undefined;
            if (method === 'api_key') assert.ok(key);
            db.transaction(() => saveConnection(store, { ...scope, version: 2, revision: '11111111-1111-4111-8111-111111111111',
              method, key }));
          }
          const view = await owner.configStore.getModelConnection(vendor);
          assert.equal(view.method, method);
          assert.ok(view.revision);
          const plans = [];
          for (const surface of ['channel', 'dm', 'web', 'schedule', 'practice', 'preview'] as const) {
            const route = routeFor('cloudflare-workers-ai', 'deployment-binding')!;
            const plan = await owner.compile({ ...scenario, surface }, route);
            assert.deepEqual(plan.modelRoute, route);
            plans.push(plan);
          }
          const plan = plans[0]!;
          assert.ok(plan.toolSelections);
          if (!root) assert.equal(hasImplicitKeys(plan), false);
          assert.equal(plan.toolSelections[vendor] === null, method !== 'api_key');
          await answer(state, plan, 0, writer, writer);
          await answer(state, plan, 1, writer, writer);
          const continued = state.rows.getDispatchEnvelope('turn1')!;
          assert.equal(continued.schemaVersion, 2);
          assert.equal(continued.workspaceChangeToolsKept, true);
          const held = state.db.all('SELECT * FROM turn_jobs ORDER BY id');
          const bindings = state.db.all('SELECT * FROM slack_agent_bindings');
          const staged = state.sql.db.prepare('SELECT * FROM chickpea_turn_inputs ORDER BY turn_job_id').all();
          return JSON.stringify({ plans, held, bindings, staged });
        } finally {
          state.close();
          owner.db.close();
          rmSync(dir, { recursive: true, force: true });
        }
      });
    }
    const actual = await records();
    if (process.env.BASE_SOURCE) assert.equal(actual, await records(process.env.BASE_SOURCE));
  });
}

test('hints from a previous writer do not enter a new standard envelope', () => withCompiler(async () => {
  const current = await build();
  const scenario = examples[0]!;
  const owner = await installation(scenario);
  const dir = mkdtempSync(join(tmpdir(), 'continuing-'));
  const state = open(dir, current);
  try {
    const plan = await owner.compile(scenario);
    await answer(state, plan, 0, current, current);
    const settled = state.rows.getFlueSettlement('turn0')!;
    assert.equal(settled.outcome, 'completed');
    // A previous runner can still send hints, even on a replay.
    assert.deepEqual(state.rows.recordFlueSettlement('turn0', {
      ...settled, outcome: 'completed', workspaceChangeToolsKept: true, fileRepairRequested: false,
    }), settled);
    state.db.run('UPDATE turn_jobs SET flue_settlement_json = ? WHERE id = ?', JSON.stringify({
      ...settled, workspaceChangeToolsKept: true, fileRepairRequested: false,
    }), 'turn0');
    assert.equal(state.rows.getAgentBinding(plan.conversation.continuityKey)?.workspaceChangeToolsKept, true);
    await answer(state, plan, 1, current, current);
    releasedFields('Flue dispatch envelope', state.rows.getDispatchEnvelope('turn1'));
    assert.equal(state.db.get('SELECT mirror_job_id FROM slack_agent_bindings')?.mirror_job_id, 'turn1');
  } finally { state.close(); owner.db.close(); rmSync(dir, { recursive: true, force: true }); }
}));

test('only the matching admission can carry implicit keys across a stage or a retry', () => withCompiler(async () => {
  const current = await build();
  const { agent, plans } = current;
  const scenario = { ...examples[3]!, keys: 'both' as const };
  const owner = await installation(scenario);
  const dir = mkdtempSync(join(tmpdir(), 'held-'));
  const state = open(dir, current);
  const { sql, rows } = state;
  try {
    const fresh = await owner.compile(scenario);
    assert.ok(hasImplicitKeys(fresh));
    assert.equal(hasImplicitKeys(structuredClone(fresh)), false);
    await answer(state, fresh, 0, current, current);
    const held = rows.getFrozenRuntimePlan('turn0')!.runtimePlan;
    const different = await owner.compile({ ...scenario, image: false });
    assert.notEqual(different.harnessRevision, held.harnessRevision);
    assert.equal(hasImplicitKeys(await owner.compile({ ...scenario, image: false }, undefined, undefined, held)), false);

    const { seedSubscription } = await import('./fixtures/workspace-subscription.ts');
    await seedSubscription(owner.db, 'openai');
    const routed = await owner.compile(scenario);
    assert.ok(routed.modelRoute);
    assert.equal(hasImplicitKeys(routed), false);
    // Even a store that reuses the original object cannot lend its mark to a later admission.
    const reused = await owner.compile(scenario, undefined, undefined, fresh);
    assert.deepEqual(reused, fresh);
    assert.equal(hasImplicitKeys(reused), false);
    assert.ok(hasImplicitKeys(fresh));

    const make = (turnJobId: string, runtimePlan: RuntimePlanV2) => agent.createSlackTurnInput({
      turnJobId, runtimePlan, instanceId: plans.deriveRuntimePlanInstanceId(runtimePlan),
    });
    const input = make('held', held);
    const json = agent.serializeSlackTurnInput(input);
    const flag = () => sql.db.prepare("SELECT implicit_keys FROM chickpea_turn_inputs WHERE turn_job_id = 'held'").get()?.implicit_keys;
    const env = { AGENT: { idFromName: String, get: () => ({
      async chickpeaStageTurnInput(value: string, _at: number, _shadow: unknown, _candidate: unknown, evidence?: true) {
        assert.equal(evidence, undefined);
        agent.writeStagedTurnInput(sql, value, 1, undefined, evidence);
      },
    }) } };
    await agent.stageSlackTurnInputOnAgentObject(env, 'AGENT', input);
    assert.equal(flag(), null);
    agent.writeStagedTurnInput(sql, json, 2, undefined, true);
    assert.equal(flag(), null);
    assert.equal(turnSelections(agent.readStagedSlackTurnInput('held', () => json)!.runtimePlan), undefined);
    agent.writeStagedTurnInput(sql, agent.serializeSlackTurnInput(make('routed', routed)), 3);
    sql.db.exec("UPDATE chickpea_turn_inputs SET implicit_keys = 1 WHERE turn_job_id = 'routed'");
    agent.useAgentObjectStorageForTests(() => ({ storage: { sql } }));
    await withCloudflareUserAgent(async () => {
      const read = (id: string) => agent.readStagedSlackTurnInput(id)!.runtimePlan;
      assert.equal(turnSelections(read('held')), undefined);
      assert.equal(hasImplicitKeys(read('routed')), false);
      sql.db.exec("UPDATE chickpea_turn_inputs SET implicit_keys = 2 WHERE turn_job_id = 'held'");
      assert.equal(turnSelections(read('held')), undefined);
    });
  } finally {
    agent.useAgentObjectStorageForTests(undefined);
    state.close();
    owner.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}));

if (process.env.RELEASED_SOURCE) test('every owner and Agent table survives a change of build without a stored choice', async t => {
  const root = process.env.RELEASED_SOURCE!;
  const current = await build();
  const main = await build(root);
  const head = await import('./helpers/released-store-workload.ts');
  const released: typeof head = await import(pathToFileURL(join(root, 'tests/helpers/released-store-workload.ts')).href);
  const dir = mkdtempSync(join(tmpdir(), 'stores-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const currentAdmission = await import('./helpers/released-admission.ts');
  const releasedAdmission: typeof currentAdmission = await import(pathToFileURL(join(root, 'tests/helpers/released-admission.ts')).href);
  let nextId = 0;
  let nextByte = 0;
  // Synthetic keys, nonces and opaque handles only. Use the same byte stream
  // so encrypted rows must match in full, including the authenticated data.
  t.mock.method(crypto, 'getRandomValues', (view: ArrayBufferView) => {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    for (let i = 0; i < bytes.length; i++) bytes[i] = ++nextByte;
    return view;
  });
  // Give each writer the same sequence so foreign keys, derived identifiers
  // and digests are compared intact. withCompiler fixes the clock.
  const uuid = () => ('00000000-0000-4000-8000-' + String(++nextId).padStart(12, '0')) as ReturnType<typeof crypto.randomUUID>;
  t.mock.method(crypto, 'randomUUID', uuid);
  t.mock.method(nodeCrypto, 'randomUUID', uuid);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  async function write(writer: Build, harness: typeof head, label: string) {
    const folder = join(dir, label);
    nextId = nextByte = 0;
    mkdirSync(folder);
    const storage = () => new FakeObjectStorage('owner', new DatabaseSync(join(folder, 'owner.db')));
    const writerDb = storage();
    const ids = await harness.workload(writerDb, async (stores, plan) => {
      const sql = sqlStorage(join(folder, 'agent.db'));
      try {
        const state = { rows: stores.turnJobs, memory: stores.memory, sql };
        await answer(state, plan, 0, writer, writer);
        await answer(state, plan, 1, writer, writer);
        const binding = writer.coding.codingWorkerBindingForPlan(plan, 'work');
        const instance = writer.coding.codingWorkerInstanceId(binding);
        const submission = await writer.staging.codingWorkerSubmissionId(instance, 'task');
        writer.staging.writeStagedCodingWorkerBinding(sql, JSON.stringify(binding), Date.now());
        writer.staging.writeStagedCodingWorkerRun(sql, submission, 'run', plan.agentId, Date.now(), writer === main ?
          undefined : { version: 1, provider: 'openai', selections: turnSelections(plan)! });
      } finally { sql.db.close(); }
    }).finally(() => writerDb.database.close());
    const tables = (file: string) => {
      const db = main.db.openStateDb(join(folder, file));
      try { return snapshotAllTables(db); } finally { db.close(); }
    };
    const owner = tables('owner.db');
    const agent = tables('agent.db');
    const readerDb = storage();
    const read = await released.readWorkload(folder, readerDb, ids).finally(() => readerDb.database.close());
    assert.match(ids.target.channelId, /^Dweb_[a-z2-7]{16}$/);
    const admission = writer === main ? releasedAdmission : currentAdmission;
    const directDb = () => new FakeObjectStorage('direct', new DatabaseSync(join(folder, 'direct.db')));
    const directWriter = directDb();
    const direct = await admission.directWorkload(t, directWriter).finally(() => directWriter.database.close());
    const directRows = tables('direct.db');
    const directReader = directDb();
    const continued = await withCloudflareUserAgent(() => releasedAdmission.readDirect(directReader, direct))
      .finally(() => directReader.database.close());
    const { env: _, ...references } = direct;
    return { ids, read, owner, agent, directRows, continued, references };
  }
  const expected = await write(main, released, 'released');
  const actual = await write(current, head, 'candidate');
  assert.deepEqual(actual.ids.afterReplay, ['Edited']);
  assert.deepEqual(expected.ids.afterReplay, ['Edited', 'Withdrawn']);
  assert.deepEqual({ ...actual.ids, afterReplay: expected.ids.afterReplay }, expected.ids);
  assert.equal(actual.references.replayed, false);
  assert.equal(expected.references.replayed, true);
  const { owner, agent, directRows } = actual;
  for (const store of ['owner', 'agent'] as const) {
    for (const [name, table] of Object.entries(actual[store])) {
      const old = expected[store][name];
      const direct = actual.directRows[name];
      const prior = expected.directRows[name];
      console.log('table', name, table.rows.length + (direct?.rows.length ?? 0),
        (old?.rows.length ?? 0) + (prior?.rows.length ?? 0), ...['indexes', 'columns', 'rows'].filter(k =>
          !isDeepStrictEqual(table[k as keyof typeof table], old?.[k as keyof typeof table]) ||
          !isDeepStrictEqual(direct?.[k as keyof typeof table], prior?.[k as keyof typeof table])));
    }
  }
  for (const run of [actual, expected]) {
    for (const name of ['slack_claims', 'slack_threads', 'agent_snapshots', 'slack_turn_inputs', 'slack_active_work',
      'runs', 'run_executions', 'usage_model_requests', 'usage_run_steps', 'usage_daily_rollups', 'ui_surfaces',
      'identity_browser_sessions', 'management_receipt_outbox', 'board_tasks', 'usage_credentials',
      'app_encrypted_credential_revisions', 'identity_slack_credential_revisions', 'usage_connector_attempts']) {
      assert.ok(run.directRows[name]!.rows.length, name);
    }
    for (const name of ['web_chat_answers', 'web_chat_files', 'agent_memory_mutation_receipts', 'gateway_inbox']) {
      assert.ok(run.owner[name]!.rows.length, name);
    }
    // Both databases use the same owner schema. Check that before comparing
    // the additions once, then compare the rows from each workload separately.
    assert.deepEqual(Object.keys(run.directRows), Object.keys(run.owner));
    for (const [name, table] of Object.entries(run.directRows)) {
      assert.deepEqual(table.columns, run.owner[name]!.columns);
      assert.deepEqual(table.indexes, run.owner[name]!.indexes);
    }
    assert.equal(run.directRows.usage_daily_rollups!.rows[0]!.metered_operation_count, 1);
    const { resumed } = run.references;
    const suffix = run === actual ? ':2' : '';
    const attempt = opaqueId('delivery', resumed.executionId + ':slack_chat_stream' + suffix);
    const pending = run.directRows.runs!.rows.find(row => row.id === resumed.runId)!;
    assert.equal(resumed.attempt, attempt);
    assert.equal(pending.delivery_attempt_id, attempt);
    assert.equal(run.continued.delivered.deliveryAttemptId, attempt);
    const events = run.directRows.audit_events!.rows.filter(row =>
      row.subject_id === resumed.runId && row.event_type === 'work.delivery_started');
    assert.equal(events.length, 1);
    const event = events[0]!;
    assert.equal(event.event_id, 'work:delivery_started:' + attempt);
    assert.equal(event.idempotency_key, event.event_id);
    assert.deepEqual(JSON.parse(String(event.metadata_json)), { deliveryAttemptId: attempt, runId: resumed.runId });
    // Only the checked attempt and its three audit references differ.
    // Main has already recovered this exact pending stream on each file.
    delete event.event_id;
    delete event.idempotency_key;
    delete event.metadata_json;
    delete pending.delivery_attempt_id;
    resumed.attempt = 'verified';
    run.continued.delivered.deliveryAttemptId = 'verified';
  }
  for (const [tables, fence] of [[owner, actual.ids.fence], [directRows, actual.references.fence]] as const) {
    assert.deepEqual(tables.config_slack_public_context_deletions!.rows, [fence]);
    delete tables.config_slack_public_context_deletions;
  }

  // Permit only the specific additive columns and non-unique indexes.
  // The released readers above must produce identical results without them.
  type Tables = ReturnType<typeof snapshotAllTables>;
  function addition(tables: Tables, table: string, column: string, type: string, value: unknown) {
    const { columns, rows } = tables[table]!;
    assert.deepEqual(columns[column], [type, 0, null, 0]);
    delete columns[column];
    assert.ok(rows.length);
    for (const row of [...rows, ...(tables === owner ? directRows[table]!.rows : [])]) {
      assert.deepEqual(row[column], value);
      delete row[column];
    }
  }
  addition(owner, 'routine_runs', 'engine_run_json', 'TEXT', null);
  addition(owner, 'turn_jobs', 'early_engine_json', 'TEXT', null);
  addition(owner, 'slack_agent_bindings', 'mirror_job_id', 'TEXT', 'turn1');
  addition(agent, 'chickpea_turn_inputs', 'implicit_keys', 'INTEGER', 1);
  addition(agent, 'chickpea_coding_worker_run', 'tools_json', 'TEXT', JSON.stringify({
    provider: 'openai', selections: { anthropic: 'implicit', openai: 'implicit', version: 1 }, version: 1,
  }));
  for (const [table, indexes] of Object.entries({
    agent_snapshots: ['agent_snapshots_age_idx'], slack_active_work: ['slack_work_expiry_idx'],
    slack_agent_bindings: ['slack_bindings_age_idx'], slack_claims: ['slack_claims_age_idx'],
    slack_threads: ['slack_threads_age_idx'], slack_turn_inputs: ['slack_inputs_age_idx'],
    turn_jobs: ['turn_jobs_age_idx', 'turn_jobs_event_idx', 'turn_jobs_message_idx', 'turn_jobs_decision_idx'],
  })) {
    for (const name of indexes) {
      assert.match(String(owner[table]!.indexes[name]), /^CREATE INDEX /);
      delete owner[table]!.indexes[name];
    }
  }
  // listPending decodes this open object. Compare the effective configuration
  // main built from it with and without the extra route.
  for (const [tables, route] of [
    [owner, routeFor('openai', 'workspace-key')], [directRows, routeFor('local-stub', 'deployment-binding')],
  ] as const) {
    assert.ok(route);
    for (const row of tables.turn_jobs!.rows) {
      const assignment = JSON.parse(String(row.assignment_json));
      assert.deepEqual(assignment.modelRoute, route);
      delete assignment.modelRoute;
      row.assignment_json = JSON.stringify(assignment);
    }
  }
  assert.deepEqual(actual.continued, expected.continued);
  assert.deepEqual({ ...actual.references, replayed: true }, expected.references);
  for (const [name, table] of Object.entries(directRows)) assert.deepEqual(table.rows, expected.directRows[name]!.rows, name);
  assert.deepEqual(actual.read, expected.read);
  assert.deepEqual(owner, expected.owner);
  assert.deepEqual(agent, expected.agent);
});
