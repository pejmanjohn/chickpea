import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import type { RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { installation, withCompiler, type Scenario } from './fixtures/released-plans/compiler.ts';
import { sqlStorage } from './helpers/agent-object-sql.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { releasedPlan, releasedSettlement } from './helpers/mixed-build.ts';

// The ordinary suite uses the generated field gates. Point RELEASED_SOURCE at an
// archive to also reopen both SQLite files with that revision's own readers.
async function build(root?: string) {
  const src = root ? pathToFileURL(join(root, 'src') + '/') : new URL('../src/', import.meta.url);
  return {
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
  return { db, sql, rows: new owner.jobs.TurnJobStoreLogic(db), close() { db.close(); sql.db.close(); } };
}

async function answer(state: ReturnType<typeof open>, plan: RuntimePlanV2, index: number,
  runner: Build, agent: Build, check = false) {
  const { rows, sql } = state;
  const { channelId, workspaceId, threadTs, continuityKey } = plan.conversation;
  const id = 'turn' + index;
  const events: string[] = [];
  const turn = { workspaceId, channelId, eventId: id, text: index ? 'Remember this and send a file.' : 'Summarize.',
    userId: 'requester', messageTs: stamp(index), threadTs, contextMode: 'thread' as const,
    source: channelId.startsWith('D') ? 'dm_message' as const : 'app_mention' as const };
  const configured = { id: plan.agentId, kind: 'user' as const, revision: 1, name: 'Example', instructions: 'Answer.',
    enabled: true, skills: [], mcpServers: [], apiConnections: [], repositories: [] };
  rows.enqueueInTransaction({ id, evtKey: id, msgKey: id, turn,
    assignment: { workspaceId, channelId, agentId: configured.id, agent: configured, model: plan.model } });
  events.push('freeze');
  if (check) releasedPlan(plan);
  const { runtimePlan, instanceId } = rows.freezeRuntimePlan(id, plan);
  const submissionId = await runner.agent.slackTurnSubmissionId(instanceId, id);
  const env = { AGENT: { idFromName: () => instanceId, get: () => ({
    async chickpeaStageTurnInput(json: string) {
      events.push('stage');
      if (check) releasedPlan(JSON.parse(json).runtimePlan);
      agent.agent.writeStagedTurnInput(sql, json, Date.now());
    },
  }) } };
  const result = await withCloudflareUserAgent(() => runner.dispatch.promptSlackThreadAgent({
    turnId: id, message: turn.text, conversationKey: continuityKey, runtimePlan, requestedModel: plan.model,
    state: {
      prepare: (...args) => rows.prepareFlueDispatch(id, ...args),
      reconcileExistingInstance: () => assert.fail(),
      recordReceipt(receipt) { events.push('receipt'); return rows.recordFlueReceipt(id, receipt); },
      recordSettlement(value) { events.push('settle'); return rows.recordFlueSettlement(id, value); },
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
      async read() { return { uid, submissionId, text: 'Answered.', data: {},
        metadata: { fileRepairRequested: false, workspaceChangeToolsKept: true } }; },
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
      const plan = await owner.compile(scenario);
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
        const problems: string[] = [];
        for (const id of ['turn0', 'turn1']) {
          for (const read of [
            () => released.agent.parseSlackTurnInput(released.agent.readStagedTurnInputJson(sql, id)),
            () => rows.getFrozenRuntimePlan(id),
            () => rows.getDispatchEnvelope(id),
            () => rows.getFlueSettlement(id),
          ]) {
            try { read(); } catch (error) { problems.push(id + ' ' + String(error)); }
          }
        }
        assert.deepEqual(problems, []);
        for (const id of ['turn0', 'turn1']) {
          const json = released.agent.readStagedTurnInputJson(sql, id)!;
          const input = released.agent.parseSlackTurnInput(json);
          releasedPlan(input.runtimePlan);
          assert.deepEqual(input.runtimePlan, plan);
          assert.deepEqual(rows.getFrozenRuntimePlan(id)?.runtimePlan, plan);
          assert.equal(rows.getDispatchEnvelope(id)?.instanceId, instance);
          const receipt = rows.getFlueReceipt(id)!;
          assert.equal(rows.matchFlueObservation(instance, receipt.submissionId)?.turnJobId, id);
          releasedSettlement(rows.getFlueSettlement(id)!);
        }
        assert.deepEqual(rows.getThreadContinuation(key, instance, stamp(2))?.runtimePlan, plan);
        if (plan.actorMembershipId) assert.deepEqual(rows.getBoundRuntimePlan(key, stamp(2), plan.actorMembershipId, plan.agentId), plan);
        await answer(previous, plan, 2, released, released);
      } finally { previous.close(); }
    } finally { owner.db.close(); rmSync(dir, { recursive: true, force: true }); }
  }));
