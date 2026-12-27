import assert from 'node:assert/strict';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import catalog from '../src/agents/shared-prefix-tools.json' with { type: 'json' };
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { init, type AgentProps } from '@flue/runtime';
import { start } from '@flue/runtime/node';
import { createSlackTurnInput, rememberInProcessTurnInput, useAgentObjectStorageForTests } from '../src/agents/turn-input.ts';
import { compileRuntimePlanV2, deriveRuntimePlanInstanceId, type CompileRuntimePlanV2Input } from '../src/agents/runtime-plan.ts';
import { WORKSPACE_DIRECT_TOOL_NAMES } from '../src/sandbox/workspace-tools.ts';
import { codingWorkspaceSkill } from '../src/sandbox/workspace-skill.ts';
import { ChickpeaSlack, runtimePlanSkills } from '../src/agents/slack-thread.ts';
import { SlackHarnessTurn } from '../src/agents/slack-harness.ts';
import { renderSubmission, submissionUploadMode } from '../src/agents/early-submission.ts';
import { shadowSubmission } from '../src/agents/submission-shadow.ts';
import { parseSubmissionShadow, compareSubmission, submissionDigests, type Submission } from '../src/agents/submission-digest.ts';
import { specs } from '../src/sandbox/native/engine-spec.ts';
import { currentMessageOnlyContext } from '../src/slack/thread-context.ts';
import { assembleSlackPrompt } from '../src/slack/web-client-context.ts';
import type { FlueDispatchEnvelopeV1 } from '../src/slack/turn-job-types.ts';
import { frozenSubscription, unusedEngineBinding, useOfflineEngineLaneForTests } from './fixtures/engine-binding.ts';
import { preloadManagedConnectionDetails } from '../src/connections/catalog/index.ts';
import { withEnv } from './helpers/env.ts';
import { AGENT, withTestRunLane } from './helpers/test-run-lane.ts';

const model = 'claude-sonnet-5-5';
const canonical = 'anthropic/' + model;
type Envelope = Extract<FlueDispatchEnvelopeV1, { schemaVersion: 2 }>;

// Only the Worker mounts workspace tools. Scope the target to the synchronous render.
function WorkerAgent(props: AgentProps) {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Cloudflare-Workers' } });
  useAgentObjectStorageForTests(() => ({ storage: { sql: { exec: () => ({ toArray: () => [] }) } } }));
  try { return ChickpeaSlack(props); }
  finally {
    useAgentObjectStorageForTests(undefined);
    Object.defineProperty(globalThis, 'navigator', prior);
  }
}

