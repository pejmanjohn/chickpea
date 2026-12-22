import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { resolveModelRoute, routeFor } from '../src/config/model-routing.ts';
import { practicePlanDigest } from '../src/management/mcp-v5/test-runs.ts';
import { SqliteRoutineStore } from '../src/routines/store.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { buildTagStateStores } from '../src/state/tag-state-stores.ts';
import { installation, models, withCompiler } from './fixtures/released-plans/compiler.ts';
import { releasedFields, releasedPlan } from './helpers/mixed-build.ts';
import { runScheduledOccurrence, saveScheduledRoutine, SCHEDULED_DUE_AT, SCHEDULED_OCCURRENCE } from './helpers/scheduled-occurrence.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';
import { FakeTestRunInstances, startRequest } from './helpers/test-runs.ts';

const root = process.env.RELEASED_SOURCE;
const src = root ? pathToFileURL(join(root, 'src') + '/') : new URL('../src/', import.meta.url);
const previous = (file: string) => import(new URL(file + '.ts', src).href);

test('memory, a pending instruction edit, a file delivery and web messages remain readable', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'records-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.db');
  const db = openStateDb(path);
  const stores = buildTagStateStores(db, {}, { gatewayLeaseOwner: 'fixture' });
  const agentId = 'agent_example';
  const person = { agentId, workspaceId: 'workspace', membershipId: 'member', slackUserId: 'requester' };
  const web = await stores.webChat();
  const { channelId, workspaceId } = web.open(person);
  const target = { channelId, workspaceId };
  assert.ok(web.appendPersonMessage({ ...target, clientMessageId: 'start', text: 'Summarize.' }).ok);
  assert.ok(web.execute({ ...target, op: 'post', botUserId: 'agent', text: 'Answered.' }).ok);
  const memory = { agentId, body: 'Use metric units.', expectedRevision: 0, idempotencyKey: 'remember', idempotencyDigest: 'a'.repeat(64) };
  const saved = stores.memory.putAgentMemory(memory);
  const scope = { organizationId: 'organization', actorUserId: 'requester', actorMembershipId: 'member',
    approvalScopeKey: 'slack:workspace:channel:1793440000.000100:agent:agent_example' };
  const proposal = stores.management.putChangeSetProposal({
    ...scope, originKey: scope.approvalScopeKey, proposalId: 'proposal_edit', idempotencyKey: 'edit',
    guideVersion: 'test', authoringReason: 'agent_edit', digest: 'b'.repeat(64),
    operations: [{ itemId: 'update', kind: 'update_agent', agentId, expectedRevision: 1,
      patch: { instructions: 'Include a summary.' } }],
    preview: { summary: 'Update instructions', changes: [], missingSetup: [] },
    targetRevisions: { ['agent:' + agentId]: 1 }, at: Date.now(),
  });
  assert.equal(proposal.status, 'pending');
  let file = stores.presentations.create({
    runId: 'run_file', turnJobId: 'turn1', bindingId: 'binding', workBindingGeneration: 1, runFencingToken: 0,
    persona: { name: 'Example', avatarUrl: 'https://example.invalid/icon', avatarRevision: 1 },
    root: { workspaceId, channelId: 'Cchannel', threadTs: '1793440000.000100', requesterUserId: person.slackUserId },
    taskLabels: ['Prepare file'],
  });
  for (const mutation of [
    { kind: 'mark_file_share_intent' },
    { kind: 'mark_artifact_delivered', outcome: 'fallback', messageTs: '1793440000.000300' },
  ] as const) {
    const next = stores.presentations.transition({ runId: file.runId, workBindingGeneration: 1, runFencingToken: 0,
      expectedProjectionVersion: file.projectionVersion, expectedStreamState: file.stream.state, mutation });
    assert.equal(next.outcome, 'applied');
    file = next.presentation;
  }
  db.close();
  const old = (await previous('state/node-state-db')).openStateDb(path);
  t.after(() => old.close());
  const readers: typeof stores = (await previous('state/tag-state-stores')).buildTagStateStores(old, {}, { gatewayLeaseOwner: 'fixture' });
  assert.deepEqual(readers.memory.getAgentMemory(agentId), saved);
  assert.deepEqual(readers.memory.putAgentMemory(memory), saved);
  assert.deepEqual(readers.management.getActiveChangeSetProposal(scope), proposal);
  assert.deepEqual(readers.presentations.get(file.runId), file);
  const chat = await readers.webChat();
  assert.equal(chat.open(person).channelId, channelId);
  const read = () => chat.read({ ...target, viewerSlackUserId: person.slackUserId });
  const history = read();
  assert.ok(history.ok);
  assert.deepEqual(history.messages?.map(m => m.text), ['Summarize.', 'Answered.']);
  assert.ok(chat.appendPersonMessage({ ...target, clientMessageId: 'again', text: 'Continue.' }).ok);
  assert.ok(chat.execute({ ...target, op: 'post', botUserId: 'agent', text: 'Continued.' }).ok);
});

