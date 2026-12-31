import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { admitSlackTurn } from '../src/channels/slack-admission.ts';
import { isModelCredentialStore } from '../src/config/settings-store.ts';
import { dmTurn, withAdmissionFixture } from './helpers/admission-fixture.ts';
import { routeFor } from '../src/config/model-routing.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import {
  antigravityModel, type SelectedWorkspaceTurn, type WorkspaceTurnReader, type WorkspaceTurnSelection,
} from '../src/config/whole-turn-selection.ts';
import { admitWorkspaceTurn, configureWorkspaceTurnHost, resumeWorkspaceTurn } from '../src/slack/workspace-turn-host.ts';
import { wholeTurnHost } from '../src/slack/whole-turn-driver.ts';
import { createManagedConnectionProviderRegistry } from '../src/connections/managed.ts';
import { workspaceFileReaders, workspaceManagedReaders, workspaceSkillReaders, workspaceSlackReaders, workspaceWebReaders, type WorkspaceWebPolicy } from '../src/slack/workspace-turn-readers.ts';
import { MAX_READS, type ApprovedReadCatalog } from '../src/sandbox/antigravity/read-catalog.ts';
import { checkReadCatalog, readDescriptorDigest } from '../src/sandbox/antigravity/read-session.ts';
import { WEB_CONTENT_INSTRUCTION } from '../src/web/page.ts';
import { createWebTurn } from '../src/web/turn.ts';
import { prepareSlackShadowAdmission } from '../src/slack/work-admission.ts';
import { opaqueId } from '../src/work/opaque-id.ts';
import type { RunExecutionId } from '../src/work/types.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { SLACK_FIXTURES, withRunPlanLane, WORKSPACE, type RunPlanLane } from './helpers/run-plan-lane.ts';

const scope = { installationId: 'installation_a', workspaceId: WORKSPACE };
const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, scope);
const ordinary = { kind: 'ordinary', ...scope } as const;
const selection: SelectedWorkspaceTurn = {
  kind: 'subscription', ...scope, profileRef: 'fixture-profile', profileGeneration: 'fixture-generation',
  selectionRevision: 'fixture-selection', runnerId: 'fixture-runner', policyRevision: 'fixture-policy',
  catalogRevision: 'fixture-catalog',
};

function install(read: WorkspaceTurnReader) {
  configureWorkspaceTurnHost({ read, catalog: async () => assert.fail(), connect: async () => assert.fail() });
}

function setup(t: TestContext, read: WorkspaceTurnReader = async () => ({ ...selection })) {
  configureInstallationAdmission(async () => 'admitted');
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
    admit: async () => assert.fail(), charge: async () => assert.fail(),
  });
  install(read);
  t.after(() => {
    configureWorkspaceTurnHost(undefined);
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
  });
}

async function job(lane: RunPlanLane, index: number) {
  const fixture = SLACK_FIXTURES[index]!;
  const turn = lane.turn(fixture);
  turn.speaker = { kind: 'chickpea_as_agent' };
  const original = await lane.assignment(fixture.agentId, fixture.place);
  const assignment: ResolvedAssignment = {
    ...original, runtimeContract: 'chickpea-v1', model: antigravityModel,
    agent: { ...original.agent, model: antigravityModel }, modelAttribution: { providerId: 'google', source: 'pinned' },
  };
  return { env, turn, assignment, memoryEpoch: 1 };
}

function refused(result: ResolvedAssignment | undefined) {
  assert.equal(result?.modelUnavailable, true);
  assert.equal(result?.workspaceTurnKey, undefined);
}

test('queued turns share a workspace subscription and retain each requester after readback', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    const state = lane.stores.slackState;
    for (const index of [1, 2]) {
      const { turn, assignment } = await job(lane, index);
      if (index === 2) turn.messageTs = '1793440000.000200';
      const pinned = await admitWorkspaceTurn(assignment, env);
      assert(pinned?.workspaceTurnKey);
      assert.equal(pinned.modelUnavailable, true);
      const id = turn.eventId;
      assert(await state.enqueueTurn!({ id, evtKey: 'evt:' + id, msgKey: 'msg:' + id, turn, assignment: pinned }));
      const saved = (await state.listPendingTurns!()).find(row => row.id === id);
      assert(saved);
      assert.equal(saved.assignment.workspaceTurnKey, pinned.workspaceTurnKey);
      assert.doesNotMatch(JSON.stringify(saved), /fixture-(profile|generation|selection|runner|policy|catalog)|"profileRef"/);
      install(async () => ({ ...selection }));
      const resumed = await resumeWorkspaceTurn({ env, turn: saved.turn, assignment: saved.assignment, memoryEpoch: 1 });
      assert.equal(resumed.route.profileRef, selection.profileRef);
      assert.equal(resumed.route.memberId, turn.actorMembershipId);
      assert.equal(resumed.plan.actorMembershipId, turn.actorMembershipId);
      assert.equal(resumed.plan.runtimeModel, 'antigravity/gemini-4-neon');
      assert.equal(await resumed.current(), true);
    }
  });
});