test('first native submission against independent Flue messages and the harness start', async t => {
  const faux = fauxProvider({ provider: 'claude-code', models: [{ id: model }], tokensPerSecond: 100_000 });
  const codexFaux = fauxProvider({ provider: 'codex', models: [{ id: 'gpt-6.1-terra' }], tokensPerSecond: 100_000 });
  const runtime = await start({ agents: [ChickpeaSlack, WorkerAgent], providers: [faux.provider, codexFaux.provider] });
  const records: Record<string, unknown>[] = [];
  const info = console.info;
  t.mock.method(console, 'info', (record: Record<string, unknown>, ...args: unknown[]) => {
    if (record?.event === 'chickpea.native_engine.submission_shadow') records.push(record);
    else info(record, ...args);
  });
  try {
    await withTestRunLane(async lane => {
      const parts = await lane.parts();
      const api = parts.connections.find(({ account }) => account.policy.kind === 'api')!;
      const managed = parts.connections.filter(({ account }) => account.policy.kind === 'managed');
      const mixedUids = new Map<string, string>();
      let memoryUid: string | null = null;
      for (const name of [
        'new', 'thread-files', 'fold', 'edit', 'memory', 'held-memory', 'management', 'coding', 'image', 'image-limited',
        'mixed', 'mixed-held', 'midnight', 'failure', 'codex-thread-files', 'codex-image', 'codex-mixed', 'codex-mixed-held',
      ]) {
        const engine = name.startsWith('codex-') ? 'codex' : 'claude-code';
        const scenario = name.replace(/^codex-/, '');
        const mixed = scenario.startsWith('mixed');
        const modelId = engine === 'codex' ? 'gpt-6.1-terra' : model;
        const canonical = specs[engine].provider + modelId;
        const mixedUid = mixedUids.get(engine) ?? null;
        useOfflineEngineLaneForTests({
          CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine }]),
          ENGINE: unusedEngineBinding,
        });
        await t.test(name, () => withEnv({ CHICKPEA_BOARD_ENABLED: mixed ? '1' : '0' }, async () => {
          if (mixed) await preloadManagedConnectionDetails([{ toolkit: 'gmail' }]);
          const turn = {
            ...lane.turn, text: 'Check <42> & "43".',
            ...(mixed ? { channelId: 'C0TESTRUN', channelType: 'channel' as const, source: 'app_mention' as const } : {}),
            ...(name === 'edit' ? { edit: { editedTs: '1793440001.000100', previousText: 'Check 41.' } } : {}),
          };
          const { workspaceId, channelId, threadTs, eventId, messageTs, userId } = turn;
          const withMemory = name === 'memory' || name === 'held-memory';
          const input: CompileRuntimePlanV2Input = {
            turn, assignment: {
              workspaceId, channelId, agentId: AGENT.id, modelRoute: frozenSubscription(workspaceId, engine),
              model: canonical, agent: { ...AGENT, model: canonical, repositories: [] },
            },
            instructions: 'Answer in Slack.', memoryEpoch: withMemory ? 3 : 1,
            runtimeModel: engine + '/' + modelId, runtimeModelRoute: { source: 'native_engine', engine },
            ...(mixed ? {
              effectiveConnections: [{ ...api, scope: 'personal' as const }, ...managed],
              connectionAuthorizations: parts.connectionAuthorizations!, personalReconnects: parts.personalReconnects!,
              browserCapability: parts.browserCapability!, websiteLogins: parts.websiteLogins!,
            } : {}),
            codingWorkspace: name === 'coding', webSearch: name === 'new',
            ...(name === 'image-limited' ? { imageCapability: {
              role: 'image', filled: true, acceptsImageInput: false, maxOutputsPerCall: 1, supportsOutputControls: false,
            } } : {}),
            ...(mixed || scenario === 'image' ? { imageCapability: { role: 'image', filled: true, acceptsImageInput: true } } : {}),
          };
          const plan = compileRuntimePlanV2(input);
          const memory = withMemory ? { memoryBlock: 'Orders ship on Wednesdays.' } : {};
          const body = assembleSlackPrompt(turn, currentMessageOnlyContext(turn), {
            ...(name === 'held-memory' ? {} : memory), memorySelected: !!memory.memoryBlock, currentRequestPolicyVersion: 2,
            progressiveStreamingOffered: name !== 'edit',
            ...(name === 'fold' ? { followUps: [{
              turnJobId: 'second', userId, messageTs: '1793440001.000100', text: 'Include shipping.',
            }] } : {}),
          });
          if (name === 'fold') assert.ok(body.includes('Include shipping.'));
          if (name === 'edit') assert.ok(body.includes('Check 41.'));
          const envelope: Envelope = {
            schemaVersion: 2, agentName: 'chickpea-slack-v2', instanceId: withMemory || mixed ? deriveRuntimePlanInstanceId(plan) : 'shadow-' + name,
            uid: mixed ? mixedUid : name === 'held-memory' ? memoryUid : null,
            ...(mixedUid && mixed ? { workspaceChangeToolsKept: false, fileRepairRequested: false } : {}),
            idempotencyKey: name, message: {
              kind: 'signal', type: 'slack.message', tagName: 'slack_message', body,
              attributes: {
                workspaceId, channelId, threadTs: threadTs!, slackUserId: userId, eventId, messageTs,
                turnJobId: name, requesterText: turn.text, conversationKind: mixed ? 'channel' : 'im',
                ...(mixed || scenario === 'thread-files' ? { threadFileIds: 'F000001' } : {}),
                ...(name === 'management' ? { workspaceChangeTools: 'mounted' } : {}),
              },
            },
          };
          if (withMemory || mixed) rememberInProcessTurnInput(createSlackTurnInput({
            turnJobId: name, instanceId: envelope.instanceId, runtimePlan: plan, ...memory,
          }));
          const now = Date.now() - (name === 'midnight' ? 86_400_000 : 0);
          // This harness supplies no prefix callback, so its start never requests snapshots.
          const shadow = shadowSubmission(plan, envelope, memory, now,
            name === 'failure' ? () => { throw new Error('private failure'); } : undefined,
            undefined, { CHICKPEA_SLACK_ANSWER_RELEASE: 'declared' });
          assert.equal(shadow.reason, name === 'failure' ? 'render_failed' : name === 'held-memory' ? 'thread_memory'
            : name === 'coding' ? 'unsupported_delivery' : envelope.uid ? 'static' : 'unbound_instance');
          if (name === 'coding') {
            const fresh = { ...envelope, initialData: plan, freshInstance: true as const };
            assert.equal(shadowSubmission(plan, fresh, {}, now).reason, 'unsupported_delivery');
            const skill = runtimePlanSkills(plan).find(s => s.name === 'workspace');
            assert.ok(skill && 'instructions' in skill);
            assert.equal(skill.instructions, codingWorkspaceSkill('direct').instructions);
            assert.doesNotMatch(skill.instructions, /workspace_task|coding worker/);
          }
          if (name === 'mixed-held') {
            const anchor = catalog.tools.find(t => t.name === 'reply_in_thread') ??
              catalog.segments.interactive.find(t => t.name === 'reply_in_thread');
            assert.ok(anchor);
            const original = anchor.name;
            try {
              anchor.name = 'missing';
              assert.equal(shadowSubmission(plan, envelope, memory, now).reason, 'render_failed');
            } finally { anchor.name = original; }
          }
          if (name === 'new') {
            const held = { ...envelope, uid: 'held', workspaceChangeToolsKept: false, fileRepairRequested: false };
            assert.equal(shadowSubmission(plan, held, {}, now).reason, 'static');
            assert.equal(shadowSubmission(plan, held, { replay: true }, now).reason, 'unsupported_delivery');
            assert.equal(submissionUploadMode(), 'file');
            await withCloudflareUserAgent(async () => {
              assert.equal(submissionUploadMode(), 'stream');
              const fresh = { ...envelope, initialData: plan, freshInstance: true as const };
              assert.equal(shadowSubmission(plan, held, {}, now).reason, 'static_if_same_build');
              assert.equal(shadowSubmission(plan, fresh, {}, now).reason, 'static_if_same_build');
              assert.equal(shadowSubmission(plan, envelope, {}, now).reason, 'unbound_instance');
              assert.equal(shadowSubmission(plan, { ...held, fileRepairRequested: true }, {}, now).reason, 'file_repair');
              assert.equal(shadowSubmission(plan, fresh, { replay: true }, now).reason, 'unsupported_delivery');
              assert.equal(shadowSubmission(plan, { ...fresh, previousBinding: {
                instanceId: 'other', uid: 'old',
              } }, {}, now).reason, 'unbound_instance');
            });
            for (const repair of [{}, { fileRepairRequested: true }]) {
              assert.equal(shadowSubmission(plan, { ...envelope, uid: 'held', workspaceChangeToolsKept: true,
                ...repair }, {}, now).reason, 'file_repair');
            }
            const reason = (overrides: Partial<CompileRuntimePlanV2Input>) =>
              shadowSubmission(compileRuntimePlanV2({ ...input, ...overrides }), held, {}, now).reason;
            const codex = compileRuntimePlanV2({
              ...input, assignment: { ...input.assignment, modelRoute: frozenSubscription(workspaceId, 'codex'), model: 'openai/gpt-5.5', effort: 'max' },
              runtimeModel: 'codex/gpt-5.5', runtimeModelRoute: { source: 'native_engine', engine: 'codex' },
            });
            const projected = renderSubmission({
              plan: codex, delivery: envelope.message, continuing: false, board: false, date: 'today', agent: undefined,
              memoryBlock: undefined,
              tools: ['exec_command', 'shell_command', 'mcp__foo', 'message_user', 'cp_read', 'read']
                .map(name => ({ name, description: name, inputSchema: {} })),
            });
            assert.deepEqual(projected.tools.map(t => t.name),
              ['cp_0_exec_command', 'cp_1_shell_command', 'cp_2_mcp__foo', 'cp_3_message_user', 'cp_4_cp_read', 'read']);
            assert.equal(projected.signals.effort, 'xhigh');
            const personal = parts.connections.find(({ account }) => account.policy.kind === 'api')!;
            assert.equal(reason({ effectiveConnections: [{ ...personal, scope: 'personal' }] }), 'static');
            assert.equal(reason({ connectionAuthorizations: parts.connectionAuthorizations! }), 'static');
            assert.equal(reason({
              effectiveConnections: parts.connections.filter(({ account }) => account.policy.kind === 'managed'),
            }), 'managed_connector');
            assert.equal(shadowSubmission(plan, { ...envelope, uid: 'held' }, {}, now).reason, 'thread_change_tools');
            assert.equal(shadowSubmission(plan, { ...held, message: {
              ...envelope.message, attributes: { ...envelope.message.attributes, threadFileIds: 'F000001' },
            } }, {}, now).reason, 'static');
            assert.equal(shadowSubmission(plan, { ...envelope, message: {
              ...envelope.message, attributes: { ...envelope.message.attributes, attachmentFileIds: 'F000001' },
            } }, {}, now).reason, 'attachment');
          }
          const before = records.length;
          const harness = new SlackHarnessTurn({
            settings: engine === 'codex' ? { effort: 'medium', clientWindow: 500_000 } : { effort: 'medium', maxOutputTokens: 128_000 },
            shadow, turnJobId: name, tools: 'mounted', reserved: specs[engine].reserved, authorize: async () => true,
            open: () => ({
              firstPermit: true,
              job: { hostId: 'offline', harness: engine, instanceId: envelope.instanceId, submissionId: randomUUID(),
                generation: 1, fundingId: 'offline', model: canonical, expiresAt: Date.now() + 30_000 },
              async exchange({ job, command }) {
                if (scenario === 'thread-files' && command.kind === 'start') {
                  const read = command.turn.reads.find(tool => tool.name === 'read_slack_file');
                  assert.ok(read);
                  assert.match(read.description, /view: true/);
                  assert.match(JSON.stringify(read.inputSchema), /"view":\{"type":"boolean"/);
                }
                if (plan.imageCapability?.filled && command.kind === 'start') {
                  const read = command.turn.reads.find(tool => tool.name === 'read_slack_file');
                  assert.ok(read);
                  assert.match(read.description, /savedImage/);
                  assert.match(JSON.stringify(read.inputSchema), /saved:/);
                }
                if (name === 'coding' && command.kind === 'start') {
                  const workspace = command.turn.reads.filter(t => t.name.startsWith('workspace_'));
                  assert.deepEqual(workspace.map(t => t.name), WORKSPACE_DIRECT_TOOL_NAMES);
                  assert.doesNotMatch(JSON.stringify(command.turn), /workspace_task|coding worker/);
                  assert.match(JSON.stringify(command.turn), /To attach a file from a coding workspace/);
                }
                if (mixed && command.kind === 'start') {
                  const names = command.turn.reads.map(tool => tool.name);
                  for (const expected of ['create_board_task', 'list_board_tasks', 'read_slack_file', 'connection_request',
                    'authorize_personal_connection', 'browser_open', 'browser_look', 'generate_image', 'recover_image', 'attach_file_to_connection']) assert.ok(names.includes(expected), expected);
                  assert.ok(names.some(n => n.includes('gmail')));
                }
                return { job, progress: command.kind === 'start' ? { kind: 'answer', text: 'Done.' } : { kind: 'erased' } };
              },
            }),
          });
          (engine === 'codex' ? codexFaux : faux).setResponses([async context => {
            const result = await harness.step(context.messages, new AbortController().signal);
            assert.deepEqual(result, { kind: 'answer', text: 'Done.' });
            return fauxAssistantMessage('Done.');
          }]);
          const handle = init(name === 'coding' ? WorkerAgent : ChickpeaSlack, {
            id: envelope.instanceId, ...(envelope.uid ? { uid: envelope.uid } : {}),
          });
          const receipt = await handle.dispatch({
            message: envelope.message, ...(envelope.uid ? {} : { initialData: plan }), idempotencyKey: name,
          } as Parameters<typeof handle.dispatch>[0]);
          if (name === 'memory') memoryUid = receipt.uid;
          if (mixed) mixedUids.set(engine, receipt.uid);
          const reply = await handle.read(receipt);
          assert.equal(reply.metadata?.fileRepairRequested, false);
          if (mixed || name === 'management') assert.equal(reply.metadata?.workspaceChangeToolsKept, false);
          await harness.close();
          assert.equal(records.length, before + 1);
          const record = records[before]!;
          assert.equal(record.lastInputAt, now);
          if (name === 'held-memory') {
            assert.equal(record.mismatch, 'instructions');
            assert.deepEqual(record.match, { instructions: false, tools: true, user: true, signals: true });
            return;
          }
          assert.equal(record.mismatch, name === 'failure' ? 'unavailable' : 'none');
          if (name !== 'failure') assert.deepEqual(record.match, { instructions: true, tools: true, user: true, signals: true });
          assert.doesNotMatch(JSON.stringify(record), /private failure|Check|Orders|T0TESTRUN|D0TESTRUN|U0TESTRUN/);
        }));
      }
    });
  } finally {
    useOfflineEngineLaneForTests(undefined);
    await runtime.stop();
  }
});

