import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WebClient } from '@slack/web-api';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { wakeNodeTurnRelay } from '../src/slack/node-turn-relay.ts';
import { executeTurnJob, type TurnExecutionPorts } from '../src/slack/turn-executor.ts';
import { SLACK_FIXTURES, withRunPlanLane } from './helpers/run-plan-lane.ts';

for (const executor of ['Node', 'Worker']) {
  for (const interrupted of [true, false]) {
    const scenario = interrupted ? 'a previously attempted job' : 'an error escaping the first attempt';
    test(executor + ' holds a workspace turn for reconciliation after ' + scenario, async t => {
      await withRunPlanLane(async lane => {
        const fixture = SLACK_FIXTURES[0]!;
        const turn = lane.turn(fixture);
        turn.speaker = { kind: 'chickpea_as_agent' };
        const original = await lane.assignment(fixture.agentId, fixture.place);
        const id = turn.eventId;
        const evtKey = 'evt:' + id;
        const msgKey = 'msg:' + id;
        const claims = [evtKey, msgKey, 'decision:' + msgKey];
        const state = lane.stores.slackState;
        for (const key of claims) assert(await state.claim(key));
        assert(await state.enqueueTurn!({
          id, evtKey, msgKey, turn,
          assignment: {
            ...original, runtimeContract: 'chickpea-v1', model: antigravityModel,
            agent: { ...original.agent, model: antigravityModel }, modelAttribution: { providerId: 'google', source: 'pinned' },
            workspaceTurnKey: 'workspace_turn_fixture', modelUnavailable: true,
          },
        }));
        if (interrupted) await state.recordTurnAttempt!(id, 1);

        const recordAttempt = t.mock.fn(state.recordTurnAttempt!.bind(state));
        const markRecoveryRequired = t.mock.fn(state.markTurnRecoveryRequired!.bind(state));
        const markDelivered = t.mock.fn(state.markTurnDelivered!.bind(state));
        const executeTurn = t.mock.fn(async () => { throw new Error('execution interrupted'); });
        const post = t.mock.fn(async () => ({ ok: true }));
        const client = {
          apiCall: post, chat: { postMessage: post, postEphemeral: post, update: post, startStream: post },
        } as unknown as WebClient;
        if (executor === 'Node') {
          const wake = () => wakeNodeTurnRelay(undefined, {
            work: lane.stores.work, client, executeTurn,
            state: { ...state, recordTurnAttempt: recordAttempt, markTurnRecoveryRequired: markRecoveryRequired,
              markTurnDelivered: markDelivered },
          });
          await wake();
          await wake();
        } else {
          const [job] = await state.listPendingTurns!();
          assert(job);
          const ports = {
            env: {}, slack: state, runTurn: executeTurn, config: lane.stores.config,
            resolveInstallation: async () => ({ workspaceId: turn.workspaceId, client }),
            turnJobs: { recordAttempt, markRecoveryRequired, markDelivered, markError: state.markTurnError },
          } as unknown as TurnExecutionPorts;
          const onRetry = t.mock.fn();
          assert.equal(await executeTurnJob(job, ports, { latency: { lane: 'cloudflare', executor: 'alarm' }, onRetry }), false);
          assert.equal(onRetry.mock.callCount(), 0);
        }
        assert.deepEqual(recordAttempt.mock.calls.map(call => call.arguments), interrupted ? [] : [[id, 1]]);
        assert.equal(executeTurn.mock.callCount(), interrupted ? 0 : 1);
        assert.deepEqual(markRecoveryRequired.mock.calls.map(call => call.arguments),
          [[id, 'workspace_turn_reconciliation_required']]);
        assert.equal((await state.turnJobView!(id)).status, 'recovery_required');
        assert.deepEqual(await state.listPendingTurns!(), []);
        assert.equal(markDelivered.mock.callCount(), 0);
        assert.equal(post.mock.callCount(), 0);
        for (const key of claims) assert.equal(await state.claim(key), false);
      });
    });
  }
}