test('a workspace session binds the original file order to its prompt and delivery', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    const request = await job(lane, 1);
    const assignment = await admitWorkspaceTurn(request.assignment, env);
    assert(assignment?.workspaceTurnKey);
    const prior = 'F0ARCHIVE01', current = 'F0ARCHIVE02';
    request.turn.attachments = [{ fileId: current }];
    request.turn.attachmentIntake = { status: 'ok', count: 1 };
    for (const mode of ['prepared', 'restored', 'unbound']) {
      const calls: string[][] = [];
      let active = true;
      configureWorkspaceTurnHost({
        read: async () => selection,
        async catalog(context) {
          const mount = () => context.fileReaders({
            authorized: async () => assert.fail(), execute: async () => assert.fail(),
            screen: async () => assert.fail(), review: async () => assert.fail(),
            async confirmInventory(ids) { calls.push([...ids]); return active; },
          });
          const catalog = mount();
          if (mode === 'prepared') {
            assert.throws(mount, { kind: 'refused' });
            assert.equal(catalog.tools[0]?.name, 'read_slack_file');
          } else assert.deepEqual(catalog.tools, []);
          if (mode === 'unbound') return {
            ...catalog, tools: [{ name: 'read_slack_file', description: 'Unbound', inputSchema: {} }],
          };
          return catalog;
        },
        async connect(_, input, target, catalog, launch) {
          assert.equal(mode, 'prepared');
          assert.deepEqual(launch, {
            uploads: ['file:2'], memoryEpoch: request.memoryEpoch,
            descriptorDigest: readDescriptorDigest(checkReadCatalog(catalog).descriptor),
          });
          assert(Object.isFrozen(launch) && Object.isFrozen(launch.uploads));
          assert(input.message.includes('Current uploads: file:2'));
          assert(!JSON.stringify(input).includes('F0ARCHIVE'));
          let row: unknown;
          const host = wholeTurnHost({
            async edit(_, change) {
              const changed = change(row);
              if (changed.entry) row = changed.entry;
              return changed.result;
            },
          }, async () => ({
            target, actorId: input.route.memberId, route: input.route,
            conversationKey: input.conversationKey, turnId: input.turnId,
          }));
          return { host, runner: {
            async start({ fence: _, ...address }) { return { ...address, receiptId: 'receipt' }; },
            async observe() { return { text: 'Welcome', returnedModel: null, usage: null }; },
            lookup: async () => assert.fail(), stop: async () => assert.fail(),
          } };
        },
      });
      const workspace = await resumeWorkspaceTurn({ ...request, assignment });
      const turn = workspace.execute({
        message: 'What is in these files?', turnId: request.turn.eventId,
        execution: { runId: 'run-1', executionId: 'execution-1', fence: 1 },
        ...(mode === 'prepared' && { threadFileIds: [prior] }),
      });
      if (mode !== 'prepared') {
        await assert.rejects(turn, { kind: 'refused' });
        assert.deepEqual(calls, []);
        continue;
      }
      assert.equal((await turn).text, 'Welcome');
      await workspace.confirmDelivery();
      active = false;
      await assert.rejects(workspace.confirmDelivery(), { kind: 'authority' });
      assert.deepEqual(calls, [[prior, current], [prior, current]]);
    }
  });
});

test('a failed catalog or connection releases its original observation once and cannot reopen it', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    const request = await job(lane, 1);
    const assignment = await admitWorkspaceTurn(request.assignment, env);
    assert(assignment?.workspaceTurnKey);
    for (const stage of ['catalog', 'connect']) {
      const failure = new Error(stage);
      const offered: object[] = [];
      const released: object[] = [];
      configureWorkspaceTurnHost({
        read: async () => selection,
        async catalog(context): Promise<ApprovedReadCatalog> {
          offered.push(context);
          if (stage === 'catalog') throw failure;
          return { tools: [], contextOnly: true, prepare: () => undefined, reviewWithoutRead: () => true };
        },
        async connect(context) {
          assert.equal(context, offered[0]);
          throw failure;
        },
        async release(context) {
          released.push(context);
          throw new Error('Synthetic cleanup failure');
        },
      });
      const workspace = await resumeWorkspaceTurn({ ...request, assignment });
      const execute = () => workspace.execute({
        message: 'Say hello.', turnId: request.turn.eventId, threadFileIds: [], contextComplete: true,
        execution: { runId: 'run-1', executionId: 'execution-1', fence: 1 },
      });
      await assert.rejects(execute(), error => error === failure);
      assert.equal(released.length, 0);
      if (stage === 'catalog') install(async () => selection);
      workspace.release();
      workspace.release();
      // Give node:test a turn to surface an unhandled cleanup rejection.
      await new Promise<void>(resolve => setImmediate(resolve));
      await assert.rejects(execute(), { kind: 'authority' });
      assert.equal(offered.length, 1);
      assert.equal(released.length, 1);
      assert.equal(released[0], offered[0]);
    }
  });
});

