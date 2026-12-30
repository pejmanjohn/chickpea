import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WebClient } from '@slack/web-api';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { antigravityModel } from '../src/config/whole-turn-selection.ts';
import { MAX_READS, type ApprovedReadCatalog } from '../src/sandbox/antigravity/read-catalog.ts';
import { StateStoreUnavailable } from '../src/slack/flue-dispatch.ts';
import { runTurn } from '../src/slack/run-turn.ts';
import { READ_SLACK_FILE_TOOL_NAME } from '../src/slack/thread-files.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import { admitWorkspaceTurn, configureWorkspaceTurnHost } from '../src/slack/workspace-turn-host.ts';
import { localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { workspaceIdentity } from './fixtures/engine-binding.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { SLACK_FIXTURES, withRunPlanLane, WORKSPACE } from './helpers/run-plan-lane.ts';

test('runTurn offers thread files only to the writer of an identical prepared prompt', async t => {
  const installationId = 'installation_files';
  const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId });
  const unexpected = t.mock.fn(async (): Promise<never> => assert.fail('no launch, file access or charge'));
  const catalogs: ApprovedReadCatalog[] = [];
  configureInstallationAdmission(async () => 'admitted');
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer', admit: unexpected, charge: unexpected,
  });
  configureWorkspaceTurnHost({
    read: async () => ({
      kind: 'subscription', installationId, workspaceId: WORKSPACE, profileRef: 'fixture', profileGeneration: 'first',
      selectionRevision: 's1', runnerId: 'r1', policyRevision: 'p1', catalogRevision: 'c1',
    }),
    async catalog(ctx) {
      catalogs.push(ctx.fileReaders({
        authorized: unexpected, confirmInventory: unexpected, execute: unexpected, screen: unexpected, review: unexpected,
      }));
      // Interrupt preparation before a runner can claim the execution.
      throw new StateStoreUnavailable();
    },
    connect: unexpected,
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
    turn.text = 'Compare the two notes.';
    const now = Math.floor(Date.now() / 1000);
    turn.threadTs = (now - 20) + '.000100';
    turn.messageTs = (now - 10) + '.000200';
    turn.attachments = [{ fileId: 'F1CURRENT' }];
    turn.attachmentIntake = { status: 'ok', count: 1 };
    const agent = await stores.config.getAgent(fixture.agentId);
    await stores.config.updateAgent(agent.id, { model: antigravityModel }, agent.revision);
    const original = await lane.assignment(agent.id, fixture.place);
    const assignment = await admitWorkspaceTurn({ ...original, runtimeContract: 'chickpea-v1' }, env);
    assert(assignment?.workspaceTurnKey);
    const { run } = state.work.admitShadowRun(prepareSlackShadowAdmission({
      turn, assignment, sourceVisibility: 'private', executionAuthority: 'ledger', admittedAt: Date.now(),
    }));
    const claim = state.work.claimNextInteractiveRun({
      ownerId: 'fixture', authorityEpoch: 1, claimedAt: Date.now(), leaseDurationMs: 60_000,
    });
    assert(claim && claim.run.id === run.id);
    const prepare = t.mock.method(state.work, 'prepareRunInput');
    const ok = async () => ({ ok: true });
    const files = (id: string) => [{ id, name: 'notes.txt', size: 17, mimetype: 'text/plain' }];
    // Slack now supplies a different earlier upload with the same visible label.
    for (const prior of ['F1ORIGINAL', 'F1REPLACED']) {
      const replies = t.mock.fn(async () => ({ ok: true, messages: [
        { ts: turn.threadTs, user: turn.userId, text: 'Earlier note.', files: files(prior) },
        { ts: turn.messageTs, thread_ts: turn.threadTs, user: turn.userId, text: turn.text, files: files('F1CURRENT') },
      ] }));
      const client = { apiCall: ok, assistant: { threads: { setStatus: ok } }, conversations: { replies } } as unknown as WebClient;
      await assert.rejects(runTurn(turn, assignment, env, {
        installationContext: { workspaceId: WORKSPACE, botUserId: 'UBOT', transportMode: 'direct', sharedAppReads: false, client },
        appStores: stores, workStore: stores.work, runId: run.id, turnId: turn.eventId, usageRecordingEnabled: false,
        executionAuthority: 'ledger', runFencingToken: claim.fencingToken, runAttempt: 1,
      }), StateStoreUnavailable);
      assert.equal(replies.mock.callCount(), 1);
    }

    const [first, second] = prepare.mock.calls;
    assert(first?.result?.preparedNow && second?.result && !second.result.preparedNow);
    assert.equal(first.result.preparedInputRef, second.result.preparedInputRef);
    assert.match(first.arguments[0].body, /handle=file:1 [|] filename=notes[.]txt/);
    assert.equal(first.arguments[0].body, second.arguments[0].body);
    assert.equal(catalogs.length, 2);
    assert.deepEqual(catalogs[0]!.tools.map(tool => tool.name), [READ_SLACK_FILE_TOOL_NAME]);
    assert.deepEqual(catalogs[1]!.tools, []);
    for (const file of ['file:1', 'file:2']) {
      const call = { callId: file, remainingAfter: MAX_READS - 1 };
      assert(catalogs[0]!.prepare(READ_SLACK_FILE_TOOL_NAME, { file }, call));
      assert.equal(catalogs[1]!.prepare(READ_SLACK_FILE_TOOL_NAME, { file }, call), undefined);
    }
    assert.equal(state.work.latestRunExecution(run.id)?.modelInvocationStatus, 'ready');
    assert.equal(unexpected.mock.callCount(), 0);
  });
});