test('one change at a time is attributed to the changed part', () => {
  const a = { name: 'first', description: 'first', inputSchema: { type: 'object', required: [] } };
  const b = { ...a, name: 'second' };
  const start: Submission = {
    instructions: 'One\nTwo', tools: [a, b], user: 'hello', signals: { model: canonical, harness: 'claude-code', effort: null },
  };
  const diff = (change: Partial<Submission>) => compareSubmission(submissionDigests(start), submissionDigests({ ...start, ...change })).mismatch;
  assert.equal(diff({ tools: [b, a] }), 'tool_order');
  assert.equal(diff({ tools: [a, { ...b, inputSchema: { type: 'string' } }] }), 'tool_schema');
  assert.equal(diff({ tools: [a, { ...b, inputSchema: { required: [], type: 'object' } }] }), 'none');
  assert.equal(diff({ instructions: 'One\nThree' }), 'instructions');
  assert.equal(diff({ user: 'bye' }), 'user');
  assert.equal(diff({ history: { omitted: 1, items: [] } }), 'user');
  assert.equal(diff({ signals: { ...start.signals, effort: 'high' } }), 'signals');
});

test('old staged dynamic reasons remain readable', () => {
  for (const reason of ['personal_connection', 'thread_files', 'board', 'browser', 'api_connection', 'unverified_version', 'static_if_same_build']) {
    assert.equal(parseSubmissionShadow({ reason, lastInputAt: 0, renderMs: 0 }).reason, reason);
  }
});