test('the workspace checks catalog limits and context-only eligibility before connecting', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    const request = await job(lane, 1);
    const { resolution } = await lane.stores.identity.provisionSlackMember({
      slackTeamId: WORKSPACE, slackUserId: request.turn.userId,
    });
    request.turn.actorMembershipId = resolution.membership.id;
    const assignment = await admitWorkspaceTurn(request.assignment, env);
    assert(assignment?.workspaceTurnKey);
    const unexpected = async (): Promise<never> => assert.fail('Unexpected tool call');
    const policy = { authorized: unexpected, execute: unexpected, screen: unexpected };
    for (const mode of [
      'fresh', 'restored', 'prior file', 'upload', 'attachment only', 'intake only',
      'files', 'skills', 'slack', 'web', 'failed web', 'managed',
      'incomplete', 'without opt-in', 'false flag', 'with tool', 'without review', 'excess tools', 'duplicate',
    ]) {
      const turn = { ...request.turn };
      if (mode === 'upload' || mode === 'attachment only') turn.attachments = [{ fileId: 'F0ARCHIVE02' }];
      if (mode === 'upload') turn.attachmentIntake = { status: 'ok', count: 1 };
      if (mode === 'intake only') turn.attachmentIntake = { status: 'invalid_metadata', count: 1 };
      const connected = new Error('Stop at the host connection');
      let connections = 0;
      configureWorkspaceTurnHost({
        read: async () => selection,
        async catalog(context): Promise<ApprovedReadCatalog> {
          if (mode === 'files') context.fileReaders({ ...policy, review: unexpected, confirmInventory: unexpected });
          if (mode === 'skills') context.skillReaders(policy);
          if (mode === 'slack') context.slackReaders(policy);
          if (mode === 'web') context.webReaders(webPolicy(context.turnId).policy);
          if (mode === 'failed web') {
            assert.throws(() => context.webReaders(webPolicy('other-job').policy), /Inactive workspace/);
          }
          if (mode === 'managed') {
            await context.managedReaders({ ...policy, providers: createManagedConnectionProviderRegistry([]) });
          }
          const empty = { tools: [], prepare: () => undefined };
          const reviewed = { ...empty, reviewWithoutRead: (text: string) => text === 'Welcome' };
          if (mode === 'excess tools' || mode === 'duplicate') return {
            ...reviewed,
            tools: Array.from({ length: mode === 'excess tools' ? 129 : 2 }, (_, i) => ({
              name: mode === 'duplicate' ? 'read' : 'read_' + i, description: 'Check the order.', inputSchema: { type: 'object' },
            })),
          };
          if (mode === 'without opt-in') return reviewed;
          if (mode === 'false flag') return { ...reviewed, contextOnly: false as unknown as true };
          if (mode === 'with tool') return {
            ...reviewed, contextOnly: true, tools: [{ name: 'read', description: 'Check the order.', inputSchema: {} }],
          };
          if (mode === 'without review') return { ...empty, contextOnly: true };
          assert.equal(context.contextOnlyAvailable, mode === 'fresh');
          return { ...reviewed, contextOnly: true };
        },
        async connect(context, input, _target, catalog, launch) {
          connections++;
          assert.deepEqual(launch.uploads, []);
          assert.equal(readDescriptorDigest(checkReadCatalog(catalog).descriptor), launch.descriptorDigest);
          assert.throws(() => context.slackReaders(policy), { kind: 'refused' });
          assert.equal(catalog.contextOnly, true);
          assert.match(input.message, /For this turn, no tools are available[.]/);
          throw connected;
        },
      });
      const workspace = await resumeWorkspaceTurn({ ...request, turn, assignment });
      const pending = workspace.execute({
        message: 'Say hello.', turnId: turn.eventId, execution: { runId: 'run-1', executionId: 'execution-1', fence: 1 },
        ...(mode !== 'restored' && { threadFileIds: mode === 'prior file' ? ['F0ARCHIVE01'] : [] }),
        ...(mode !== 'incomplete' && { contextComplete: true }),
      });
      if (mode === 'fresh') await assert.rejects(pending, error => error === connected);
      else await assert.rejects(pending, { kind: 'refused' }, mode);
      assert.equal(connections, mode === 'fresh' ? 1 : 0, mode);
    }
  }, { sharedStore: true });
});

test('the owner receives exactly the declarations used during preparation, including their original order', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    const request = await job(lane, 1);
    const assignment = await admitWorkspaceTurn(request.assignment, env);
    assert(assignment?.workspaceTurnKey);
    const tool = (name: string) => ({
      name, description: 'Read the current page.', inputSchema: { type: 'object', properties: { page: { type: 'string' } } },
    });
    const first = tool('read_web_page');
    const tools = [first, tool('web_search')];
    const source: ApprovedReadCatalog = { tools, prepare() { assert.equal(this, source); return undefined; } };
    const original = structuredClone(tools);
    const digest = (catalog: ApprovedReadCatalog) => readDescriptorDigest(checkReadCatalog(catalog).descriptor);
    const expected = digest(source);
    const connected = new Error('Stop at the host connection');
    configureWorkspaceTurnHost({
      read: async () => selection,
      catalog: async () => source,
      async connect(_context, input, _target, catalog, launch) {
        assert.equal(launch.memoryEpoch, 7);
        assert.equal(launch.descriptorDigest, expected);
        assert.equal(digest(catalog), expected);
        assert.notEqual(digest({ ...source, tools: [...tools].reverse() }), expected);
        assert.notEqual(digest({ ...source, reviewWithoutRead: () => true }), expected);
        assert.match(input.message, /Use read_web_page/);
        assert(!JSON.stringify(input).includes(expected));
        first.inputSchema.properties.page.type = 'integer';
        assert.notEqual(digest(source), expected);
        tools.splice(0);
        source.prepare = () => assert.fail();
        assert.deepEqual(catalog.tools, original);
        assert(Object.isFrozen(catalog) && Object.isFrozen(catalog.tools));
        assert(Object.isFrozen(catalog.tools[0]!.inputSchema.properties));
        assert.equal(catalog.prepare(first.name, {}, { callId: 'one', remainingAfter: 1 }), undefined);
        assert.equal(digest(catalog), expected);
        throw connected;
      },
    });
    const workspace = await resumeWorkspaceTurn({ ...request, assignment, memoryEpoch: 7 });
    await assert.rejects(workspace.execute({
      message: 'Read the page.', turnId: request.turn.eventId, threadFileIds: [],
      execution: { runId: 'run-1', executionId: 'exec-1', fence: 1 },
    }), error => error === connected);
  });
});