test('a released routine Agent reads creation and stored data and delivers on the first heartbeat', () => withCompiler(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'schedule-'));
  const path = join(dir, 'schedules.db');
  const store = new SqliteRoutineStore(path, () => SCHEDULED_DUE_AT);
  const reader = await previous('agents/routine-execution-data');
  const posts: string[] = [];
  try {
    const saved = await saveScheduledRoutine(store, { taskText: 'Summarize.', provenance: null });
    const check = (data: unknown) => {
      releasedFields('agents/routine-execution-data', data);
      releasedPlan(reader.parseRoutineExecutionInitialData(data).runtimePlan);
    };
    await runScheduledOccurrence(store, {
      modelRoute: routeFor('anthropic', 'workspace-key')!, posts, admit: check,
      readPlan(data) { check(data); return 'Results.'; },
    });
    assert.equal(posts.length, 1);
    assert.match(posts[0]!, /Results/);
    const old: SqliteRoutineStore = new (await previous('routines/store')).SqliteRoutineStore(path, () => SCHEDULED_DUE_AT);
    try {
      assert.deepEqual(await old.getRoutine(saved.id), await store.getRoutine(saved.id));
      const run = (await old.getRun(SCHEDULED_OCCURRENCE))!;
      assert.deepEqual(run, await store.getRun(SCHEDULED_OCCURRENCE));
      assert.deepEqual([run.status, run.deliveryStatus, run.deliveryAttempts], ['succeeded', 'delivered', 1]);
      check(run.flueAgentEnvelope!.initialData);
    } finally { old.close(); }
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}));

for (const releasedOwner of [false, true]) test(`practice with a ${releasedOwner ? 'released' : 'current'} owner and released Agent`,
  () => withCompiler(async () => {
    const scenario = { surface: 'practice', keys: 'both', reply: 'anthropic', funding: 'customer', coding: false, image: false } as const;
    const owner = await installation(scenario);
    const storage = new FakeObjectStorage();
    const { DoSqlStateDb } = releasedOwner ? await previous('state/do-state-db') : await import('../src/state/do-state-db.ts');
    const db = new DoSqlStateDb(storage.asDurableObjectStorage());
    try {
      if (releasedOwner) owner.useReleasedOwner();
      const plan = await owner.compile(scenario, await resolveModelRoute(models.anthropic, owner.configStore, owner.env));
      const { scopeInstallationEnv } = releasedOwner ? await previous('config/installation-scope') : await import('../src/config/installation-scope.ts');
      const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: plan.installation!.installationId });
      const tag = releasedOwner ? await previous('state/tag-state-stores') : await import('../src/state/tag-state-stores.ts');
      const stores: ReturnType<typeof buildTagStateStores> = tag.buildTagStateStores(db, env, { gatewayLeaseOwner: 'fixture' });
      const { TestRunLifecycle } = releasedOwner ? await previous('state/test-run-lifecycle') : await import('../src/state/test-run-lifecycle.ts');
      const instances = new FakeTestRunInstances();
      instances.settleEvery = { kind: 'answered', reply: 'Done.', read: [], steps: [] };
      const lifecycle = new TestRunLifecycle({ stores: () => stores, port: async () => instances, armAlarm: async () => {}, platformEnv: env });
      const organizationId = 'organization';
      const request = startRequest({ env: owner.env, organizationId }, { agentId: plan.agentId, actorMembershipId: 'membership' });
      const { run } = request;
      Object.assign(run, { testRunId: 'testrun_practice', coordinateToken: 'abcdefghijklmnopqrstuvwxyz', planDigest: practicePlanDigest(plan) });
      request.initialData.runtimePlan = plan;
      const { TestRunUsageRecorder } = await import('../src/usage/test-run-usage.ts');
      run.usage = TestRunUsageRecorder.admission({ testRunId: run.testRunId, startedAt: Date.now(), workspaceId: plan.conversation.workspaceId,
        agentId: plan.agentId, agentLabel: 'Example', requesterMembershipId: 'membership', requestedModel: plan.model,
        credentialRefId: null, credentialVersion: null, platformEnv: owner.env });
      assert.equal((await lifecycle.start(request)).kind, 'admitted');
      assert.equal(instances.dispatched.length, 1);
      const data = instances.dispatched[0]!.initialData;
      releasedFields('agents/test-turn', data);
      releasedPlan((data as { runtimePlan: unknown }).runtimePlan);
      assert.deepEqual((await previous('agents/test-turn')).parseTestTurnInitialData(data).runtimePlan, plan);
      const row = stores.testRuns.get(run.testRunId)!;
      assert.equal(row.planDigest, practicePlanDigest(plan));
      const bound = stores.testRuns.bindModelAccess(row.instanceId, row.submissionId!)!;
      assert.deepEqual((await previous('agents/runtime-plan')).parseRuntimePlanV2(bound.runtimePlan), plan);
      const view = await lifecycle.observe({ organizationId, actorMembershipId: 'membership', runToken: run.runToken });
      assert.equal(view.status, 'answered');
    } finally { owner.db.close(); storage.database.close(); }
  }));

