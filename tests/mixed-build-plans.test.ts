import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FlueError, SubmissionConflictError, type AgentInstanceHandle } from '@flue/runtime';

import { compileRuntimePlanV2, deriveRuntimePlanInstanceId, parseRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { parseRoutineExecutionInitialData } from '../src/agents/routine-execution-data.ts';
import { stageSlackTurnInputOnAgentObject, writeStagedTurnInput } from '../src/agents/turn-input.ts';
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
import { releasedPlan, releasedSettlement } from './helpers/mixed-build.ts';
import { runScheduledOccurrence, saveScheduledRoutine, SCHEDULED_DUE_AT } from './helpers/scheduled-occurrence.ts';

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

  test(`scheduled occurrence with ${peers} reaches one accepted dispatch`, async t => {
    const store = new SqliteRoutineStore(':memory:', () => SCHEDULED_DUE_AT);
    t.after(() => store.close());
    await saveScheduledRoutine(store, { taskText: 'Summarize changes.', provenance: null });
    let attempts = 0;
    const result = await runScheduledOccurrence(store, {
      modelRoute: routeFor('anthropic', 'workspace-key')!,
      admit(data) {
        attempts++;
        try {
          if (oldAgent) releasedPlan((data as { runtimePlan: unknown }).runtimePlan);
          parseRoutineExecutionInitialData(data);
        } catch {
          // Flue's parseCreationData rejection is before durable admission.
          throw new FlueError({ type: 'invalid_request', message: 'Request is malformed.', dev: '',
            details: 'The agent requires creation data matching its initialData schema: Routine execution creation data is invalid.. Creation data rides the instance\'s first message ({ initialData, ... } beside the message).' });
        }
      },
    });
    assert.equal(result.runtimePlan.modelRoute?.payer, oldAgent ? undefined : 'workspace-key');
    assert.equal(attempts, oldAgent ? 2 : 1);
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

test('a denied, committed or subscription choice cannot be projected onto the released plan', async () => {
  const subscription = { ...key, payer: 'workspace-subscription' as const, harness: 'codex' as const, connection: binding,
    tableRevision: '1/openai/workspace-subscription/codex', sendPolicyId: 'codex.v1' };
  for (const { job, plan } of [
    fixture(key, { ...implicit, openai: null }), fixture(key, { ...implicit, anthropic: null }),
    fixture(key, { ...implicit, anthropic: binding }), fixture(key, { ...implicit, openai: binding }),
    fixture({ ...key, connection: binding }), fixture(subscription),
  ]) {
    const { db, store, rows } = owner(true, []);
    try {
      store.enqueueInTransaction(job);
      await assert.rejects(async () => rows.freezeRuntimePlan(job.id, plan), /unknown field|lacks engine/);
      assert.equal(store.getFrozenRuntimePlan(job.id), undefined);
      const instanceId = deriveRuntimePlanInstanceId(plan);
      let calls = 0;
      await assert.rejects(stageTurnInputForDispatch({
        state: {} as SlackFlueDispatchState, turnId: job.id, message: job.turn.text,
        conversationKey: plan.conversation.continuityKey, requestedModel: plan.model,
        async stageTurnInput(input) {
          calls++;
          releasedPlan(input.runtimePlan);
        },
      }, { schemaVersion: 1, agentName: 'chickpea-slack-v2', instanceId, uid: 'existing',
        message: { kind: 'user', body: job.turn.text }, idempotencyKey: job.id },
      plan, { generation: job.id }, undefined, Date.now()),
      error => error instanceof AgentPromptFailure && error.retryable && error.status === 503);
      assert.equal(calls, 1);
    } finally { db.close(); }
  }
});

test('deleting route fields without recompiling cannot pass the released revision check', () => {
  const { modelRoute, toolSelections, ...stripped } = fixture().plan;
  assert.throws(() => parseRuntimePlanV2(stripped), /harnessRevision/);
});

test('a lost receipt across Agent replacement adopts only the identical earlier creation request', async () => {
  const { job, plan } = fixture(key, implicit, true);
  const instanceId = deriveRuntimePlanInstanceId(plan);
  const state: SlackFlueDispatchState = {
    prepare: async () => ({
      schemaVersion: 1, agentName: 'chickpea-slack-v2', instanceId, idempotencyKey: job.id, uid: null,
      message: { kind: 'user', body: job.turn.text }, initialData: plan,
    }),
    recordReceipt: async receipt => receipt,
    recordSettlement: async settlement => settlement,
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
    async stageTurnInput(input) { if (!current) releasedPlan(input.runtimePlan); },
  });
  await assert.rejects(run, error => error instanceof AgentPromptFailure && error.retryable);
  assert.ok(accepted);
  assert.deepEqual(state.dispatchEnvelope?.initialData, plan);
  current = true;
  assert.equal((await run()).text, 'Answered.');
  assert.equal(state.dispatchReceipt?.deduplicated, true);
});