test('a Web Chat access check cannot change the catalog or restore an unknown upload order', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    const request = await job(lane, 1);
    request.turn.channelId = request.assignment.channelId = 'Dweb_abcdefghijklmnop';
    request.turn.source = 'dm_message';
    request.turn.channelType = 'im';
    const assignment = await admitWorkspaceTurn(request.assignment, env);
    assert(assignment?.workspaceTurnKey);
    let ready = false;
    const tools = [{ name: 'read_web_page', description: 'Read this page.', inputSchema: { type: 'object' } }];
    const connected = new Error('Stop at the host connection');
    configureWorkspaceTurnHost({
      read: async () => selection,
      async catalog() {
        ready = true;
        return { tools, prepare: () => undefined };
      },
      async connect(_, input, _target, catalog, launch) {
        assert.equal(launch.uploads, undefined);
        assert.equal(tools[0]!.name, 'web_search');
        assert.deepEqual(catalog.tools.map(tool => tool.name), ['read_web_page']);
        assert.match(input.message, /Use read_web_page/);
        assert.doesNotMatch(input.message, /Use web_search/);
        assert.equal(launch.descriptorDigest, readDescriptorDigest(checkReadCatalog(catalog).descriptor));
        throw connected;
      },
    });
    const workspace = await resumeWorkspaceTurn({
      ...request, assignment,
      async confirmWebTurn() {
        if (ready) tools[0]!.name = 'web_search';
        return true;
      },
    });
    await assert.rejects(workspace.execute({
      message: 'Read the page.', turnId: request.turn.eventId,
      execution: { runId: 'run-1', executionId: 'exec-1', fence: 1 },
    }), error => error === connected);
  });
});

test('ordinary selections, other providers and unconfigured hosts leave standard admission alone', async t => {
  setup(t, async () => ordinary);
  await withRunPlanLane(async lane => {
    const { assignment } = await job(lane, 0);
    const original = structuredClone(assignment);
    assert.equal(await admitWorkspaceTurn(assignment, env), undefined);
    const read = t.mock.fn(async () => selection);
    install(read);
    assert.equal(await admitWorkspaceTurn({ ...assignment, model: 'openai/example' }, env), undefined);
    assert.equal(read.mock.callCount(), 0);
    configureWorkspaceTurnHost(undefined);
    assert.equal(await admitWorkspaceTurn(assignment, env), undefined);
    assert.deepEqual(assignment, original);
  });
});

test('the optional canvas read is limited to Slack channel turns', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    for (const index of [0, 1]) {
      const request = await job(lane, index);
      const assignment = await admitWorkspaceTurn(request.assignment, env);
      assert(assignment?.workspaceTurnKey);
      const { plan, route, current } = await resumeWorkspaceTurn({ ...request, assignment });
      for (const includeCanvas of [false, true]) {
        const readers = workspaceSlackReaders({
          env, assignment, turn: request.turn, plan, route, current, turnId: request.turn.eventId,
          execution: { runId: 'unused', executionId: 'unused', fence: 1 },
        }, { includeCanvas, authorized: async () => assert.fail(), execute: async () => assert.fail() });
        const enabled = index === 1 && includeCanvas;
        assert.equal(readers.tools.some(t => t.name === 'read_slack_canvas'), enabled);
        assert.equal(!!readers.prepare('read_slack_canvas', {}, { callId: 'first', remainingAfter: 11 }), enabled);
      }
    }
  });
});

async function readerContext(
  lane: RunPlanLane, authority: 'legacy' | 'ledger', request: Awaited<ReturnType<typeof job>>,
) {
  const { work, identity, slackState } = lane.stores;
  const { env, turn } = request;
  const { resolution } = await identity.provisionSlackMember({ slackTeamId: WORKSPACE, slackUserId: turn.userId });
  turn.actorMembershipId = resolution.membership.id;
  const turnId = turn.eventId;
  const assignment = await admitWorkspaceTurn(request.assignment, env);
  assert(assignment?.workspaceTurnKey);
  const { run } = await work.admitShadowRun(prepareSlackShadowAdmission({
    turn, assignment, admittedAt: Date.now(), sourceVisibility: 'public', executionAuthority: authority,
  }));
  const runId = run.id;
  assert(await slackState.enqueueTurn!({
    turn, assignment, id: turnId, runId, evtKey: 'evt:' + turnId, msgKey: 'msg:' + turnId, executionAuthority: authority,
  }));
  if (authority === 'ledger') {
    const claim = await work.claimNextInteractiveRun({
      ownerId: 'fixture', authorityEpoch: 1, claimedAt: Date.now(), leaseDurationMs: 60_000,
    });
    assert.equal(claim?.fencingToken, 1);
  }
  const executionId = opaqueId('execution', runId) as RunExecutionId;
  await work.prepareRunInput({ runId, body: turn.text, sensitivity: 'public', preparedAt: Date.now() });
  await work.createRunExecution({
    runId, id: executionId, attemptNumber: 1, fencingToken: 1, executorKind: 'agent',
    agentName: assignment.agentId, canonicalModel: antigravityModel, startedAt: Date.now(),
  });
  await work.recordRunExecutionRoute({ executionId, recordedAt: Date.now() });
  const { plan, route, current } = await resumeWorkspaceTurn({ ...request, assignment });
  return { env, assignment, turn, plan, route, current, turnId, execution: { runId, executionId, fence: 1 } };
}