test('only the first static, standalone Slack message of a member probes for a verified spare', async () => {
  const { chooseFirstStart } = await import('../src/agents/early-submission.ts');
  const facts = { runner: true, person: true, attempt: 1, command: false, recovery: false, stopped: () => false };
  const plan = { actorMembershipId: 'owner', conversation: { surface: 'channel_thread' } } as ReturnType<typeof compileRuntimePlanV2>;
  const skip = () => assert.fail('ineligible turn probed a spare');
  for (const [override, reason] of [
    [{ runner: false }, 'deployment'], [{ attempt: 2 }, 'recovery'], [{ recovery: true }, 'recovery'],
    [{ command: true }, 'surface'], [{ person: false }, 'surface'],
    [{ stopped: () => true }, 'stopped'],
  ] as const) {
    assert.equal(await chooseFirstStart({ ...facts, ...override }, plan, 'static', true, true, skip, 'runner', skip), reason);
  }
  assert.equal(await chooseFirstStart(facts, plan, 'static', false, true, skip, 'runner', skip), 'deployment');
  assert.equal(await chooseFirstStart(facts, plan, 'static', true, false, skip, 'runner', skip), 'recovery');
  assert.equal(await chooseFirstStart(facts, plan, 'remote_mcp', true, true, skip, 'runner', skip), 'remote_mcp');
  assert.equal(await chooseFirstStart(facts, plan, 'static', true, true, async () => false, 'runner', skip), 'miss');
  assert.equal(await chooseFirstStart(facts, plan, 'static', true, true, async () => true, 'runner', async () => 'runner'), 'eligible');
  await withCloudflareUserAgent(async () => {
    assert.equal(await chooseFirstStart(facts, plan, 'static', true, true, skip, 'runner', skip), 'unverified_version');
    assert.equal(await chooseFirstStart(facts, plan, 'static_if_same_build', true, true, skip, undefined, skip), 'missing_build');
  });
  for (const [proof, reason] of [['runner', 'eligible'], ['other', 'different_build'], [undefined, 'missing_build']] as const) {
    assert.equal(await chooseFirstStart(facts, plan, 'static_if_same_build', true, true, async () => true,
      'runner', async () => proof), reason);
  }
  assert.equal(await chooseFirstStart(facts, plan, 'static', true, true, skip, undefined, skip), 'missing_build');
});
