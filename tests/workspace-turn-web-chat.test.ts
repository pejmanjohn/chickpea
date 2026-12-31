import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configurePlatformFunding, resetPlatformFundingForTests, type FeePost } from '../src/config/platform-funding.ts';
import { createRunFees } from '../src/config/run-fee-state.ts';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { IdentityStoreLogic } from '../src/identity/store.ts';
import { generateCredentialKeyring, workerCredentialKeySlot } from '../src/slack/credential-keyring.ts';
import { GatewayDeploymentClient } from '../src/slack/gateway/client.ts';
import { TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import type { WebChatRequest } from '../src/web-chat/types.ts';
import { antigravityRunner } from '../src/sandbox/antigravity/runner.ts';
import { verifySlackInstallationTurnAccess } from '../src/slack/installation-execution.ts';
import { slackPresentationStatePort } from '../src/slack/presentation-state-port.ts';
import { runTurn } from '../src/slack/run-turn.ts';
import { WEB_CHAT_AGENT_FAILURE_TEXT } from '../src/slack/web-client-presenter.ts';
import { wholeTurnHost } from '../src/slack/whole-turn-driver.ts';
import { wholeTurnThreadDeclaration } from '../src/slack/whole-turn-readers.ts';
import { configureWorkspaceTurnHost, confirmWorkspaceRedelivery } from '../src/slack/workspace-turn-host.ts';
import type { WorkspaceReadPolicy } from '../src/slack/workspace-turn-readers.ts';
import { attachStateDb } from '../src/state/schema-lifecycle.ts';
import { qualifiesAsTask } from '../src/usage/run-fees.ts';
import { WorkStoreLogic } from '../src/work/store.ts';
import type { RunId } from '../src/work/types.ts';
import { peer } from './helpers/antigravity-peer.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { withWorld, type World } from './helpers/web-chat-world.ts';

// Let the mounted reader resolve a real web-bound client through the
// installation stores. Substitute only the Worker and gateway transports.
type Page = Extract<WebChatRequest, { op: 'messages' }>;
function readerBindings(t: TestContext, world: World, work: WorkStoreLogic, pages: Page[]) {
  const db = attachStateDb(world.db);
  const rows = new TurnJobStoreLogic(db);
  const identity = new IdentityStoreLogic(db);
  const keys = generateCredentialKeyring('fixture');
  const ok = async (value: unknown) => ({ ok: true, value: (await value) ?? null });
  const rpc = {
    threadRunnerTurn: ({ id }: { id: string }) => ok(rows.runnerView(id)),
    workExecute: (req: Parameters<typeof work.execute>[0]) => ok(work.execute(req)),
    identityExecute: (req: Parameters<typeof identity.execute>[0]) => ok(identity.execute(req)),
    slackTurnReadThrough: (id: string) => ok(rows.readThrough(id)),
    configGetWorkspaceInstallation: (id: string) => ok(world.stores.config.getWorkspaceInstallation(id)),
    configGetAgent: (id: string) => ok(world.stores.config.getAgent(id)),
    webChatExecute(req: WebChatRequest) {
      if (req.op === 'messages') pages.push(req);
      return ok(world.logic.execute(req));
    },
  };
  t.mock.method(GatewayDeploymentClient.prototype, 'loadBinding', () => world.gateway.loadBinding());
  t.mock.method(GatewayDeploymentClient.prototype, 'call', async (op: string) => {
    assert.equal(op, 'auth.test');
    return { user_id: 'UBOT', team_id: 'T1' };
  });
  return {
    CHICKPEA_GATEWAY_URL: 'https://fixture.invalid',
    CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: keys.currentKeyId,
    [workerCredentialKeySlot(keys.currentKeyId)]: keys.keys[keys.currentKeyId],
    TAG_STATE: { getByName: () => rpc },
  };
}

for (const scenario of [
  'ordinary', 'thread lookup', 'current Web thread', 'long memory command', 'addressed command', 'different recipient',
  'different recipient without host', 'unresolved bot', 'no preflight', 'unavailable chat', 'suspended during failed selection',
  'suspended before launch', 'lost invocation confirmation', 'new chat before reply', 'changed receipt',
]) {
  test('a workspace subscription stays in the authorized Web Chat, ' + scenario, async t => {
    const scope = { installationId: 'installation_a', workspaceId: 'T1' };
    const scoped = scenario === 'current Web thread';
    const lostClaim = scenario === 'lost invocation confirmation';
    const post = t.mock.fn(async (_fee: FeePost) => ({ kind: 'posted' as const }));
    const unexpected = t.mock.fn(async (): Promise<never> => assert.fail('Unexpected admission, charge or credit'));
    configureInstallationAdmission(async () => 'admitted');
    configurePlatformFunding({
      ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
      admit: unexpected, charge: unexpected,
      ...((scoped || lostClaim) && { postFee: post, admitTask: unexpected, creditBack: unexpected }),
    });
    t.after(() => {
      configureWorkspaceTurnHost(undefined);
      resetInstallationAdmissionForTests();
      resetPlatformFundingForTests();
    });
    await withWorld(async world => {
      const { stores, membershipId, channelId } = world;
      const work = new WorkStoreLogic(attachStateDb(world.db), { env: {} });
      const lookup = scenario === 'thread lookup' || scoped;
      const pages: Page[] = [];
      let fees: ReturnType<typeof createRunFees>;
      const env = scopeInstallationEnv({
        CHICKPEA_TENANCY: 'installation', USAGE_ESTIMATES: '1',
        ...(lookup && readerBindings(t, world, work, pages)),
      }, scope);
      const agent = await stores.config.getAgent('agent_support');
      await stores.config.updateAgent(agent.id, { model: antigravityModel }, agent.revision);
      const history = 'The update went out on Friday.';
      // Store a real root before the queued send. Reading the reply timestamp
      // alone could otherwise appear to have returned the whole thread.
      if (scoped) assert(world.logic.appendPersonMessage({
        workspaceId: scope.workspaceId, channelId, clientMessageId: 'first', text: history,
      }).ok);
      const launch = t.mock.fn(async () => lookup
        ? peer('single', undefined, 'read_slack_thread', scoped ? { limit: 2 }
          : { channel: channelId, ts: world.enqueued[0]!.turn.threadTs }).channel
        : peer('context').channel);
      const read = t.mock.fn();
      const observing = t.mock.fn();
      const redelivery = t.mock.fn(async () => true);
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
        confirmRedelivery: redelivery,
        async catalog(ctx) {
          const policy: WorkspaceReadPolicy = {
            authorized: ctx.current,
            async execute(operation) {
              assert(lookup);
              assert.equal(operation.name, 'read_slack_thread');
              if (scoped) {
                assert(fees && !qualifiesAsTask(fees.feeRun, {
                  kind: 'tool', toolName: operation.name, descriptor: undefined,
                }));
                assert.equal(pages.length, 0);
              }
              const data = JSON.parse(await operation.read());
              assert.equal(data.status, 'ok');
              assert.equal(data.conversation.id, channelId);
              assert.equal(data.threadTs, ctx.turn.threadTs);
              assert(data.messages.some((m: { text: string }) => m.text.includes('acknowledge the update')));
              if (scoped) {
                assert(data.conversation.current === true && data.conversation.kind === 'dm' && !data.nextCursor);
                assert.deepEqual(data.messages.map((m: { ts: string; text: string }) => [m.ts, m.text]), [
                  [ctx.turn.threadTs, history], [ctx.turn.messageTs, ctx.turn.text],
                ]);
              }
              read();
              return { output: JSON.stringify({ date: 'Update', code: 'received.' }), expectedReply: 'Update received.' };
            },
          };
          if (!scoped) return ctx.slackReaders({
            ...policy, includeCanvas: true, reviewWithoutRead: text => !lookup && text === 'ok 🌱',
          });
          const limited = { ...policy, webChatThreadOnly: true as const };
          assert.throws(() => ctx.slackReaders({ ...limited, includeCanvas: true }));
          assert.throws(() => ctx.slackReaders({ ...limited, reviewWithoutRead: () => true }));
          const source = ctx.slackReaders(limited);
          assert(!source.contextOnly && !source.reviewWithoutRead && !ctx.contextOnlyAvailable);
          assert.deepEqual(source.tools, [wholeTurnThreadDeclaration()]);
          assert.notEqual(ctx.turn.threadTs, ctx.turn.messageTs);
          const call = { callId: 'unused', remainingAfter: 1 };
          assert.equal(source.prepare('read_slack_thread', { ts: ctx.turn.messageTs }, call), undefined);
          assert.equal(source.prepare('read_slack_channel', { channel: channelId }, call), undefined);
          assert.equal(source.prepare('lookup_slack_user', { user: 'U1' }, call), undefined);
          assert.equal(pages.length, 0);
          assert.equal(post.mock.callCount(), 0);
          return source;
        },
        async connect(ctx, input, target, catalog) {
          assert(!catalog.tools.some(tool => tool.name === 'read_slack_canvas'));
          assert(!input.message.includes('read_slack_canvas'));
          assert.equal(ctx.route.memberId, membershipId);
          assert.equal(ctx.route.channelId, channelId);
          assert.equal(ctx.route.agentId, agent.id);
          const host = wholeTurnHost({
            async edit(_subject, apply) {
              const change = apply(checkpoint);
              if (change.entry) checkpoint = structuredClone(change.entry);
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
              const claimed = work.claimRunExecutionInvocation({
                executionId: execution.id, fencingToken: subject.fence, invokedAt: Date.now(),
              }, () => !changed);
              // The installation committed the invocation, but its response
              // never reached the runner. No guest or observer could start.
              if (lostClaim && claimed) throw new Error('Invocation confirmation lost');
              if (scoped && claimed) {
                // The synthetic host applies the existing interactive fee policy.
                fees = createRunFees({
                  installationId: scope.installationId, runKind: 'interactive', purpose: 'reply',
                  runId: ctx.execution.runId, agentId: agent.id,
                });
                assert(fees);
                await fees.beforeRequest();
                fees.postChatFee();
                assert.equal((await fees.chatFee)?.kind, 'posted');
              }
              return claimed;
            },
          });
          if (scenario === 'suspended before launch') await suspend();
          return { host, runner };
        },
      });
      const memory = scenario === 'long memory command'
        ? Array.from({ length: 290 }, (_, i) => 'Stop ' + (i + 1) + ' has a bench and a sign by the entrance.').join('\n')
        : undefined;
      if (memory) await stores.memory.putAgentMemory({ agentId: agent.id, body: memory, expectedRevision: 0 });
      const other = scenario.startsWith('different recipient');
      const message = memory ? '!memory show memory'
        : scenario === 'addressed command' ? '<@UBOT>: !memory list'
        : scenario === 'unresolved bot' ? '<!subteam^SOTHER> !memory list'
        : other ? '<@UBOT> <@UOTHER> !remember Garden — The gate opens at nine.'
        : 'Please acknowledge the update.';
      assert.equal((await world.send('message', message, { platformEnv: env })).outcome, 'accepted');
      const [job] = world.enqueued;
      assert(job?.runId && job.assignment.workspaceTurnKey);
      admitted = true;
      if (scenario === 'different recipient without host') configureWorkspaceTurnHost(undefined);
      const runId = job.runId as RunId;
      const installationContext = await world.resolve('T1', undefined, channelId);
      if (scenario !== 'no preflight') await verifySlackInstallationTurnAccess(installationContext, job.turn);
      if (scenario === 'unavailable chat') installationContext.confirmWebTurn = () => { throw new Error('Unavailable'); };
      if (scenario === 'unresolved bot') installationContext.botUserId = '';
      const flue = t.mock.fn(async () => assert.fail('a pinned subscription cannot use Flue'));
      let replacement: string | undefined;
      const running = runTurn(job.turn, job.assignment, env, {
        installationContext, appStores: stores, workStore: stores.work, runId, turnId: job.id, runAttempt: 1,
        usageRecordingEnabled: true, usageWriteBudgetMs: 1_500,
        ...(memory && { presentationState: slackPresentationStatePort(stores.slackState, env)! }),
        agentPrompt: flue,
        ...(lostClaim && { onObservationStarted: observing }),
        beforeDelivery: async () => {
          if (scenario === 'changed receipt') {
            assert.partialDeepStrictEqual(checkpoint, { checkpoint: { kind: 'settled' } });
            (checkpoint as { checkpoint: { receipt: { receiptId: string } } }).checkpoint.receipt.receiptId = 'other';
            changed = true;
          }
          if (scenario === 'new chat before reply') {
            replacement = world.logic.restart('T1', channelId, 'U1')?.channelId;
            changed = true;
          }
          return undefined;
        },
      });
      if (scenario === 'unresolved bot') {
        await assert.rejects(running, { name: 'AgentPromptFailure', retryable: false });
        assert.equal(launch.mock.callCount(), 0);
        assert.equal(work.latestRunExecution(runId), undefined);
        assert.deepEqual(world.messages().map(row => row.text), [message]);
      } else if (other || scenario === 'addressed command') {
        await running;
        assert.equal((await stores.memory.getAgentMemory(agent.id)).revision, 0);
        const dispatched = scenario === 'different recipient';
        assert.equal(launch.mock.callCount(), dispatched ? 1 : 0);
        assert.deepEqual(world.messages().map(row => row.text), [message,
          dispatched ? 'ok 🌱' : other ? WEB_CHAT_AGENT_FAILURE_TEXT : 'This Agent has no saved memory yet.',
        ]);
        const usage = await stores.usage.getOperationByRunId(runId);
        assert.deepEqual(usage?.measurements.map(row => row.providerRoute) ?? [], dispatched ? ['antigravity'] : []);
        assert.equal(work.latestRunExecution(runId)?.rawSettlementStatus, dispatched ? 'whole_turn_succeeded' : undefined);
      } else if (memory) {
        await running;
        assert.equal(launch.mock.callCount(), 0);
        assert.equal(work.latestRunExecution(runId), undefined);
        const replies = world.messages().slice(1);
        assert.equal(replies.length, 2);
        assert.equal(replies.map(row => row.text).join('\n'), '### Agent memory\n\n' + memory);
      } else if (scenario === 'ordinary' || lookup) {
        await running;
        assert.equal(launch.mock.callCount(), 1);
        assert.equal(work.getRun(runId)?.deliveryStatus, 'delivered');
        const usage = await stores.usage.getOperationByRunId(runId);
        assert.equal(usage?.operation.requesterMembershipId, membershipId);
        assert.deepEqual(usage?.measurements.map(row => row.providerRoute), ['antigravity']);
        const messages = world.messages();
        assert.equal(messages.length, scoped ? 3 : 2);
        const answer = messages.at(-1)!;
        assert.match(answer.text, lookup ? /Update received\./ : /ok 🌱/);
        const execution = work.latestRunExecution(runId)!;
        if (scoped) {
          assert.equal(answer.thread, job.turn.threadTs);
          assert.deepEqual(pages.map(p => [p.workspaceId, p.channelId, p.threadTs, p.limit]), [
            [scope.workspaceId, channelId, job.turn.threadTs, 2],
          ]);
          assert.deepEqual(post.mock.calls.map(call => call.arguments[0]), [
            { installationId: scope.installationId, runId, agentId: agent.id, tier: 'chat' },
          ]);
          assert.equal(unexpected.mock.callCount(), 0);
          assert.equal(work.listRunExecutions(runId).length, 1);
          assert.equal(work.listAuditEvents(runId).filter(e => e.eventType === 'work.execution_invoked').length, 1);
          assert.equal(usage?.measurements[0]?.totalTokens, 21);
          assert.equal(usage?.measurements[0]?.billingRunId, runId);
        }
        assert.equal(await confirmWorkspaceRedelivery({
          env, turn: job.turn, assignment: job.assignment, turnId: job.id,
          execution: { runId, executionId: execution.id, fence: execution.fencingToken },
          approvedOutput: answer.text, renderedPayload: '{}',
        }), false);
        assert.equal(redelivery.mock.callCount(), 0);
      } else {
        await assert.rejects(running, { recoveryRequired: true });
        const completed = scenario === 'new chat before reply' || scenario === 'changed receipt';
        assert.equal(launch.mock.callCount(), completed ? 1 : 0);
        assert.equal(changed, scenario.startsWith('suspended') || completed);
        if (lostClaim) {
          assert.partialDeepStrictEqual(checkpoint, { checkpoint: { kind: 'uncertain' } });
          assert.equal(observing.mock.callCount(), 0);
          assert.equal(post.mock.callCount(), 0);
          assert.equal(unexpected.mock.callCount(), 0);
          assert.deepEqual(world.messages().map(row => row.text), [message]);
          assert.equal(work.getRun(runId)?.deliveryStatus, 'not_ready');
          assert(work.hasUndeliveredWorkspaceHistory(runId, false));
          const [attempt, extra] = work.listRunExecutions(runId);
          assert(!extra && attempt?.modelInvocationStatus === 'invoked' && attempt.outcome === 'pending');
          const usage = await stores.usage.getOperationByRunId(runId);
          assert.equal(usage?.operation.status, 'admitted');
          assert.deepEqual(usage?.measurements, []);
        }
        if (completed) {
          assert.equal(work.latestRunExecution(runId)?.rawSettlementStatus, 'whole_turn_succeeded');
          assert.notEqual(work.getRun(runId)?.deliveryStatus, 'delivered');
          const usage = await stores.usage.getOperationByRunId(runId);
          assert.deepEqual(usage?.measurements.map(row => row.providerRoute), ['antigravity']);
        }
        assert.equal(world.messages().length, scenario === 'new chat before reply' ? 0 : 1);
        if (scenario === 'new chat before reply') {
          assert(replacement && replacement !== channelId);
          assert.deepEqual(world.messages(replacement), []);
        }
      }
      assert.equal(flue.mock.callCount(), 0);
      assert.equal(read.mock.callCount(), lookup ? 1 : 0);
      assert.deepEqual(world.slack.asked.filter(name => /^(chat|files|reactions|assistant|conversations)\./.test(name)), []);
    });
  });
}