for (const authority of ['legacy', 'ledger'] as const) {
  test('file reads match the queued uploads and intake under ' + authority + ' authority', async t => {
    setup(t);
    await withRunPlanLane(async lane => {
      const request = await job(lane, 1);
      const upload = { fileId: 'F0PICNIC001' };
      request.turn.attachments = [upload];
      request.turn.attachmentIntake = { status: 'ok', count: 1 };
      const context = await readerContext(lane, authority, request);
      await lane.stores.work.markRunExecutionInvoked({
        executionId: context.execution.executionId, fencingToken: 1, invokedAt: Date.now(),
      });
      const admitted: string[] = [];
      const granted: string[][] = [];
      const prior = ['F0PICNIC002'];
      function readers(turn: typeof request.turn, order?: string[]) {
        return workspaceFileReaders({ ...context, turn }, order, {
          authorized: async () => true,
          confirmInventory: async ids => { granted.push([...ids]); return true; },
          async execute({ fileId }) { admitted.push(fileId); return undefined; },
          screen: async () => assert.fail(), review: async () => assert.fail(),
        });
      }
      assert.throws(() => readers(context.turn), /File read unavailable/);
      const empty = { ...context.turn };
      delete empty.attachments;
      delete empty.attachmentIntake;
      for (const turn of [
        { ...context.turn, attachments: [{ fileId: prior[0]! }] },
        empty,
        context.turn,
      ]) {
        const { catalog, uploads } = readers(turn, prior);
        const read = catalog.prepare('read_slack_file', { file: uploads[0] ?? 'file:1' }, {
          callId: 'read', remainingAfter: MAX_READS - 1,
        });
        assert(read);
        // Only the matching turn reaches the host, which declines before download.
        await assert.rejects(read(new AbortController().signal), /File read unavailable/);
      }
      assert.deepEqual(granted, [[prior[0], upload.fileId]]);
      assert.deepEqual(admitted, [upload.fileId]);
    }, { sharedStore: true });
  });
}

for (const authority of ['legacy', 'ledger'] as const) for (const name of ['read_slack_channel', 'read_slack_canvas']) {
  test(name + ' follows the active job and execution under ' + authority + ' authority', async t => {
    setup(t);
    await withRunPlanLane(async lane => {
      const { work, slackState } = lane.stores;
      const context = await readerContext(lane, authority, await job(lane, 1));
      const { turn, turnId, execution: { executionId } } = context;
      const admitted = t.mock.fn();
      const started = t.mock.fn();
      const released = t.mock.fn();
      let allowed = true;
      let beforeRead = () => {};
      let afterRead = () => {};
      assert.throws(() => workspaceSlackReaders(context, {
        webChatThreadOnly: true, authorized: async () => true, execute: () => assert.fail(),
      }), /Unavailable Web Chat thread/);
      const catalog = workspaceSlackReaders(context, {
        includeCanvas: name === 'read_slack_canvas',
        authorized: async () => allowed,
        async execute({ read }) {
          admitted();
          beforeRead();
          // No Slack account in this fixture. Only the screened refusal may leave the host.
          const result = JSON.parse(await read(started));
          assert.equal(result.status, 'not_read');
          await assert.rejects(read(started));
          afterRead();
          return { output: 'Unavailable', expectedReply: 'That channel is unavailable.' };
        },
      });
      const invoke = async () => {
        const read = catalog.prepare(name, { channel: turn.channelId }, { callId: 'call', remainingAfter: 1 });
        assert(read);
        const result = await read(new AbortController().signal);
        released(result.output);
      };
      assert.equal(started.mock.callCount(), 0);
      await assert.rejects(invoke(), /Workspace turn unavailable/);
      await work.markRunExecutionInvoked({ executionId, fencingToken: 1, invokedAt: Date.now() });
      allowed = false;
      await assert.rejects(invoke(), /Workspace turn unavailable/);
      assert.equal(admitted.mock.callCount(), 0);
      allowed = true;
      beforeRead = () => { allowed = false; };
      await assert.rejects(invoke(), /Workspace turn unavailable/);
      assert.equal(admitted.mock.callCount(), 1);
      assert.equal(started.mock.callCount(), 0);
      allowed = true;
      beforeRead = () => {};
      await invoke();
      assert.deepEqual(released.mock.calls.map(call => call.arguments), [['Unavailable']]);
      afterRead = () => { allowed = false; };
      await assert.rejects(invoke(), /Workspace turn unavailable/);
      assert.equal(released.mock.callCount(), 1);
      assert.equal(started.mock.callCount(), 2);
      allowed = true;
      await slackState.markTurnRecoveryRequired!(turnId, 'workspace_turn_reconciliation_required');
      await assert.rejects(invoke(), /Workspace turn unavailable/);
      assert.equal(started.mock.callCount(), 2);
    }, { sharedStore: true });
  });
}

const typed = 'https://events.example/schedule?day=1';

async function webJob(lane: RunPlanLane, search = false) {
  const request = await job(lane, 1);
  request.env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation', EXA_API_KEY: search ? 'fixture' : '' }, scope);
  request.turn.text = 'Read <' + typed + '|schedule>.';
  request.assignment.agent = {
    ...request.assignment.agent, instructions: 'See https://guide.example/ops/ for procedures.',
    name: 'Ops https://identity.example/other',
  };
  return request;
}

