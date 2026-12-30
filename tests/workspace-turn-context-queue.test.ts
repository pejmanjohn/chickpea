import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ErrorCode, type WebClient } from '@slack/web-api';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { isolatedAntigravityRunner } from '../src/sandbox/antigravity/isolated-runner.ts';
import { runIsolatedAntigravityTurn } from '../src/sandbox/antigravity/isolated-turn.ts';
import { runTurn } from '../src/slack/run-turn.ts';
import { AGENT_FAILURE_TEXT } from '../src/slack/web-client-presenter.ts';
import { wholeTurnHost } from '../src/slack/whole-turn-driver.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import { admitWorkspaceTurn, configureWorkspaceTurnHost } from '../src/slack/workspace-turn-host.ts';
import { localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { workspaceIdentity } from './fixtures/engine-binding.ts';
import { peer } from './helpers/antigravity-peer.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { SLACK_FIXTURES, withRunPlanLane, WORKSPACE } from './helpers/run-plan-lane.ts';

const installationId = 'installation_context';
const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId });

for (const scenario of ['complete', 'post fallback', 'prior image', 'unreadable file', 'file label', 'degraded', 'truncated'] as const) {
  test('runTurn checks the original Slack context before a tool-free connection, ' + scenario, async t => {
    const unexpected = t.mock.fn(async (): Promise<never> => assert.fail('Unexpected model charge or admission'));
    configureInstallationAdmission(async () => 'admitted');
    configurePlatformFunding({
      ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer', admit: unexpected, charge: unexpected,
    });
    t.after(() => {
      configureWorkspaceTurnHost(undefined);
      resetInstallationAdmissionForTests();
      resetPlatformFundingForTests();
    });
    await withRunPlanLane(async lane => {
      const state = await workspaceIdentity(lane.stores.config, WORKSPACE);
      const stores = localGatewayAppStores(state);
      const fixture = SLACK_FIXTURES[0]!;
      const turn = lane.turn(fixture);
      const { resolution } = state.identity.provisionSlackMember({ slackTeamId: WORKSPACE, slackUserId: turn.userId });
      turn.actorMembershipId = resolution.membership.id;
      turn.speaker = { kind: 'chickpea_as_agent' };
      turn.interactionIntent = { disposition: 'reply', reason: 'substantive_request' };
      turn.text = 'Please acknowledge the garden plan.';
      const now = Math.floor(Date.now() / 1000);
      turn.threadTs = (now - 20) + '.000100';
      turn.messageTs = (now - 10) + '.000300';
      const agent = await stores.config.getAgent(fixture.agentId);
      await stores.config.updateAgent(agent.id, { model: antigravityModel }, agent.revision);
      const original = await lane.assignment(agent.id, fixture.place);
      const prepare = t.mock.fn(() => undefined);
      const reviewWithoutRead = t.mock.fn((text: string) => text === 'ok 🌱');
      const availability: boolean[] = [];
      const connections: string[] = [];
      configureWorkspaceTurnHost({
        read: async () => ({
          kind: 'subscription', installationId, workspaceId: WORKSPACE, profileRef: 'fixture', profileGeneration: 'first',
          selectionRevision: 's1', runnerId: 'r1', policyRevision: 'p1', catalogRevision: 'c1',
        }),
        async catalog(ctx) {
          availability.push(ctx.contextOnlyAvailable);
          // Request the same mode even when unavailable. The runtime must enforce it.
          return { contextOnly: true, tools: [], prepare, reviewWithoutRead };
        },
        async connect(ctx, input, target, approved) {
          connections.push(input.message);
          let checkpoint: unknown;
          const host = wholeTurnHost({
            async edit(_, apply) {
              const change = apply(checkpoint);
              if (change.entry) checkpoint = change.entry;
              return change.result;
            },
          }, async () => await ctx.current() ? {
            target, actorId: ctx.route.memberId, route: ctx.route, turnId: ctx.turnId, conversationKey: input.conversationKey,
          } : undefined);
          const runner = isolatedAntigravityRunner({
            target, catalog: approved, signal: AbortSignal.timeout(10_000), current: ctx.current, authorized: ctx.current,
            async claim(subject) {
              const execution = state.work.latestRunExecution(run.id);
              assert(execution && execution.id === ctx.execution.executionId);
              return state.work.claimRunExecutionInvocation({
                executionId: execution.id, fencingToken: subject.fence, invokedAt: Date.now(),
              }, () => true);
            },
            execute: (request, access) => runIsolatedAntigravityTurn(request, {
              ...access, launch: async () => peer('context').channel,
            }),
          });
          return { host, runner };
        },
      });
      const assignment = await admitWorkspaceTurn({ ...original, runtimeContract: 'chickpea-v1' }, env);
      assert(assignment?.workspaceTurnKey);
      const { run } = state.work.admitShadowRun(prepareSlackShadowAdmission({
        turn, assignment, sourceVisibility: 'private', executionAuthority: 'ledger', admittedAt: Date.now(),
      }));
      const claim = state.work.claimNextInteractiveRun({
        ownerId: 'fixture', authorityEpoch: 1, claimedAt: Date.now(), leaseDurationMs: 60_000,
      });
      assert(claim && claim.run.id === run.id);
      const prepared = t.mock.method(state.work, 'prepareRunInput');
      const replies = t.mock.fn(async () => {
        if (scenario === 'degraded') throw new Error('Thread unavailable');
        // Raw inventory survives a row without an identifiable author. Conversely,
        // an external file has a visible label but no local file or image record.
        const prior = { ts: (now - 15) + '.000200', thread_ts: turn.threadTs };
        const uploads = scenario === 'prior image'
          ? [{ ...prior, files: [{ id: 'F1GARDEN', name: 'garden.png', mimetype: 'image/png' }] }]
          : scenario === 'unreadable file'
            ? [{ ...prior, files: [{ id: 'F1GARDEN', name: 'garden.bin', mimetype: 'application/octet-stream' }] }]
            : scenario === 'file label'
              ? [{ ...prior, user: turn.userId, files: [{ id: 'F1GARDEN', name: 'garden.txt', mode: 'external' }] }]
              : [];
        return { ok: true, messages: [
          { ts: turn.threadTs, user: turn.userId, text: 'Plant the herbs on Friday.' },
          ...uploads,
          { ts: turn.messageTs, thread_ts: turn.threadTs, user: turn.userId, text: turn.text },
        ], ...(scenario === 'truncated' && { response_metadata: { next_cursor: 'more' } }) };
      });
      const complete = scenario === 'complete' || scenario === 'post fallback';
      const sent: string[] = [];
      const posts: unknown[][] = [];
      const ok = async () => ({ ok: true });
      const client = {
        apiCall: ok, assistant: { threads: { setStatus: ok } }, conversations: { replies },
        chat: {
          async startStream({ markdown_text }: { markdown_text: string }) {
            if (scenario === 'post fallback') {
              throw Object.assign(new Error('Streaming unavailable'), { code: ErrorCode.PlatformError });
            }
            sent.push(markdown_text);
            return { ok: true, ts: now + '.000400' };
          },
          stopStream: ok,
          async postMessage({ blocks }: { blocks: unknown[] }) {
            posts.push(blocks);
            return { ok: true, ts: now + '.000400' };
          },
        },
      } as unknown as WebClient;
      await runTurn(turn, assignment, env, {
        installationContext: {
          workspaceId: WORKSPACE, botUserId: 'UBOT', transportMode: 'direct', sharedAppReads: scenario === 'truncated', client,
        },
        appStores: stores, workStore: stores.work, runId: run.id, turnId: turn.eventId, usageRecordingEnabled: false,
        executionAuthority: 'ledger', runFencingToken: claim.fencingToken, runAttempt: 1,
      });
      assert.equal(replies.mock.callCount(), 1);
      const first = prepared.mock.calls[0];
      assert(first?.result?.preparedNow);
      const prompt = first.arguments[0].body;
      assert(prompt.includes(turn.text));
      assert.doesNotMatch(prompt, /up to three follow-ups|CHICKPEA_SELF_MENTION/);
      assert.doesNotMatch(prompt, /handle=file:|garden[.](png|bin)/);
      assert.equal(prompt.includes('garden.txt'), scenario === 'file label');
      assert.equal(prompt.includes('Thread context is incomplete'), scenario === 'degraded' || scenario === 'truncated');
      assert.deepEqual(availability, [complete]);
      assert.equal(prepare.mock.callCount(), 0);
      assert.equal(unexpected.mock.callCount(), 0);
      assert.equal(posts.length, scenario === 'post fallback' ? 1 : 0);
      if (complete) {
        assert.equal(connections.length, 1);
        assert.match(connections[0]!, /Plant the herbs on Friday[.]/);
        assert.match(connections[0]!, /no tools are available/);
        assert.match(connections[0]!, /one complete Markdown reply/);
        assert.equal(reviewWithoutRead.mock.callCount(), 1);
        if (scenario === 'post fallback') {
          assert.deepEqual(sent, []);
          assert.deepEqual(posts[0]?.[0], { type: 'markdown', text: 'ok 🌱' });
          assert.partialDeepStrictEqual(posts[0]?.[1], { type: 'context' });
        } else {
          assert.deepEqual(sent, ['ok 🌱']);
        }
      } else {
        const execution = state.work.latestRunExecution(run.id);
        assert.equal(execution?.outcome, 'not_submitted');
        assert.equal(execution.modelInvocationStatus, 'not_invoked');
        assert.equal(execution.rawSettlementStatus, 'model_not_invoked');
        assert.deepEqual(connections, []);
        assert.equal(reviewWithoutRead.mock.callCount(), 0);
        assert.deepEqual(sent, [AGENT_FAILURE_TEXT]);
      }
    });
  });
}