test('a released coding worker reads the binding and the run including after a retry', () => withCompiler(async () => {
  const scenario = { surface: 'channel', keys: 'both', reply: 'openai', funding: 'customer', coding: true, image: false } as const;
  const owner = await installation(scenario);
  const storage = new FakeObjectStorage();
  try {
    const plan = await owner.compile(scenario);
    const { codingWorkerBindingForPlan, codingWorkerInstanceId } = await import('../src/sandbox/coding-worker-binding.ts');
    const { turnSelections } = await import('../src/agents/turn-selections.ts');
    const staging = await import('../src/agents/coding-worker-staging.ts');
    const old = await previous('agents/coding-worker-staging');
    const binding = codingWorkerBindingForPlan(plan, 'work');
    releasedFields(binding.schemaVersion === 1 ? 'coding binding 1' : 'coding binding 2', binding);
    const id = codingWorkerInstanceId(binding);
    const submission = await staging.codingWorkerSubmissionId(id, 'task');
    staging.writeStagedCodingWorkerBinding(storage.sql, JSON.stringify(binding), Date.now());
    staging.writeStagedCodingWorkerRun(storage.sql, submission, 'run', plan.agentId, Date.now(),
      { version: 1, provider: 'openai', selections: turnSelections(plan)! });
    assert.deepEqual(old.readStagedCodingWorkerBindingFrom(storage.sql, id), binding);
    old.writeStagedCodingWorkerRun(storage.sql, submission, 'retry', plan.agentId, Date.now());
    const { runId, agentId } = old.readStagedCodingWorkerRunFrom(storage.sql, submission);
    assert.deepEqual({ runId, agentId }, { runId: 'run', agentId: plan.agentId });
    old.writeStagedCodingWorkerRun(storage.sql, 'previous', 'independent', plan.agentId, Date.now());
    assert.equal(staging.readStagedCodingWorkerRunFrom(storage.sql, 'previous')?.tools, undefined);
  } finally { owner.db.close(); storage.database.close(); }
}));

test('released field lists reject unknown keys inside records, lists and encoded thread images', () => {
  const extra = { future: true };
  const reject = (name: Parameters<typeof releasedFields>[0], record: object) =>
    assert.throws(() => releasedFields(name, record), /unknown field future/);
  reject('Slack turn input', { observation: { workCorrelation: extra } });
  reject('Slack turn input', { turnEnvelope: { agent: { repositories: [extra] } } });
  reject('Flue dispatch envelope', { initialData: { codingWorkspace: { codingModel: { attribution: extra } } } });
  reject('Flue dispatch envelope', { message: { attributes: { threadImages: JSON.stringify([extra]) } } });
  reject('Flue settlement', { result: { codingWorkerUsage: [{ usage: extra }] } });
  reject('Flue settlement', { result: { artifacts: [{ schemaVersion: 2, destination: extra }] } });
  reject('coding binding 2', { codingModel: { runtimeModelRoute: { source: 'openrouter_live_catalog', cost: extra } } });
  reject('agents/routine-execution-data', { connectorUsageCorrelation: extra });
  reject('agents/test-turn', { requester: extra });
  reject('agents/test-turn', { slack: extra });
});

test('a released owner sees no blank human message after deletion and redelivery', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'deleted-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.db');
  const db = openStateDb(path);
  const { config } = buildTagStateStores(db, {}, { gatewayLeaseOwner: 'fixture' });
  const thread = ['workspace', 'Cchannel', '1793440000.000100'] as const;
  const [workspaceId, channelId, rootTs] = thread;
  const original = { workspaceId, channelId, rootTs, messageTs: rootTs, role: 'human' as const, text: 'Question' };
  const reply = { ...original, messageTs: '1793440000.000200', text: 'Correction' };
  const kept = config.putSlackPublicContext(original);
  config.putSlackPublicContext(reply);
  assert.ok(config.deleteSlackPublicContextMessage(...thread, reply.messageTs));
  config.putSlackPublicContext(reply);
  assert.equal(config.seedSlackPublicContext([reply]), 0);
  db.close();

  const old = (await previous('state/node-state-db')).openStateDb(path);
  t.after(() => old.close());
  const readers = (await previous('state/tag-state-stores')).buildTagStateStores(old, {}, { gatewayLeaseOwner: 'fixture' });
  assert.deepEqual(readers.config.listSlackPublicContext(...thread), [kept]);
});