function webPolicy(turnKey: string) {
  const events: string[] = [];
  const policy: WorkspaceWebPolicy = {
    authorized: async () => true,
    input: {
      turn: createWebTurn(turnKey, { turnKey, reads: 0, searches: 0, sourced: [] }),
      async readPage(url) {
        events.push(url.href);
        return {
          outcome: 'read', url: url.href, status: 200, untrusted: true, instruction: WEB_CONTENT_INSTRUCTION,
          text: 'Doors open at ten.', links: [], truncated: false,
        };
      },
      async searchProvider(key, callId) {
        events.push('provider ' + key + ' ' + callId);
        return {
          async reserve() { events.push('reserve'); return undefined; },
          async search(query) { events.push(query); return []; },
        };
      },
    },
    async execute({ read }) {
      events.push('admitted');
      return read(() => events.push('started'));
    },
    async screen({ raw }) { return { output: JSON.parse(raw).outcome, reviewReply: () => true }; },
  };
  return { events, policy };
}

function webCall(catalog: ApprovedReadCatalog) {
  let count = 0;
  return async (name: string, args: Record<string, string>) => {
    const run = catalog.prepare(name, args, { callId: 'web-' + ++count, remainingAfter: MAX_READS - count });
    assert(run);
    return (await run(new AbortController().signal)).output;
  };
}

test('web reads require this job, an invoked execution and a grant still active after admission', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    const context = await readerContext(lane, 'legacy', await webJob(lane));
    const { turnId, execution: { executionId } } = context;
    const { events, policy } = webPolicy(turnId);
    assert.throws(() => workspaceWebReaders(context, webPolicy('different-job').policy), /Inactive workspace/);
    const read = () => webCall(workspaceWebReaders(context, policy))('read_web_page', { url: typed });
    await assert.rejects(read(), /Web read unavailable/);
    assert.deepEqual(events, []);
    await lane.stores.work.markRunExecutionInvoked({ executionId, fencingToken: 1, invokedAt: Date.now() });
    let allowed = true;
    policy.authorized = async () => allowed;
    const admit = policy.execute;
    policy.execute = async call => {
      allowed = false;
      return admit(call);
    };
    await assert.rejects(read(), /Web read unavailable/);
    assert.deepEqual(events, ['admitted']);
    allowed = true;
    policy.execute = admit;
    const run = workspaceWebReaders(context, policy).prepare('read_web_page', { url: typed }, {
      callId: 'accepted', remainingAfter: MAX_READS - 1,
    });
    assert(run);
    const signal = new AbortController().signal;
    const result = await run(signal);
    assert.equal(result.output, 'read');
    assert(result.reviewReply);
    assert.deepEqual(events, ['admitted', 'admitted', 'started', typed]);
    await lane.stores.slackState.markTurnRecoveryRequired!(turnId, 'workspace_turn_reconciliation_required');
    await assert.rejects(async () => result.reviewReply!('Doors open at ten.', signal), /Workspace turn unavailable/);
    await assert.rejects(read(), /Web read unavailable/);
    assert.equal(events.length, 4);
  }, { sharedStore: true });
});

test('web reads use saved Agent paths and only the human’s typed links', async t => {
  setup(t);
  for (const source of ['human', 'click', 'agent']) {
    await withRunPlanLane(async lane => {
      const request = await webJob(lane);
      if (source === 'click') request.turn.uiResponse = { surfaceId: 'card', namespace: 'ui', kind: 'button', choice: 0 };
      if (source === 'agent') request.turn.agentAsk = {
        fromAgentId: 'agent_orders', fromAgentName: 'Orders', originMessageTs: request.turn.messageTs,
      };
      const context = await readerContext(lane, 'ledger', request);
      const { executionId } = context.execution;
      await lane.stores.work.markRunExecutionInvoked({ executionId, fencingToken: 1, invokedAt: Date.now() });
      const { policy, events } = webPolicy(context.turnId);
      const invoke = webCall(workspaceWebReaders(context, policy));
      const page = (url: string) => invoke('read_web_page', { url });
      const saved = 'https://guide.example/ops/hours';
      assert.equal(await page(saved), 'read');
      assert.equal(await page('https://guide.example/other'), 'refused');
      assert.equal(await page('https://identity.example/other'), 'refused');
      assert.equal(await page(typed), source === 'human' ? 'read' : 'refused');
      assert.deepEqual(events.filter(event => event.startsWith('https://')), source === 'human' ? [saved, typed] : [saved]);
    }, { sharedStore: true });
  }
});

test('search requires both the frozen search capability and a host provider', async t => {
  setup(t);
  for (const configured of [false, true]) {
    await withRunPlanLane(async lane => {
      const context = await readerContext(lane, 'ledger', await webJob(lane, configured));
      assert.equal(context.plan.webSearch === true, configured);
      const { executionId } = context.execution;
      await lane.stores.work.markRunExecutionInvoked({ executionId, fencingToken: 1, invokedAt: Date.now() });
      const { policy, events } = webPolicy(context.turnId);
      const { searchProvider: _, ...input } = policy.input;
      const pages = workspaceWebReaders(context, { ...policy, input });
      assert.deepEqual(pages.tools.map(tool => tool.name), ['read_web_page']);
      const catalog = workspaceWebReaders(context, policy);
      const query = 'Harbor hours';
      assert.equal(catalog.tools.some(tool => tool.name === 'web_search'), configured);
      assert.deepEqual(events, []);
      if (configured) {
        assert.equal(await webCall(catalog)('web_search', { query }), 'results');
        assert.deepEqual(events, ['admitted', 'started', 'provider ' + context.turnId + ' web-1', 'reserve', query]);
      } else {
        assert.equal(catalog.prepare('web_search', { query }, { callId: 'unused', remainingAfter: 11 }), undefined);
        assert.deepEqual(events, []);
      }
    }, { sharedStore: true });
  }
});

