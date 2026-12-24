// This harness also runs inside a git archive. All runtime imports, including
// the stores, executors and codecs, resolve against the writer under test.
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { join } from 'node:path';

import { effectiveSlackConfigFromAssignment } from '../../src/config/effective-config.ts';
import { hashRoutineValue } from '../../src/routines/ids.ts';
import { WorkspaceManagementService } from '../../src/management/service.ts';
import { sha256Hex } from '../../src/security/digest.ts';
import { TestRunLifecycle } from '../../src/state/test-run-lifecycle.ts';
import { practicePlanDigest } from '../../src/management/mcp-v5/test-runs.ts';
import { TestRunUsageRecorder } from '../../src/usage/test-run-usage.ts';
import { configurePlatformFunding, postRunFee, type FeePost } from '../../src/config/platform-funding.ts';
import { buildTagStateStores, localGatewayAppStores, type TagStateStores } from '../../src/state/tag-state-stores.ts';
import { DoSqlStateDb } from '../../src/state/do-state-db.ts';
import type { FakeObjectStorage } from './installation-objects.ts';
import { codingWorkerInstanceId, codingWorkerBindingForPlan } from '../../src/sandbox/coding-worker-binding.ts';
import { codingWorkerSubmissionId, readStagedCodingWorkerBindingFrom, readStagedCodingWorkerRunFrom } from '../../src/agents/coding-worker-staging.ts';
import { parseSlackTurnInput, readStagedTurnInputJson, readStagedTurnInputJsonBySubmission } from '../../src/agents/turn-input.ts';
import type { BindingId, WorkId } from '../../src/work/types.ts';
import type { RuntimePlanV2 } from '../../src/agents/runtime-plan.ts';
import { installation, withCompiler } from '../fixtures/released-plans/compiler.ts';
import { sqlStorage } from './agent-object-sql.ts';
import { authoringProposalMetadata } from './agent-authoring.ts';
import { SCENARIO_NOW, SCENARIO_WORKSPACE, writeConfigStorageScenario, readConfigStorageScenario } from './config-storage-scenario.ts';
import { createSlackOwner } from './slack-owner.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './platform-funding.ts';
import { pauseAndResume, runScheduledOccurrence, saveScheduledRoutine, SCHEDULED_OCCURRENCE } from './scheduled-occurrence.ts';
import { FakeTestRunInstances, startRequest } from './test-runs.ts';

const agentId = 'agent_example';
const thread = [SCENARIO_WORKSPACE, 'Cchannel', '1793440000.000100'] as const;
const person = { agentId, workspaceId: thread[0], membershipId: 'member', slackUserId: 'requester' };
const options = { gatewayLeaseOwner: 'fixture' };

async function changes(stores: TagStateStores) {
  const ports = localGatewayAppStores(stores);
  const owner = await createSlackOwner(ports.identity, { teamId: thread[0] });
  const { config } = stores;
  const workspaceId = owner.user.slackTeamId;
  config.createAgent({ id: agentId, name: 'Example', instructions: 'Answer.', enabled: true,
    skills: [], mcpServers: [], apiConnections: [], repositories: [] });
  let sequence = 0;
  const service = new WorkspaceManagementService({
    ...ports, routineSchedulingAvailable: true, setupBaseUrl: 'https://example.invalid',
    randomCapability: () => 'c'.repeat(43), now: Date.now, randomId: () => 'change_' + ++sequence,
  });
  const who = { userId: owner.user.id, membershipId: owner.membership.id, organizationId: owner.membership.organizationId };
  const origin = (ts: string, requestText: string) => ({ kind: 'slack' as const, workspaceId,
    channelId: 'D_' + owner.user.slackUserId, threadTs: '500.1', messageTs: ts, eventId: 'event_' + ts,
    requestText, conversationKind: 'im' as const, agentId });
  const propose = (ts: string, instructions: string) => service.proposeWorkspaceChanges({
    context: { ...who, origin: origin(ts, 'Update the instructions.') },
    ...authoringProposalMetadata('edit_' + ts),
    operations: [{ itemId: 'instructions', kind: 'update_agent', agentId,
      expectedRevision: config.getAgent(agentId).revision, patch: { instructions } }],
  });
  const applied = await propose('500.1', 'Answer briefly.');
  assert.ok(applied.proposalId);
  assert.equal((await service.confirmWorkspaceChange({
    context: { ...who, origin: { ...origin('500.2', 'approve'), approvedProposalId: applied.proposalId } },
    proposalId: applied.proposalId,
  })).status, 'completed');
  const edited = config.getAgent(agentId);
  assert.equal(edited.instructions, 'Answer briefly.');
  const archived = config.archiveAgent(agentId, { expectedRevision: edited.revision,
    expectedCredentialIncarnation: edited.credentialIncarnation! });
  assert.equal(archived.lifecycle, 'archived');
  assert.equal(config.restoreAgent(agentId, archived.revision, archived.credentialIncarnation).lifecycle, 'active');
  const pending = await propose('500.3', 'Include a summary.');
  assert.ok(pending.proposalId);
  return { who, pending: pending.proposalId, applied: applied.proposalId };
}

