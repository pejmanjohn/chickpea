import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { antigravityRunner } from '../src/sandbox/antigravity/runner.ts';
import { verifySlackInstallationTurnAccess } from '../src/slack/installation-execution.ts';
import { runTurn } from '../src/slack/run-turn.ts';
import { wholeTurnHost } from '../src/slack/whole-turn-driver.ts';
import { configureWorkspaceTurnHost } from '../src/slack/workspace-turn-host.ts';
import { attachStateDb } from '../src/state/schema-lifecycle.ts';
import { WorkStoreLogic } from '../src/work/store.ts';
import type { RunId } from '../src/work/types.ts';
import { peer } from './helpers/antigravity-peer.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { withWorld } from './helpers/web-chat-world.ts';

for (const scenario of [
  'ordinary', 'no preflight', 'unavailable chat', 'suspended during failed selection',
  'suspended before launch', 'new chat before reply',
]) {
  test('a workspace subscription stays in the authorized Web Chat, ' + scenario, async t => {
    const scope = { installationId: 'installation_a', workspaceId: 'T1' };
    const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation', USAGE_ESTIMATES: '1' }, scope);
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
    await withWorld(async world => {
      const { stores, membershipId, channelId } = world;
      const work = new WorkStoreLogic(attachStateDb(world.db), { env: {} });
      const agent = await stores.config.getAgent('agent_support');
      await stores.config.updateAgent(agent.id, { model: antigravityModel }, agent.revision);
      const launch = t.mock.fn(async () => peer('context').channel);
      let checkpoint: unknown;
      let changed = false;
      let admitted = false;
      const suspend = async () => {
        const member = await stores.identity.getMembership(membershipId);
        assert(member);
        await stores.identity.setMembershipAccessOverlay({
          membershipId, organizationId: member.organizationId, accessStatus: 'suspended',
        });
        changed = true;
      };
      configureWorkspaceTurnHost({
        async read() {
          if (admitted && scenario === 'suspended during failed selection') {
            await suspend();
            return;
          }
          return {
            kind: 'subscription', ...scope, profileRef: 'fixture', profileGeneration: 'first',
            selectionRevision: 's1', runnerId: 'r1', policyRevision: 'p1', catalogRevision: 'c1',
          };
        },
        catalog: async ctx => ctx.slackReaders({
          authorized: ctx.current, execute: async () => assert.fail(), reviewWithoutRead: text => text === 'ok 🌱',
        }),
        async connect(ctx, input, target, catalog) {
          assert.equal(ctx.route.memberId, membershipId);
          assert.equal(ctx.route.channelId, channelId);
          assert.equal(ctx.route.agentId, agent.id);
          const host = wholeTurnHost({
            async edit(_subject, apply) {
              const change = apply(checkpoint);
              if (change.entry) checkpoint = change.entry;
              return change.result;
            },
          }, async () => await ctx.current() ? {
            target, actorId: membershipId, route: ctx.route, turnId: ctx.turnId, conversationKey: input.conversationKey,
          } : undefined);
          const runner = antigravityRunner({
            target, catalog, launch, signal: AbortSignal.timeout(10_000), current: ctx.current, authorized: ctx.current,
            async claim(subject) {
              const execution = work.latestRunExecution(ctx.execution.runId as RunId);
              assert(execution && execution.id === ctx.execution.executionId);
              return work.claimRunExecutionInvocation({
                executionId: execution.id, fencingToken: subject.fence, invokedAt: Date.now(),
              }, () => !changed);
            },
          });
          if (scenario === 'suspended before launch') await suspend();
          return { host, runner };
        },
      });
      assert.equal((await world.send('message', 'Please acknowledge the update.', { platformEnv: env })).outcome, 'accepted');
      const [job] = world.enqueued;
      assert(job?.runId && job.assignment.workspaceTurnKey);
      admitted = true;
      const runId = job.runId as RunId;
      const installationContext = await world.resolve('T1', undefined, channelId);
      if (scenario !== 'no preflight') await verifySlackInstallationTurnAccess(installationContext, job.turn);
      if (scenario === 'unavailable chat') installationContext.confirmWebTurn = () => { throw new Error('Unavailable'); };
      let replacement: string | undefined;
      const running = runTurn(job.turn, job.assignment, env, {
        installationContext, appStores: stores, workStore: stores.work, runId, turnId: job.id, runAttempt: 1,
        usageRecordingEnabled: true, usageWriteBudgetMs: 1_500,
        agentPrompt: async () => assert.fail('a pinned subscription cannot use Flue'),
        beforeDelivery: async () => {
          if (scenario === 'new chat before reply') {
            replacement = world.logic.restart('T1', channelId, 'U1')?.channelId;
            changed = true;
          }
          return undefined;
        },
      });
      if (scenario === 'ordinary') {
        await running;
        assert.equal(launch.mock.callCount(), 1);
        assert.equal(work.getRun(runId)?.deliveryStatus, 'delivered');
        const usage = await stores.usage.getOperationByRunId(runId);
        assert.equal(usage?.operation.requesterMembershipId, membershipId);
        assert.deepEqual(usage?.measurements.map(row => row.providerRoute), ['antigravity']);
        assert.equal(world.messages().length, 2);
        assert.match(world.messages()[1]!.text, /ok 🌱/);
      } else {
        await assert.rejects(running, scenario === 'new chat before reply' ? { kind: 'authority' } : { recoveryRequired: true });
        assert.equal(launch.mock.callCount(), scenario === 'new chat before reply' ? 1 : 0);
        assert.equal(changed, scenario.startsWith('suspended') || scenario === 'new chat before reply');
        assert.equal(world.messages().length, scenario === 'new chat before reply' ? 0 : 1);
        if (scenario === 'new chat before reply') {
          assert(replacement && replacement !== channelId);
          assert.deepEqual(world.messages(replacement), []);
        }
      }
      assert.deepEqual(world.slack.asked.filter(name => /^(chat|files|reactions|assistant)\./.test(name)), []);
    });
  });
}