test('a missing selection or funding and conflicting model details cannot launch a subscription turn', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    const request = await job(lane, 1);
    const pinned = await admitWorkspaceTurn(request.assignment, env);
    assert(pinned?.workspaceTurnKey);
    const modelRoute = routeFor('google', 'workspace-key');
    assert(modelRoute);
    const modelCredential = {
      providerId: 'google', credentialRefId: 'stored_example', version: 1, sourceKind: 'stored',
      scopeLabel: null, label: 'Example', unknownRotation: false,
    } as const;
    for (const change of [{ modelRoute }, { modelCredential }]) {
      refused(await admitWorkspaceTurn({ ...request.assignment, ...change }, env));
      await assert.rejects(resumeWorkspaceTurn({ ...request, assignment: { ...pinned, ...change } }));
    }
    const { modelUnavailable: _, ...unmarked } = pinned;
    const { workspaceTurnKey: _key, ...unselected } = pinned;
    for (const assignment of [unselected, unmarked, { ...pinned, workspaceTurnKey: 'other' }]) {
      await assert.rejects(resumeWorkspaceTurn({ ...request, assignment }));
    }
    const missing = await job(lane, 3);
    for (const turn of [missing.turn, { ...request.turn, workspaceId: 'TOTHER' }]) {
      await assert.rejects(resumeWorkspaceTurn({ ...request, turn, assignment: pinned }));
    }
    configureWorkspaceTurnHost(undefined);
    await assert.rejects(resumeWorkspaceTurn({ ...request, assignment: pinned }));
    install(async () => undefined);
    refused(await admitWorkspaceTurn(request.assignment, env));
    install(async () => selection);
    configurePlatformFunding(undefined);
    refused(await admitWorkspaceTurn(request.assignment, env));
  });
});

test('promotion and resumption refuse a change of connection or payer', async t => {
  let active: WorkspaceTurnSelection = selection;
  setup(t, async () => active);
  await withRunPlanLane(async lane => {
    const request = await job(lane, 0);
    const pinned = await admitWorkspaceTurn(request.assignment, env);
    assert(pinned?.workspaceTurnKey);
    const promoted = await admitWorkspaceTurn(request.assignment, env, pinned);
    assert.equal(promoted?.workspaceTurnKey, pinned.workspaceTurnKey);
    refused(await admitWorkspaceTurn(request.assignment, env, request.assignment));
    const resume = () => resumeWorkspaceTurn({ ...request, assignment: pinned });
    const prepared = await resume();
    for (const next of [{ ...selection, selectionRevision: 'replacement' }, ordinary]) {
      active = next;
      assert.equal(await prepared.current(), false);
      await assert.rejects(resume());
      refused(await admitWorkspaceTurn(request.assignment, env, pinned));
    }
  });
});

test('Slack admission keeps the current channel revision on each selected workspace job', async t => {
  setup(t, async requested => ({ ...selection, ...requested }));
  await withAdmissionFixture(async ({ admission, enqueued, stores, gateway }) => {
    const { config } = stores;
    const agent = await config.getAgent('agent_support');
    await config.updateAgent(agent.id, { model: antigravityModel }, agent.revision);
    const target = { workspaceId: 'T1', channelId: 'C1' };
    const channel = { ...target, label: 'support', lifecycle: 'active' as const };
    await config.putChannel(channel, 0);
    await config.putAgentChannelGrant({
      ...target, agentId: agent.id, status: 'active', createdByMembershipId: agent.creatorMembershipId!,
      channelLabel: channel.label, channelIsPrivate: false,
    }, 0);
    const call = gateway.call.bind(gateway);
    t.mock.method(gateway, 'call', async (...args: Parameters<typeof call>) => args[0] === 'conversations.info'
      ? { channel: {
          id: target.channelId, team_id: 'T1', name: channel.label, is_channel: true,
          is_member: true, is_private: false, is_archived: false,
        } }
      : call(...args));
    const root = '5200.000100';
    for (const index of [0, 1]) {
      if (index) await config.putChannel(channel, 1);
      const turn = dmTurn(index ? '5200.000200' : root, '<!subteam^SSUPPORT|@support> Give me the status.', {
        channelId: target.channelId, channelType: 'channel', source: 'app_mention', threadTs: root,
      });
      assert.equal((await admitSlackTurn(await admission(turn, { platformEnv: env }))).kind, 'admitted');
      const assignment = enqueued[index]?.assignment;
      assert(assignment?.workspaceTurnKey);
      assert.equal(assignment.channelRevision, index + 1);
    }
  });
});

test('Slack DM admission consults the Google API credential only after an explicit ordinary choice', async t => {
  let choice: WorkspaceTurnSelection['kind'] | undefined = 'subscription';
  setup(t, async requested => choice === 'subscription' ? { ...selection, ...requested } :
    choice === 'ordinary' ? { kind: 'ordinary', ...requested } : undefined);
  await withAdmissionFixture(async ({ admission, enqueued, stores }) => {
    const agent = await stores.config.getAgent('agent_support');
    await stores.config.updateAgent(agent.id, { model: antigravityModel }, agent.revision);
    const settings = stores.settings;
    assert(isModelCredentialStore(settings));
    const read = t.mock.method(settings, 'readModelCredential');
    for (const [index, next] of (['subscription', undefined, 'ordinary'] as const).entries()) {
      choice = next;
      const turn = dmTurn('520' + index + '.000100', '<!subteam^SSUPPORT|@support> Tell me the status.');
      const result = await admitSlackTurn(await admission(turn, { platformEnv: env }));
      assert.equal(result.kind, 'admitted');
      const assignment = enqueued[index]?.assignment;
      assert(assignment);
      assert.equal(!!assignment.workspaceTurnKey, choice === 'subscription');
      assert.equal(assignment.channelRevision, undefined);
      assert.equal(assignment.modelUnavailable, choice === 'ordinary' ? undefined : true);
      assert.equal(assignment.modelRoute?.payer, choice === 'ordinary' ? 'workspace-key' : undefined);
      assert.equal(read.mock.calls.some(call => call.arguments[0] === 'google'), choice === 'ordinary');
    }
  });
});

