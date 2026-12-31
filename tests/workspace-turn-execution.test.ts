import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WebClient } from '@slack/web-api';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { describeProviderKeySources } from '../src/config/provider-keys.ts';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { antigravityRunner } from '../src/sandbox/antigravity/runner.ts';
import { runTurn } from '../src/slack/run-turn.ts';
import { AGENT_FAILURE_TEXT } from '../src/slack/web-client-presenter.ts';
import { wholeTurnHost } from '../src/slack/whole-turn-driver.ts';
import { wholeTurnReaders } from '../src/slack/whole-turn-readers.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import { admitWorkspaceTurn, configureWorkspaceTurnHost } from '../src/slack/workspace-turn-host.ts';
import { localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { ShadowWorkLifecycle } from '../src/work/lifecycle.ts';
import { workspaceIdentity } from './fixtures/engine-binding.ts';
import { peer } from './helpers/antigravity-peer.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { SLACK_FIXTURES, withRunPlanLane, WORKSPACE } from './helpers/run-plan-lane.ts';

const installationId = 'installation_workspace';
const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation', USAGE_ESTIMATES: '1' }, { installationId });

for (const scenario of [
  'ordinary', 'replaced', 'stop before launch', 'stop during observation', 'stop before reply',
  'lost result', 'read unavailable', 'lost settlement acknowledgement', 'detach',
  'stop without a local ending', 'rejected terminal report', 'lost rejection acknowledgement',
]) {
  test('a workspace DM uses Antigravity without Flue or a Google key, ' + scenario, async t => {
    configureInstallationAdmission(async () => 'admitted');
    configurePlatformFunding({
      ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
      admit: async () => assert.fail(), charge: async () => assert.fail(),
    });
    t.after(() => {
      configureWorkspaceTurnHost(undefined);
      resetInstallationAdmissionForTests();
      resetPlatformFundingForTests();
    });
    await withRunPlanLane(async lane => {
      // The synchronous launch claim and the ordinary Work and usage ports share one database.
      const state = await workspaceIdentity(lane.stores.config, WORKSPACE);
      const stores = localGatewayAppStores(state);
      const { work } = state;
      const fixture = SLACK_FIXTURES[0]!;
      const turn = lane.turn(fixture);
      const { resolution } = state.identity.provisionSlackMember({ slackTeamId: WORKSPACE, slackUserId: turn.userId });
      turn.actorMembershipId = resolution.membership.id;
      turn.speaker = { kind: 'chickpea_as_agent' };
      turn.text = 'Please acknowledge the update.';
      turn.messageTs = turn.threadTs = String(Math.floor(Date.now() / 1000) - 10) + '.000100';
      const agent = await stores.config.getAgent(fixture.agentId);
      await stores.config.updateAgent(agent.id, { model: antigravityModel }, agent.revision);
      const original = await lane.assignment(agent.id, fixture.place);
      assert.equal((await describeProviderKeySources(env, stores.settings)).google, 'missing');

      let profileGeneration = 'first';
      let checkpoint: unknown;
      let seals = 0;
      const stopWithoutEnding = scenario === 'stop without a local ending';
      const lostRejection = scenario === 'lost rejection acknowledgement';
      const invalidReport = scenario === 'rejected terminal report' || lostRejection;
      let stopped = scenario === 'stop before launch';
      const observing = new AbortController();
      const stop = t.mock.fn();
      const local = peer('context');
      const launch = t.mock.fn(async () => local.channel);
      let offered: object | undefined;
      const released: object[] = [];
      const events: string[] = [];
      const settle = ShadowWorkLifecycle.prototype.settled;
      t.mock.method(ShadowWorkLifecycle.prototype, 'settled', async function (this: ShadowWorkLifecycle) {
        await settle.call(this);
        events.push('work settled');
      });
      configureWorkspaceTurnHost({
        read: async () => ({
          kind: 'subscription', installationId, workspaceId: WORKSPACE, profileRef: 'fixture', profileGeneration,
          selectionRevision: 's1', runnerId: 'r1', policyRevision: 'p1', catalogRevision: 'c1',
        }),
        async catalog(ctx) {
          offered = ctx;
          return wholeTurnReaders({
            service: async () => assert.fail(), execute: async () => assert.fail(),
            reviewWithoutRead: text => text === 'ok 🌱',
          });
        },
        release(ctx) {
          released.push(ctx);
          events.push('release');
          throw new Error('Synthetic cleanup failure');
        },
        async connect(ctx, input, target, catalog) {
          assert.equal(ctx, offered);
          assert.equal(ctx.route.memberId, resolution.membership.id);
          assert(input.message.includes(turn.text));
          const host = wholeTurnHost({
            async edit(subject, apply) {
              assert.deepEqual(subject, target);
              const change = apply(checkpoint);
              if (change.entry) checkpoint = change.entry;
              if (change.entry?.checkpoint.kind === 'settled') {
                seals++;
                // The installation committed the answer, but the driver never heard back.
                if (scenario === 'lost settlement acknowledgement') throw new Error('Lost acknowledgement');
              }
              if (lostRejection && change.entry?.checkpoint.kind === 'rejected') throw new Error('Lost acknowledgement');
              return change.result;
            },
          }, async () => await ctx.current() ? {
            target, actorId: resolution.membership.id, route: ctx.route, turnId: ctx.turnId,
            conversationKey: input.conversationKey,
          } : undefined);
          const read = host.readSettlement;
          host.readSettlement = async subject => {
            try {
              if (scenario === 'read unavailable') throw new Error('Store unavailable');
              return await read.call(host, subject);
            } finally {
              events.push('checked');
            }
          };
          const runner = antigravityRunner({
            target, catalog, launch, signal: AbortSignal.timeout(10_000), current: ctx.current, authorized: ctx.current,
            async claim(subject, message) {
              const execution = work.latestRunExecution(run.id);
              assert(execution && execution.id === ctx.execution.executionId);
              assert.equal(message, input.message);
              return work.claimRunExecutionInvocation({
                executionId: execution.id, fencingToken: subject.fence, invokedAt: Date.now(),
              }, () => profileGeneration === ctx.route.profileGeneration);
            },
          });
          if (invalidReport) {
            const observe = runner.observe;
            runner.observe = async (...args) => ({ ...await observe(...args), text: '' });
          }
          return { host, runner: { ...runner, async stop(subject) {
            assert.deepEqual(subject, target);
            stop();
            await runner.stop(subject);
          } } };
        },
      });
      const assignment = await admitWorkspaceTurn({ ...original, runtimeContract: 'chickpea-v1' }, env);
      assert(assignment?.workspaceTurnKey);
      assert.equal(assignment.modelCredential, undefined);
      const { run } = work.admitShadowRun(prepareSlackShadowAdmission({
        turn, assignment, sourceVisibility: 'private', admittedAt: Date.now(),
      }));
      if (scenario === 'replaced') profileGeneration = 'replacement';

      const replies: string[] = [];
      const ok = async () => ({ ok: true });
      const history = async () => ({ ok: true, messages: [] });
      const client = {
        apiCall: ok, assistant: { threads: { setStatus: ok } }, conversations: { history, replies: history },
        chat: {
          startStream: async ({ markdown_text }: { markdown_text: string }) => {
            replies.push(markdown_text);
            events.push('sent');
            return { ok: true, ts: '1800000000.000200' };
          },
          stopStream: ok,
        },
      } as unknown as WebClient;
      const finish = t.mock.fn(async () => ({ stopperUserId: turn.userId, unread: 0, pullRequests: [], windingDown: false }));
      const running = runTurn(turn, assignment, env, {
        client, appStores: stores, workStore: stores.work, runId: run.id, turnId: turn.eventId,
        usageRecordingEnabled: true, usageWriteBudgetMs: 250,
        observationSignal: observing.signal,
        workspaceStopRecorded: async () => stopped,
        // A ledger executor owns the stopped ending outside runTurn.
        ...(!stopWithoutEnding && { stopEnding: { finish } }),
        onObservationStarted() {
          stopped = stopWithoutEnding || scenario === 'stop during observation';
          if (stopped || scenario === 'detach') observing.abort();
          if (scenario === 'detach') events.push('detached');
        },
        beforeDelivery: async () => {
          if (scenario === 'stop before reply') stopped = true;
          if (scenario === 'lost result') {
            assert.partialDeepStrictEqual(checkpoint, { checkpoint: { kind: 'settled' } });
            checkpoint = undefined;
          }
          return undefined;
        },
      }).finally(() => {
        assert.equal(!!offered, scenario !== 'replaced');
        assert.equal(released.length, offered ? 1 : 0);
        if (offered) assert.equal(released[0], offered);
        if (scenario === 'ordinary') assert.deepEqual(events, ['checked', 'sent', 'work settled', 'release']);
        if (scenario === 'detach') assert.deepEqual(events, ['detached', 'work settled', 'release']);
        if (scenario === 'lost result' || scenario === 'read unavailable') {
          assert.deepEqual(events, ['checked', 'work settled', 'release']);
        }
      });
      if (scenario === 'lost result' || scenario === 'read unavailable') {
        await assert.rejects(running, { recoveryRequired: true });
        assert.equal(launch.mock.callCount(), 1);
        if (scenario === 'lost result') assert.equal(checkpoint, undefined);
        else assert.partialDeepStrictEqual(checkpoint, { checkpoint: { kind: 'settled' } });
        assert.deepEqual(replies, []);
        assert.equal(work.latestRunExecution(run.id)?.rawSettlementStatus, 'whole_turn_succeeded');
        assert.notEqual(work.getRun(run.id)?.deliveryStatus, 'delivered');
        const usage = await stores.usage.getOperationByRunId(run.id);
        assert.deepEqual(usage?.measurements.map(row => row.totalTokens), [21]);
        return;
      }
      if (stopWithoutEnding || invalidReport) {
        await assert.rejects(running, { recoveryRequired: true });
        assert.equal(stop.mock.callCount(), Number(stopWithoutEnding));
        assert.equal(finish.mock.callCount(), 0);
        if (invalidReport) assert.equal(launch.mock.callCount(), 1);
        assert.equal(seals, 0);
        assert.partialDeepStrictEqual(checkpoint, { checkpoint: { kind: stopWithoutEnding ? 'stopped' : 'rejected' } });
        assert.deepEqual(replies, []);
        assert.notEqual(work.getRun(run.id)?.deliveryStatus, 'delivered');
        const usage = await stores.usage.getOperationByRunId(run.id);
        assert(usage);
        if (lostRejection) {
          assert.equal(usage.operation.status, 'admitted');
          assert.deepEqual(usage.measurements, []);
        } else {
          assert.equal(usage.operation.status, 'failed');
          assert.deepEqual(usage.measurements.map(row => [row.operationStatus, row.billingRunId]), [['failed', run.id]]);
        }
        return;
      }
      if (scenario === 'detach' || scenario === 'lost settlement acknowledgement') {
        await assert.rejects(running, { recoveryRequired: true });
        assert.equal(stop.mock.callCount(), 0);
        assert.equal(finish.mock.callCount(), 0);
        assert.deepEqual(replies, []);
        assert.notEqual(work.getRun(run.id)?.deliveryStatus, 'delivered');
        const executions = work.listRunExecutions(run.id);
        assert.equal(executions.length, 1);
        assert.equal(executions[0]?.modelInvocationStatus, 'invoked');
        assert.equal(executions[0]?.rawSettlementStatus, null);
        if (scenario === 'lost settlement acknowledgement') {
          assert.equal(launch.mock.callCount(), 1);
          assert.equal(seals, 1);
          assert.partialDeepStrictEqual(checkpoint, {
            checkpoint: { kind: 'settled', answer: { text: 'ok 🌱', usage: { totalTokens: 21 } } },
          });
        }
        const usage = await stores.usage.getOperationByRunId(run.id);
        assert(usage);
        assert.equal(usage.operation.status, 'admitted');
        assert.deepEqual(usage.measurements, []);
        return;
      }
      await running;
      const executions = work.listRunExecutions(run.id);
      const usage = await stores.usage.getOperationByRunId(run.id);
      if (scenario.startsWith('stop ')) {
        assert.equal(stop.mock.callCount(), 1);
        assert.equal(finish.mock.callCount(), 1);
        assert.equal(replies.length, 1);
        assert.match(replies[0]!, /Stopped by/);
        assert.doesNotMatch(replies[0]!, /ok 🌱/);
        if (scenario === 'stop before launch') assert.equal(launch.mock.callCount(), 0);
        assert.equal(executions[0]?.rawSettlementStatus,
          scenario === 'stop before reply' ? 'whole_turn_succeeded' : 'whole_turn_stopped');
        return;
      }
      assert.equal(stop.mock.callCount(), 0);
      assert.equal(finish.mock.callCount(), 0);
      if (scenario === 'replaced') {
        assert.deepEqual(replies, [AGENT_FAILURE_TEXT]);
        assert.equal(launch.mock.callCount(), 0);
        assert.deepEqual(executions, []);
        assert.equal(usage, undefined);
        return;
      }
      assert.deepEqual(replies, ['ok 🌱']);
      assert.equal(launch.mock.callCount(), 1);
      assert.equal(work.getRun(run.id)?.deliveryStatus, 'delivered');
      assert.equal(executions.length, 1);
      const [execution] = executions;
      assert(execution);
      assert.deepEqual([execution.flueInstanceRef, execution.flueSubmissionRef, execution.modelCredentialRef], [null, null, null]);
      assert.deepEqual([execution.modelInvocationStatus, execution.rawSettlementStatus], ['settled', 'whole_turn_succeeded']);
      assert(usage);
      assert.equal(usage.operation.requesterMembershipId, resolution.membership.id);
      assert.equal(usage.measurements.length, 1);
      const [row] = usage.measurements;
      assert(row);
      assert.deepEqual([row.runExecutionId, row.billingRunId, row.providerRoute], [execution.id, run.id, 'antigravity']);
      assert.deepEqual([row.totalTokens, row.estimateCompleteness, row.estimateAmountMicros], [21, 'not_priced', null]);
    });
  });
}
