import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FlueError, SubmissionConflictError, type AgentInstanceHandle } from '@flue/runtime';

import { compileRuntimePlanV2, implicitPlanForLegacyReader, deriveRuntimePlanInstanceId, parseRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { parseRoutineExecutionInitialData } from '../src/agents/routine-execution-data.ts';
import { readStagedTurnInputJson, serializeSlackTurnInput, stageSlackTurnInputOnAgentObject, writeStagedTurnInput } from '../src/agents/turn-input.ts';
import { keyCandidate, saveConnection, workspaceScope } from '../src/config/workspace-connection-record.ts';
import type { ConfigStoreLogic } from '../src/config/store.ts';
import { buildTagStateStores } from '../src/state/tag-state-stores.ts';
import { seedSubscription, workspaceEnv } from './fixtures/workspace-subscription.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { withRunPlanLane } from './helpers/run-plan-lane.ts';
import { routeFor } from '../src/config/model-routing.ts';
import { SqliteRoutineStore } from '../src/routines/store.ts';
import { stageTurnInputForDispatch } from '../src/slack/stage-turn.ts';
import { AgentPromptFailure, promptSlackThreadAgent, type SlackFlueDispatchState } from '../src/slack/flue-dispatch.ts';
import { portsForBegin } from '../src/slack/legacy-turn-store.ts';
import type { TurnExecutionPorts } from '../src/slack/turn-executor.ts';
import { TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { dmTurn } from './helpers/admission-fixture.ts';
import { sqlStorage } from './helpers/agent-object-sql.ts';
import { releasedPlan, releasedSelectionReader, releasedSettlement } from './helpers/mixed-build.ts';
import { runScheduledOccurrence, tryScheduledOccurrence, saveScheduledRoutine, SCHEDULED_DUE_AT, SCHEDULED_OCCURRENCE } from './helpers/scheduled-occurrence.ts';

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

for (const [peers, oldOwner, oldAgent] of [
  ['current', false, false], ['old owner', true, false], ['old Agent', false, true], ['both old', true, true],
] as const) {
  for (const kind of ['key', 'credit', 'web'] as const) {
    test(`${kind} follow-up with ${peers} freezes, stages, answers and settles once`, async t => {
      const { job, plan } = fixture(kind === 'credit' ? routeFor('openai', 'platform-credit')! : key, implicit, kind === 'web');
      const events: string[] = [];
      const { db, store, rows } = owner(oldOwner, events);
      const sql = sqlStorage();
      t.after(() => { db.close(); sql.db.close(); });
      store.enqueueInTransaction(job);
      const { runtimePlan, instanceId } = await rows.freezeRuntimePlan(job.id, plan);
      assert.equal(runtimePlan.modelRoute?.payer, oldOwner ? undefined : plan.modelRoute!.payer);
      let stageCalls = 0;
      const stage = async (json: string) => {
        stageCalls++;
        if (oldAgent) releasedPlan(JSON.parse(json).runtimePlan);
        const staged = writeStagedTurnInput(sql, json, Date.now());
        events.push('stage');
        assert.equal(staged.observation?.harnessRevision, runtimePlan.harnessRevision);
        assert.deepEqual(staged.runtimePlan.modelCredential, plan.modelCredential);
        assert.equal(staged.runtimePlan.modelCredential?.fundingSource, kind === 'credit' ? 'platform' : undefined);
        assert.equal(staged.runtimePlan.modelRoute?.payer, oldOwner || oldAgent ? undefined : plan.modelRoute!.payer);
        assert.equal(staged.runtimePlan.toolSelections?.openai, oldOwner || oldAgent ? undefined : 'implicit');
      };
      const env = { AGENT: { idFromName: () => instanceId, get: () => ({ chickpeaStageTurnInput: stage }) } };
      const state: SlackFlueDispatchState = {
        prepare: async () => ({
          schemaVersion: 1, agentName: 'chickpea-slack-v2', instanceId, idempotencyKey: job.id,
          message: { kind: 'user', body: job.turn.text },
          ...(kind === 'web' ? { uid: null, initialData: runtimePlan } : { uid: 'existing' }),
        }),
        reconcileExistingInstance: async () => assert.fail(),
        recordReceipt: async receipt => { events.push('receipt'); return receipt; },
        recordSettlement: async settlement => rows.recordFlueSettlement(job.id, settlement),
        markRecoveryRequired: async () => assert.fail(),
      };
      const handle: AgentInstanceHandle = {
        id: instanceId,
        async dispatch(request) {
          assert.ok(typeof request !== 'string');
          if (kind === 'web') {
            if (oldAgent) releasedPlan(request.initialData);
            parseRuntimePlanV2(request.initialData);
          }
          events.push('dispatch');
          return { uid: 'existing', submissionId: 'submission', acceptedAt: new Date().toISOString() };
        },
        async read() { return { uid: 'existing', submissionId: 'submission', text: 'Answered.', data: {} }; },
        async abort() {},
      };
      const run = () => promptSlackThreadAgent({
        turnId: job.id, message: job.turn.text, requestedModel: plan.model, conversationKey: plan.conversation.continuityKey,
        state, runtimePlan, handle, stageTurnInput: input => stageSlackTurnInputOnAgentObject(env, 'AGENT', input),
      });
      assert.equal((await run()).text, 'Answered.');
      assert.equal((await run()).text, 'Answered.', 'settlement replay');
      assert.deepEqual(events, ['freeze', 'stage', 'dispatch', 'receipt', 'settle']);
      assert.equal(stageCalls, oldAgent && !oldOwner ? 2 : 1);
    });
  }

}

for (const refusal of ['schema', 'conflict']) {
  test(`a routine waits after a creation ${refusal} and the next heartbeat delivers the same occurrence once`, async t => {
    const store = new SqliteRoutineStore(':memory:', () => SCHEDULED_DUE_AT);
    t.after(() => store.close());
    const routine = await saveScheduledRoutine(store, { once: true, taskText: 'Summarize changes.', provenance: null });
    const posts: string[] = [];
    let attempts = 0;
    let old = true;
    const input = {
      modelRoute: routeFor('anthropic', 'workspace-key')!, posts,
      admit(data: unknown) {
        attempts++;
        if (old) {
          if (refusal === 'conflict') throw new SubmissionConflictError({ submissionId: 'submission' });
          try { releasedPlan(parseRoutineExecutionInitialData(data).runtimePlan); }
          catch { refuseSchedule(); }
        }
      },
      readPlan(data: unknown) {
        const plan = parseRoutineExecutionInitialData(data).runtimePlan;
        if (old) releasedPlan(plan);
        assert.equal(plan.modelRoute?.payer, 'workspace-key');
        return 'Results.';
      },
    };
    assert.equal(await tryScheduledOccurrence(store, input), 'resumable');
    const waiting = (await store.getRun(SCHEDULED_OCCURRENCE))!;
    assert.equal(waiting.status, 'running');
    assert.equal(waiting.flueAgentSettlement, null);
    assert.equal((await store.getRoutine(routine.id))?.state, 'active');
    assert.equal(attempts, 1);
    assert.deepEqual(posts, []);
    old = false;
    const result = await runScheduledOccurrence(store, input);
    assert.deepEqual(result.runtimePlan, parseRoutineExecutionInitialData(waiting.flueAgentEnvelope!.initialData).runtimePlan);
    const done = (await store.getRun(waiting.id))!;
    assert.deepEqual([done.status, done.deliveryStatus, done.deliveryAttempts, attempts, posts.length],
      ['succeeded', 'delivered', 1, 2, 1]);
    assert.match(posts[0]!, /Results/);
  });
}

test('a provider served by the deployment binding has no choice to keep and is projected for a released owner', async t => {
  const { job, plan } = fixture(routeFor('cloudflare-workers-ai', 'deployment-binding')!);
  assert.equal(plan.modelRoute?.payer, 'deployment-binding');
  const { db, store, rows } = owner(true, []);
  t.after(() => db.close());
  store.enqueueInTransaction(job);
  const { runtimePlan } = await rows.freezeRuntimePlan(job.id, plan);
  assert.equal(runtimePlan.modelRoute, undefined);
  assert.equal(runtimePlan.toolSelections, undefined);
  assert.equal(runtimePlan.model, plan.model);
  releasedPlan(runtimePlan);
});

test('a frozen denial or unavailable coding model survives a later return to implicit settings', async () => {
  for (const vendor of ['anthropic', 'openai']) {
    const { plan } = fixture(key, { ...implicit, [vendor]: null });
    assert.equal(await implicitPlanForLegacyReader(plan, undefined), undefined);
  }
  const { job, plan } = fixture();
  const denied = compileRuntimePlanV2({
    turn: job.turn, assignment: job.assignment, instructions: plan.instructions, memoryEpoch: 1,
    codingWorkspace: true, codingModel: {
      model: plan.model, runtimeModel: plan.model, modelUnavailable: true,
      attribution: { role: 'coding', providerId: 'openai', source: 'pinned', fallback: false },
    },
  });
  assert.equal(await implicitPlanForLegacyReader(denied, undefined), undefined);
});

test('native engine plans cannot be projected even without stored choices', async () => {
  const subscription = { ...key, payer: 'workspace-subscription' as const, harness: 'codex' as const, connection: binding,
    tableRevision: '1/openai/workspace-subscription/codex', sendPolicyId: 'codex.v1' };
  await refuseInteractive(fixture(subscription));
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
    test(`every released-reader path preserves a stored ${vendor} ${method} choice`, () =>
      withRunPlanLane(async ({ stores }) => {
        const db = (stores.config as unknown as ConfigStoreLogic).db;
        const { identity, settings } = buildTagStateStores(db, workspaceEnv, { gatewayLeaseOwner: 'fixture' });
        const store = { db, env: workspaceEnv, identity, settings };
        if (method === 'subscription') await seedSubscription(db, vendor);
        else db.transaction(() => {
          const scope = workspaceScope(store, vendor);
          if (method === 'api_key') settings.setSetting('provider.' + vendor + '.apiKey', 'fixture');
          const candidate = keyCandidate(store, scope);
          if (method === 'api_key') assert.ok(candidate);
          saveConnection(store, { ...scope, version: 2, revision: crypto.randomUUID(),
            method: method === 'api_key' ? method : null, key: candidate });
        });
        const view = await stores.config.getModelConnection(vendor);
        assert.ok(view.revision);
        assert.equal(view.method, method === 'disconnected' ? null : method);
        await refuseInteractive(fixture());
        const getLegacyModelConnections = await releasedSelectionReader(stores.settings);
        assert.equal(await implicitPlanForLegacyReader(fixture().plan, undefined, { getLegacyModelConnections }), undefined);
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
  const { plan } = fixture();
  const empty = { ok: true, value: [null, null] };
  await withCloudflareUserAgent(async () => {
    for (const answers of [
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
      assert.equal(await implicitPlanForLegacyReader(plan, env), undefined);
    }
  });
});

test('deleting route fields without recompiling cannot pass the released revision check', () => {
  const { modelRoute, toolSelections, ...stripped } = fixture().plan;
  assert.throws(() => parseRuntimePlanV2(stripped), /harnessRevision/);
});

test('a lost receipt across Agent replacement adopts only the identical earlier creation request', async t => {
  const { job, plan: candidate } = fixture(key, implicit, true);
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
  let accepted: unknown;
  let current = false;
  const handle: AgentInstanceHandle = {
    id: instanceId,
    async dispatch(request) {
      assert.ok(typeof request !== 'string');
      if (!accepted) {
        releasedPlan(request.initialData);
        events.push('dispatch');
        accepted = structuredClone(request);
        throw new Error('receipt lost');
      }
      if (request.initialData && 'modelRoute' in (request.initialData as object)) {
        throw new SubmissionConflictError({ submissionId: 'submission' });
      }
      assert.deepEqual(request, accepted);
      return { uid: 'existing', submissionId: 'submission', acceptedAt: new Date().toISOString(), deduplicated: true };
    },
    async read() { return { uid: 'existing', submissionId: 'submission', text: 'Answered.', data: {} }; },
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
  assert.ok(accepted);
  assert.deepEqual(state.dispatchEnvelope?.initialData, plan);
  current = true;
  assert.equal((await run()).text, 'Answered.');
  assert.equal(state.dispatchReceipt?.deduplicated, true);
  assert.equal((await run()).text, 'Answered.');
  assert.deepEqual(events, ['freeze', 'stage', 'dispatch', 'receipt', 'settle']);
});