async function practice(stores: TagStateStores, owner: Awaited<ReturnType<typeof installation>>, plan: RuntimePlanV2) {
  const instances = new FakeTestRunInstances();
  instances.settleEvery = { kind: 'answered', reply: 'Done.', read: [], steps: [] };
  const lifecycle = new TestRunLifecycle({ stores: () => stores, port: async () => instances,
    armAlarm: async () => {}, platformEnv: owner.env });
  const organizationId = 'organization';
  const request = startRequest({ env: owner.env, organizationId }, { agentId, actorMembershipId: 'membership',
    idempotencyKey: 'practice', question: 'What changed?' });
  const { run } = request;
  Object.assign(run, { testRunId: 'testrun_practice', coordinateToken: 'abcdefghijklmnopqrstuvwxyz',
    newPracticeId: 'pr_testrun_practice', runToken: 'tr_testrun_practice', planDigest: practicePlanDigest(plan) });
  request.initialData.runtimePlan = plan;
  run.usage = TestRunUsageRecorder.admission({ testRunId: run.testRunId, startedAt: Date.now(), workspaceId: thread[0],
    agentId, agentLabel: 'Example', requesterMembershipId: 'membership', requestedModel: plan.model,
    credentialRefId: null, credentialVersion: null, platformEnv: owner.env });
  assert.equal((await lifecycle.start(request)).kind, 'admitted');
  assert.equal((await lifecycle.observe({ organizationId, actorMembershipId: 'membership', runToken: run.runToken }))?.status, 'answered');
  assert.ok(stores.usage.getOperation(run.usage.operationId));
  return run.usage.operationId;
}

async function messages(stores: TagStateStores) {
  const { config, presentations } = stores;
  const [workspaceId, channelId, rootTs] = thread;
  const root = { workspaceId, channelId, rootTs, messageTs: rootTs, role: 'human' as const, text: 'Question' };
  config.putSlackPublicContext(root);
  config.putSlackPublicContext({ ...root, text: 'Edited', contentVersionTs: '1793440000.000150' });
  const reply = { ...root, messageTs: '1793440000.000250', text: 'Withdrawn' };
  config.putSlackPublicContext(reply);
  assert.ok(config.deleteSlackPublicContextMessage(...thread, reply.messageTs));
  config.putSlackPublicContext(reply);
  const afterReplay = config.listSlackPublicContext(...thread).map(row => row.text);
  // Main can restore a replay. Deliver the delete again to both writers
  // to compare the final records after observing that intentional difference.
  config.deleteSlackPublicContextMessage(...thread, reply.messageTs);
  let file = presentations.create({
    runId: 'run_file', turnJobId: 'turn1', bindingId: 'binding', workBindingGeneration: 1, runFencingToken: 0,
    persona: { name: 'Example', avatarUrl: 'https://example.invalid/icon', avatarRevision: 1 },
    root: { workspaceId, channelId, threadTs: rootTs, requesterUserId: person.slackUserId }, taskLabels: ['Prepare file'],
  });
  for (const mutation of [
    { kind: 'mark_file_share_intent' },
    { kind: 'mark_artifact_delivered', outcome: 'fallback', messageTs: '1793440000.000300' },
  ] as const) {
    const next = presentations.transition({ runId: file.runId, workBindingGeneration: 1, runFencingToken: 0,
      expectedProjectionVersion: file.projectionVersion, expectedStreamState: file.stream.state, mutation });
    assert.equal(next.outcome, 'applied');
    file = next.presentation;
  }
  const web = await stores.webChat();
  const initial = web.open(person);
  const target = { workspaceId, channelId: web.restart(workspaceId, initial.channelId)!.channelId };
  assert.ok(web.issueTrigger(workspaceId, target.channelId));
  assert.ok(web.appendPersonMessage({ ...target, clientMessageId: 'start', text: 'Summarize.' }).ok);
  const staged = web.execute({ ...target, op: 'stage_file', name: 'report.txt', chunks: ['ZG9uZQ=='] });
  assert.ok(staged.ok && staged.file);
  const fileId = staged.file.id;
  assert.ok(web.execute({ ...target, op: 'post', botUserId: 'agent', text: 'Answered.', fileIds: [fileId] }).ok);
  const action = { op: 'answer', person, action: 'press', key: 'button', fingerprint: 'press', owner: 'request' } as const;
  assert.ok(web.panel(action).ok);
  assert.ok(web.panel({ ...action, answer: '{"revision":1}' }).ok);
  const fence = { workspace_id: workspaceId, channel_id: channelId, root_ts: rootTs, message_ts: reply.messageTs, updated_at: Date.now() };
  return { target, afterReplay, action, fileId, fence };
}