test('remembered managed choices follow only this requester and Agent in this conversation', async t => {
  setup(t);
  await withRunPlanLane(async lane => {
    const request = await job(lane, 1);
    request.turn.text = 'List calendars again.';
    const context = await readerContext(lane, 'ledger', request);
    const { agentId, memberId, channelId, threadTs } = context.route;
    const allowedCapabilities = ['calendar.calendars.list'];
    for (const label of ['Harbor', 'Studio']) {
      const id = 'calendar_' + label.toLowerCase();
      await lane.stores.config.createAgentOwnedConnection({
        account: {
          id, workspaceId: WORKSPACE, providerId: 'google', label, ownerKind: 'member',
          ownerMembershipId: memberId, createdByMembershipId: memberId, lifecycle: 'ready', secretRefId: 'unused_' + id,
          policy: {
            kind: 'managed', adapterId: 'composio', toolkit: 'googlecalendar', allowedCapabilities,
            principalRef: 'person_' + id, accountRef: 'remote_' + id,
          },
        },
        binding: { agentId, connectionAccountId: id, providerId: 'google', enabled: true, allowedCapabilities },
      });
    }
    const policy = {
      providers: createManagedConnectionProviderRegistry([]),
      authorized: async () => true, execute: async () => assert.fail(), screen: async () => assert.fail(),
    };
    const previous = {
      ...scope, agentId, channelId, threadTs, actorMembershipId: memberId, ownerIncarnation: context.plan.ownerIncarnation!,
      selections: [{ group: 'google:calendar', providerId: 'google', accountId: 'calendar_studio' }],
    };
    for (const change of [
      { actorMembershipId: 'another' }, { channelId: 'another' }, { threadTs: 'another' }, { agentId: 'another' },
      { ownerIncarnation: previous.ownerIncarnation + 1 }, { installationId: 'another' }, { workspaceId: 'another' },
    ]) {
      const pending = await workspaceManagedReaders(context, { ...policy, previous: { ...previous, ...change } });
      assert.equal(pending.ambiguous.length, 1);
      assert.deepEqual(pending.catalog.tools, []);
    }
    const readers = await workspaceManagedReaders(context, { ...policy, previous });
    assert.deepEqual(readers.catalog.tools.map(tool => tool.name), ['google_calendar_list_calendars']);
    assert.deepEqual(readers.ambiguous, []);
    const signal = new AbortController().signal;
    await assert.rejects(readers.current(signal), /Workspace turn unavailable/);
    await lane.stores.work.markRunExecutionInvoked({
      executionId: context.execution.executionId, fencingToken: 1, invokedAt: Date.now(),
    });
    assert.equal(await readers.current(signal), true);
    await lane.stores.slackState.markTurnRecoveryRequired!(context.turnId, 'workspace_turn_reconciliation_required');
    await assert.rejects(readers.current(signal), /Workspace turn unavailable/);
  }, { sharedStore: true });
});

for (const authority of ['legacy', 'ledger'] as const) {
  test('skill instructions must match the admitted job under ' + authority + ' authority', async t => {
    setup(t);
    await withRunPlanLane(async lane => {
      const request = await job(lane, 1);
      const skill = { name: 'crew-brief', description: 'Prepare a shift briefing.', instructions: 'Group by station.' };
      const saved = { ...skill, enabled: true };
      request.assignment.agent = { ...request.assignment.agent, skills: [saved, { ...saved, name: 'unused', enabled: false }] };
      const context = await readerContext(lane, authority, request);
      const { executionId } = context.execution;
      const signal = new AbortController().signal;
      const approved: string[] = [];
      const mount = (input = context) => workspaceSkillReaders(input, {
        authorized: async () => true,
        execute: ({ read }) => read(),
        async screen({ raw }) {
          approved.push(raw);
          return { output: raw, expectedReply: 'Ready' };
        },
      });
      const read = (input = context) => {
        const activate = mount(input).prepare('activate_skill', { name: skill.name }, { callId: 'one', remainingAfter: 1 });
        assert(activate);
        return activate(signal);
      };
      assert.deepEqual(context.plan.skills, [skill]);
      await assert.rejects(read(), /Skill unavailable/);
      await lane.stores.work.markRunExecutionInvoked({ executionId, fencingToken: 1, invokedAt: Date.now() });
      const changed = structuredClone(context.plan);
      changed.skills[0]!.instructions = 'Group by day.';
      assert.throws(() => mount({ ...context, plan: changed }), /Inactive workspace skills/);
      const assignment = structuredClone(context.assignment);
      assignment.agent.skills = [{ ...saved, instructions: 'Group by day.' }];
      await assert.rejects(read({ ...context, assignment, plan: changed }), /Skill unavailable/);
      assert.deepEqual(approved, []);
      const result = await read();
      assert.equal(result.output, skill.instructions);
      assert.deepEqual(approved, [skill.instructions]);
      await lane.stores.slackState.markTurnRecoveryRequired!(context.turnId, 'workspace_turn_reconciliation_required');
      await assert.rejects(async () => result.reviewReply!('Ready', signal), /Workspace turn unavailable/);
    }, { sharedStore: true });
  });
}
