import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FlueError, SubmissionConflictError, type AgentInstanceHandle } from '@flue/runtime';

import { compileRuntimePlanV2, deriveRuntimePlanInstanceId, parseRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { lookupAttemptModelAccess } from '../src/agents/model-access-lookup.ts';
import { slackTurnSubmissionId, useAgentObjectStorageForTests, readStagedTurnInputJson, serializeSlackTurnInput, writeStagedTurnInput } from '../src/agents/turn-input.ts';
import { keyCandidate, saveConnection, workspaceScope } from '../src/config/workspace-connection-record.ts';
import type { ConfigStoreLogic } from '../src/config/store.ts';
import { buildTagStateStores } from '../src/state/tag-state-stores.ts';
import { seedSubscription, workspaceEnv } from './fixtures/workspace-subscription.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { withRunPlanLane } from './helpers/run-plan-lane.ts';
import { getConfigStore } from '../src/config/state-backend.ts';
import { assignmentForPlan, routeFor } from '../src/config/model-routing.ts';
import { SqliteRoutineStore } from '../src/routines/store.ts';
import { stageTurnInputForDispatch } from '../src/slack/stage-turn.ts';
import { AgentPromptFailure, promptSlackThreadAgent, type SlackFlueDispatchState } from '../src/slack/flue-dispatch.ts';
import { portsForBegin } from '../src/slack/legacy-turn-store.ts';
import type { TurnExecutionPorts } from '../src/slack/turn-executor.ts';
import { TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { dmTurn } from './helpers/admission-fixture.ts';
import { sqlStorage } from './helpers/agent-object-sql.ts';
import { releasedPlan, releasedSettlement } from './helpers/mixed-build.ts';
import { tryScheduledOccurrence, saveScheduledRoutine, SCHEDULED_DUE_AT } from './helpers/scheduled-occurrence.ts';

// Keep the Node owner and routine settings isolated even outside the test runner.
process.env.TAG_DB_PATH = process.env.SLACK_STATE_DB_PATH = process.env.CHICKPEA_AUTH_DB_PATH = ':memory:';

const implicit = { version: 1, anthropic: 'implicit', openai: 'implicit' } as const;
const key = routeFor('openai', 'workspace-key')!;
const binding = { installationId: 'installation', workspaceId: dmTurn('1.0', '').workspaceId,
  generation: 'generation', ref: 'key', selectionRevision: 'revision', endpointPolicyId: 'policy' };

function fixture(route = key, choices: RuntimePlanV2['toolSelections'] = implicit, web = false) {
  const turn = dmTurn('1793440000.000200', 'What changed?', {
    threadTs: '1793440000.000100', ...(web ? { channelId: 'Dweb_abcdefghijklmnop' } : {}),
  });
  const agent = { id: 'agent_support', kind: 'user' as const, revision: 1, name: 'Support', instructions: 'Answer.',
    enabled: true, skills: [], mcpServers: [], apiConnections: [], repositories: [] };
  const assignment = { workspaceId: turn.workspaceId, channelId: turn.channelId, agentId: agent.id, agent,
    model: route.provider === 'openai' ? 'openai/gpt-5.5' : route.provider + '/@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    modelRoute: route,
    ...(route.payer === 'platform-credit' ? { modelCredential: {
      credentialRefId: 'platform:openai', providerId: 'openai', version: 1, sourceKind: 'platform' as const,
      label: 'Chickpea', scopeLabel: null, unknownRotation: false,
    } } : {}) };
  const native = route.harness !== 'standard';
  const plan = compileRuntimePlanV2({
    turn, assignment, instructions: agent.instructions, memoryEpoch: 1,
    ...(native ? { runtimeModel: 'codex/gpt-5.5', runtimeModelRoute: { source: 'native_engine', engine: 'codex' } } :
      { toolSelections: choices }),
  });
  return { job: { id: 'turn_upgrade', evtKey: 'evt:upgrade', msgKey: 'msg:upgrade', turn, assignment }, plan };
}

function owner(old: boolean, events: string[]) {
  const db = openStateDb(':memory:');
  const store = new TurnJobStoreLogic(db);
  const rows = portsForBegin({ turnJobs: {
    freezeRuntimePlan(id: string, plan: RuntimePlanV2) {
      events.push('freeze');
      if (old) releasedPlan(plan);
      return store.freezeRuntimePlan(id, plan);
    },
    recordFlueSettlement(_id, settlement) {
      events.push('settle');
      return old ? releasedSettlement(settlement) : settlement;
    },
  } } as TurnExecutionPorts, old ? {} : { nativeTurns: true }).turnJobs;
  return { db, store, rows };
}

function refuseSchedule(): never {
  throw new FlueError({ type: 'invalid_request', message: 'Request is malformed.', dev: '',
    details: 'The agent requires creation data matching its initialData schema: Routine execution creation data is invalid.. Creation data rides the instance\'s first message ({ initialData, ... } beside the message).' });
}

test('native engine plans cannot be projected even without stored choices', async () => {
  const subscription = { ...key, payer: 'workspace-subscription' as const, harness: 'codex' as const, connection: binding,
    tableRevision: '1/openai/workspace-subscription/codex', sendPolicyId: 'codex.v1' };
  const native = fixture(subscription);
  assert.equal(await assignmentForPlan(native.job.assignment, {}, undefined, implicit), native.job.assignment);
  await refuseInteractive(native);
});

async function refuseInteractive({ job, plan }: ReturnType<typeof fixture>) {
  const { db, store, rows } = owner(true, []);
  try {
    store.enqueueInTransaction(job);
    await assert.rejects(async () => rows.freezeRuntimePlan(job.id, plan), /unknown field|lacks engine/);
    assert.equal(store.getFrozenRuntimePlan(job.id), undefined);
    const instanceId = deriveRuntimePlanInstanceId(plan);
    const envelope = { schemaVersion: 1 as const, agentName: 'chickpea-slack-v2' as const, instanceId, uid: null,
      initialData: plan, message: { kind: 'user' as const, body: job.turn.text }, idempotencyKey: job.id };
    const request = { turnId: job.id, message: job.turn.text, conversationKey: plan.conversation.continuityKey,
      requestedModel: plan.model, runtimePlan: plan };
    let calls = 0;
    await assert.rejects(stageTurnInputForDispatch({
      ...request, state: {} as SlackFlueDispatchState,
      async stageTurnInput(input) {
        calls++;
        releasedPlan(input.runtimePlan);
      },
    }, envelope, plan, { generation: job.id }, undefined, Date.now()),
    error => error instanceof AgentPromptFailure && error.retryable && error.status === 503);
    assert.equal(calls, 1, 'no stage retry');

    let dispatches = 0;
    await assert.rejects(promptSlackThreadAgent({
      ...request, async stageTurnInput() {},
      state: {
        dispatchEnvelope: envelope, prepare: async () => assert.fail(),
        recordReceipt: async () => assert.fail(), recordSettlement: async () => assert.fail(),
        reconcileExistingInstance: async () => assert.fail(), markRecoveryRequired: async () => {},
      },
      handle: {
        id: instanceId, async read() { return assert.fail(); }, async abort() {},
        async dispatch() {
          dispatches++;
          throw new SubmissionConflictError({ submissionId: 'submission' });
        },
      },
    }), error => error instanceof AgentPromptFailure && error.status === 409);
    assert.equal(dispatches, 1, 'no dispatch replay');
  } finally { db.close(); }
}

// A stored choice can be made after admission. Deliberately use a frozen
// plan whose fields reveal nothing about the choice present at refusal.
for (const vendor of ['openai', 'anthropic'] as const) {
  for (const method of ['subscription', 'disconnected', 'api_key'] as const) {
    test(method === 'disconnected' ? `released readers treat a legacy disconnected ${vendor} control as implicit` :
      `every released-reader path preserves a stored ${vendor} ${method} choice`, () =>
      withRunPlanLane(async ({ stores }) => {
        const db = (stores.config as unknown as ConfigStoreLogic).db;
        const { identity, settings } = buildTagStateStores(db, workspaceEnv, { gatewayLeaseOwner: 'fixture' });
        const store = { db, env: workspaceEnv, identity, settings };
        if (method === 'subscription') await seedSubscription(db, vendor);
        else db.transaction(() => {
          const scope = workspaceScope(store, vendor);
          if (method === 'disconnected') return settings.setSetting('provider.' + vendor + '.connection',
            JSON.stringify({ ...scope, version: 2, revision: crypto.randomUUID(), method: null }));
          if (method === 'api_key') settings.setSetting('provider.' + vendor + '.apiKey', 'fixture');
          const candidate = keyCandidate(store, scope);
          if (method === 'api_key') assert.ok(candidate);
          saveConnection(store, { ...scope, version: 2, revision: crypto.randomUUID(),
            method: method === 'api_key' ? method : null, key: candidate });
        });
        const view = await stores.config.getModelConnection(vendor);
        if (method === 'disconnected') {
          assert.deepEqual([view.method, view.revision], ['api_key', null]);
          // No stored choice remains, so the turn is admitted with the released plan shape.
          const { job } = fixture();
          assert.ok(job.assignment.modelRoute);
          assert.equal((await assignmentForPlan(job.assignment, stores.config)).modelRoute, undefined);
          const frozen = await (await import('../src/config/model-routing.ts')).freezeToolSelections(stores.config);
          assert.deepEqual([frozen.anthropic, frozen.openai], ['implicit', 'implicit']);
          assert.equal((await assignmentForPlan(job.assignment, stores.config, undefined, frozen)).modelRoute, undefined);
          return;
        }
        assert.ok(view.revision);
        assert.equal(view.method, method);
        await refuseInteractive(fixture());
        const { job } = fixture();
        assert.equal(await assignmentForPlan(job.assignment, stores.config), job.assignment);
        const frozen = await (await import('../src/config/model-routing.ts')).freezeToolSelections(stores.config);
        assert.equal(await assignmentForPlan(job.assignment, stores.config, undefined, frozen), job.assignment);
        const routine = new SqliteRoutineStore(':memory:', () => SCHEDULED_DUE_AT);
        try {
          await saveScheduledRoutine(routine, { taskText: 'Summarize changes.', provenance: null });
          let attempts = 0;
          const outcome = await tryScheduledOccurrence(routine, {
            modelRoute: routeFor('anthropic', 'workspace-key')!,
            admit() { attempts++; refuseSchedule(); },
          });
          assert.equal(outcome, 'resumable');
          assert.equal(attempts, 1, 'no scheduled retry');
        } finally { routine.close(); }
      }, { sharedStore: true }));
  }
}

test('both selection responses must be readable, including the released settings pairs', async () => {
  const { job: { assignment } } = fixture();
  const empty = { ok: true, value: [null, null] };
  await withCloudflareUserAgent(async () => {
    for (const answers of [
      [{ ok: true, value: { vendor: 'anthropic', usable: false, method: 'api_key', revision: null } }, null, empty, empty],
      [null, null, empty],
      [null, null, { ok: true, value: [null] }, empty],
      [null, null, empty, { ok: true, value: ['damaged', null] }],
      [null, null, { ok: true, value: [null, 'subscription'] }, empty],
      [{ ok: false }, null, empty, empty],
      [{ ok: true, value: { vendor: 'openai', usable: true, method: 'api_key', revision: null } }, null, empty, empty],
      undefined,
    ]) {
      const env = { TAG_STATE: { getByName: () => ({ async stateReadBatch() {
        if (!answers) throw new Error('unavailable');
        return answers;
      } }) } };
      assert.equal(await assignmentForPlan(assignment, getConfigStore(env), env), assignment);
    }
  });
});

test('deleting route fields without recompiling cannot pass the released revision check', () => {
  const { modelRoute, toolSelections, ...stripped } = fixture().plan;
  assert.throws(() => parseRuntimePlanV2(stripped), /harnessRevision/);
});

for (const failure of ['lost response', 'different creation revision']) {
  test(`a stage with a ${failure} is never replayed`, async t => {
    const { job, plan } = fixture();
    const instanceId = deriveRuntimePlanInstanceId(plan);
    const sql = sqlStorage();
    t.after(() => sql.db.close());
    let calls = 0;
    await assert.rejects(stageTurnInputForDispatch({
      turnId: job.id, message: job.turn.text, requestedModel: plan.model, conversationKey: plan.conversation.continuityKey,
      state: {} as SlackFlueDispatchState,
      async stageTurnInput(input) {
        calls++;
        if (failure === 'different creation revision') releasedPlan(input.runtimePlan);
        writeStagedTurnInput(sql, serializeSlackTurnInput(input), Date.now());
        throw new Error('response lost');
      },
    }, { schemaVersion: 1, agentName: 'chickpea-slack-v2', instanceId, uid: null,
      initialData: failure === 'lost response' ? plan : fixture(routeFor('openai', 'platform-credit')!).plan,
      message: { kind: 'user', body: job.turn.text }, idempotencyKey: job.id },
    plan, { generation: job.id }, undefined, Date.now()), AgentPromptFailure);
    assert.equal(calls, 1);
    assert.equal(!!readStagedTurnInputJson(sql, job.id), failure === 'lost response');
  });
}

test('a conflict on the first dispatch never adopts a different creation plan', async () => {
  const { job, plan } = fixture();
  const instanceId = deriveRuntimePlanInstanceId(plan);
  let calls = 0;
  await assert.rejects(promptSlackThreadAgent({
    turnId: job.id, message: job.turn.text, requestedModel: plan.model, conversationKey: plan.conversation.continuityKey,
    runtimePlan: plan, async stageTurnInput() {},
    state: {
      prepare: async () => ({ schemaVersion: 1, agentName: 'chickpea-slack-v2', instanceId, uid: null,
        initialData: plan, message: { kind: 'user', body: job.turn.text }, idempotencyKey: job.id }),
      reconcileExistingInstance: async () => assert.fail(), markRecoveryRequired: async () => {},
      recordReceipt: async () => assert.fail(), recordSettlement: async () => assert.fail(),
    },
    handle: {
      id: instanceId, async read() { return assert.fail(); }, async abort() {},
      async dispatch() { calls++; throw new SubmissionConflictError({ submissionId: 'conflict' }); },
    },
  }), error => error instanceof AgentPromptFailure && error.status === 409);
  assert.equal(calls, 1);
});

for (const lost of ['receipt', 'dispatch']) test(`a lost ${lost} across Agent replacement keeps one staged plan and answer`, async t => {
  const { job } = fixture(routeFor('openai', 'platform-credit')!, implicit, true);
  const candidate = compileRuntimePlanV2({
    turn: job.turn, assignment: await assignmentForPlan(job.assignment, {}, undefined, implicit),
    instructions: job.assignment.agent.instructions, memoryEpoch: 1,
  });
  const events: string[] = [];
  const { db, store, rows } = owner(false, events);
  const sql = sqlStorage();
  t.after(() => { db.close(); sql.db.close(); });
  store.enqueueInTransaction(job);
  const { runtimePlan: plan, instanceId } = await rows.freezeRuntimePlan(job.id, candidate);
  const state: SlackFlueDispatchState = {
    prepare: async () => ({
      schemaVersion: 1, agentName: 'chickpea-slack-v2', instanceId, idempotencyKey: job.id, uid: null,
      message: { kind: 'user', body: job.turn.text }, initialData: plan,
    }),
    recordReceipt: async receipt => { events.push('receipt'); return receipt; },
    recordSettlement: async settlement => rows.recordFlueSettlement(job.id, settlement),
    reconcileExistingInstance: async () => assert.fail(),
    markRecoveryRequired: async () => assert.fail(),
  };
  const submissionId = await slackTurnSubmissionId(instanceId, job.id);
  const env = { TAG_STATE: { getByName: () => ({
    async slackFlueObservationMatch(instance: string, submission: string) {
      assert.deepEqual([instance, submission], [instanceId, submissionId]);
      return { ok: true, value: { turnJobId: job.id } };
    },
  }) } };
  useAgentObjectStorageForTests(() => ({ env, storage: { sql } }));
  t.after(() => useAgentObjectStorageForTests(undefined));
  let accepted: unknown;
  let current = false;
  const handle: AgentInstanceHandle = {
    id: instanceId,
    async dispatch(request) {
      assert.ok(typeof request !== 'string');
      if (!current) {
        releasedPlan(request.initialData);
        if (lost === 'dispatch') throw new Error('dispatch lost');
        events.push('dispatch');
        accepted = structuredClone(request);
        throw new Error('receipt lost');
      }
      if (!accepted) {
        assert.deepEqual(request.initialData, plan);
        events.push('dispatch');
        return { uid: 'existing', submissionId, acceptedAt: new Date().toISOString() };
      }
      if (request.initialData && 'modelRoute' in (request.initialData as object)) {
        throw new SubmissionConflictError({ submissionId });
      }
      assert.deepEqual(request, accepted);
      return { uid: 'existing', submissionId, acceptedAt: new Date().toISOString(), deduplicated: true };
    },
    async read() {
      const access = await withCloudflareUserAgent(() => lookupAttemptModelAccess(
        { agentName: 'chickpea-slack-v2', instanceId, submissionId }, async () => env));
      const staged = JSON.parse(readStagedTurnInputJson(sql, job.id)!).runtimePlan;
      releasedPlan(staged);
      assert.equal(access.modelRoute, undefined);
      assert.ok('grant' in access && access.grant);
      assert.equal(access.grant.credentialRefId, staged.modelCredential.credentialRefId);
      assert.equal(access.grant.fundingSource, 'platform');
      assert.equal(access.grant.runId, submissionId);
      events.push('answer');
      return { uid: 'existing', submissionId, text: 'Answered.', data: {} };
    },
    async abort() {},
  };
  const run = () => promptSlackThreadAgent({
    turnId: job.id, message: job.turn.text, requestedModel: plan.model, conversationKey: plan.conversation.continuityKey,
    state, runtimePlan: plan, handle,
    async stageTurnInput(input) {
      if (!current) releasedPlan(input.runtimePlan);
      const before = readStagedTurnInputJson(sql, job.id);
      writeStagedTurnInput(sql, serializeSlackTurnInput(input), Date.now());
      if (before) assert.equal(readStagedTurnInputJson(sql, job.id), before);
      else events.push('stage');
    },
  });
  await assert.rejects(run, error => error instanceof AgentPromptFailure && error.retryable);
  assert.equal(!!accepted, lost === 'receipt');
  assert.deepEqual(state.dispatchEnvelope?.initialData, plan);
  current = true;
  assert.equal((await run()).text, 'Answered.');
  assert.equal(!!state.dispatchReceipt?.deduplicated, lost === 'receipt');
  assert.equal((await run()).text, 'Answered.');
  assert.deepEqual(events, ['freeze', 'stage', 'dispatch', 'receipt', 'answer', 'settle']);
});