export async function workload(storage: FakeObjectStorage, turns: (stores: TagStateStores, plan: RuntimePlanV2) => Promise<void>) {
  return withCompiler(async () => {
    const scenario = { keys: 'both', funding: 'customer', reply: 'openai', coding: true, image: true, surface: 'channel' } as const;
    const owner = await installation(scenario, thread[0]);
    const db = new DoSqlStateDb(storage.asDurableObjectStorage());
    try {
      const stores = buildTagStateStores(db, {}, options);
      const { config, settings } = stores;
      const now = Date.now();
      mock.timers.setTime(SCENARIO_NOW);
      writeConfigStorageScenario(() => ({ config, settings, workspaceConnections: false, memberConnections: false, monthlySearches: false }), db);
      mock.timers.setTime(now);
      const shared = config.listWorkspaceInstallations().flatMap(w => config.listConnectionAccounts(w.workspaceId))
        .find(account => account.id === 'connection_scenario_notes_shared')!;
      assert.equal(config.releaseSignInReference({ connectionAccountId: shared.id, expectedRevision: shared.revision }).kind, 'released');
      stores.gatewayInbox.admit({
        protocolVersion: 1, kind: 'event.deliver', deliveryId: 'delivery:Event', bindingId: 'binding_scenario',
        workspaceId: thread[0], envelope: { workspaceId: thread[0], eventId: 'Event', eventTime: Date.now(),
          event: { type: 'app_mention', channel: thread[1], user: 'requester', ts: '1.1', event_ts: '1.1', text: 'Hello' } },
      });
      const approvals = await changes(stores);
      const plan = await owner.compile(scenario, undefined, 'member');
      await turns(stores, plan);
      const message = await messages(stores);
      const ref = stores.work.putContent({ sensitivity: 'private', body: 'Summarize.', createdAt: Date.now() }).ref;
      const routines = localGatewayAppStores(stores).routines;
      const saved = await saveScheduledRoutine(routines, { workspaceId: thread[0], taskText: 'Summarize.', provenance: null });
      await pauseAndResume(routines);
      const posts: string[] = [];
      await runScheduledOccurrence(routines, { posts, readPlan: () => 'Results.' });
      assert.equal(posts.length, 1);
      const draft = { action: 'delete' as const, routineId: saved.id, expectedVersion: (await routines.getRoutine(saved.id))!.version };
      const confirmation = { actorId: 'user_member', workspaceId: saved.workspaceId, channelId: saved.channelId,
        tokenHash: hashRoutineValue('delete'), previewHash: hashRoutineValue(JSON.stringify(draft)) };
      await routines.putConfirmation({ ...confirmation, confirmationId: 'rconfirm_delete', actorClass: 'operator', draft });
      assert.ok((await routines.confirm({ ...confirmation, idempotencyKey: 'delete' })).deletedAt);
      const operationId = await practice(stores, owner, await owner.compile({ ...scenario, surface: 'practice' }));
      // The fee ledger belongs to the host. Capture exactly what Core sends.
      const fees: FeePost[] = [];
      configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
        admit: async () => 'admitted', charge: async () => {}, postFee: async post => {
          fees.push(post);
          return { kind: 'posted' };
        } });
      assert.deepEqual(await postRunFee({ installationId: plan.installation!.installationId, agentId,
        runId: 'turn1', tier: 'task' }), { kind: 'posted' });
      assert.equal(fees.length, 1);
      for (const vendor of ['anthropic', 'openai']) assert.equal(settings.getSetting('provider.' + vendor + '.connection'), undefined);
      return { ...message, approvals, ref, operationId, fees, scheduleId: saved.id };
    } finally { owner.db.close(); }
  });
}

export async function readWorkload(dir: string, storage: FakeObjectStorage, ids: Awaited<ReturnType<typeof workload>>) {
  return withCompiler(async () => {
    const db = new DoSqlStateDb(storage.asDurableObjectStorage());
    const sql = sqlStorage(join(dir, 'agent.db'));
    try {
      const stores = buildTagStateStores(db, {}, options);
      const { config, settings, identity, turnJobs, management, routines } = stores;
      const { who, applied, pending } = ids.approvals;
      const inbox = stores.gatewayInbox.claimPending();
      assert.equal(inbox.length, 1);
      const body = 'Use metric units.';
      const replay = stores.memory.putAgentMemory({ agentId, body, expectedRevision: 0,
        idempotencyKey: 'turn1', idempotencyDigest: await sha256Hex(body) });
      assert.equal(replay.revision, 1);
      const usage = stores.usage.getOperation(ids.operationId);
      assert.ok(usage);
      const schedule = routines.getRun(SCHEDULED_OCCURRENCE)!;
      assert.equal(schedule.deliveryStatus, 'delivered');
      const web = await stores.webChat();
      const history = web.read({ ...ids.target, viewerSlackUserId: person.slackUserId });
      assert.ok(history.ok);
      const file = web.panel({ ...ids.target, op: 'file', viewerSlackUserId: person.slackUserId, fileId: ids.fileId });
      assert.ok(file.ok && file.op === 'file' && file.file);
      const answer = web.panel(ids.action);
      assert.ok(answer.ok && answer.op === 'answer' && answer.state === 'answered');
      assert.equal(answer.answer, '{"revision":1}');
      const context = config.listSlackPublicContext(...thread);
      assert.deepEqual(context.map(row => row.text), ['Edited']);
      const proposals = [applied, pending].map(id => management.getChangeSetProposal(id)!);
      assert.equal(proposals[1]!.status, 'pending');
      const assignments = turnJobs.listPending().map(job => effectiveSlackConfigFromAssignment(job.assignment));
      assert.equal(assignments.length, 2);
      const turns = ['turn0', 'turn1'].map(id => {
        const receipt = turnJobs.getFlueReceipt(id)!;
        const json = readStagedTurnInputJson(sql, id)!;
        assert.equal(readStagedTurnInputJsonBySubmission(sql, receipt.submissionId), json);
        const staged = parseSlackTurnInput(json);
        const frozen = turnJobs.getFrozenRuntimePlan(id)!;
        assert.deepEqual(staged.runtimePlan, frozen.runtimePlan);
        return { staged, frozen, envelope: turnJobs.getTurnEnvelope(id), dispatch: turnJobs.getDispatchEnvelope(id),
          receipt, settlement: turnJobs.getFlueSettlement(id),
          binding: turnJobs.getAgentBinding(frozen.runtimePlan.conversation.continuityKey) };
      });
      const instance = codingWorkerInstanceId(codingWorkerBindingForPlan(turns[0]!.staged.runtimePlan, 'work'));
      const submission = await codingWorkerSubmissionId(instance, 'task');
      const definition = routines.getRoutine(ids.scheduleId)!;
      assert.ok(definition.deletedAt && definition.workId && definition.bindingId);
      return {
        binding: readStagedCodingWorkerBindingFrom(sql, instance), run: readStagedCodingWorkerRunFrom(sql, submission),
        config: await readConfigStorageScenario(() => ({ config, settings, memberConnections: false, workspaceConnections: false, monthlySearches: false }), db),
        user: identity.getUser(who.userId), membership: identity.getMembership(who.membershipId),
        auth: identity.getAuthControl(), operations: identity.listAuthOperations(), owner: identity.getOwnerClaim(),
        organization: identity.getOrganization(), external: identity.listExternalIdentities(),
        tombstones: web.tombstones(thread[0]), inbox, replay, answer, file, assignments, turns, context, proposals, undo: management.getUndo(applied), schedule, definition, history,
        confirmation: routines.getConfirmation(hashRoutineValue('delete')), revisions: routines.listRevisions(ids.scheduleId),
        admissions: routines.listAdmissions(SCHEDULED_OCCURRENCE), audit: routines.listAuditEvents(),
        workRecord: stores.work.getWork(definition.workId as WorkId), workBinding: stores.work.getBinding(definition.bindingId as BindingId),
        retention: stores.usage.getRetentionStatus(),
        practice: stores.testRuns.get('testrun_practice'), usage, work: stores.work.getContent(ids.ref),
        memory: stores.memory.getAgentMemory(agentId), presentation: stores.presentations.get('run_file'),
      };
    } finally { sql.db.close(); }
  });
}
