import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { init, type AgentProps } from '@flue/runtime';
import { start } from '@flue/runtime/node';
import { createSlackTurnInput, rememberInProcessTurnInput, useAgentObjectStorageForTests } from '../src/agents/turn-input.ts';
import { compileRuntimePlanV2, deriveRuntimePlanInstanceId, type CompileRuntimePlanV2Input } from '../src/agents/runtime-plan.ts';
import { ChickpeaSlack } from '../src/agents/slack-thread.ts';
import { SlackHarnessTurn } from '../src/agents/slack-harness.ts';
import { shadowSubmission } from '../src/agents/submission-shadow.ts';
import { compareSubmission, submissionDigests, type Submission } from '../src/agents/submission-digest.ts';
import { currentMessageOnlyContext } from '../src/slack/thread-context.ts';
import { assembleSlackPrompt } from '../src/slack/web-client-context.ts';
import type { FlueDispatchEnvelopeV1 } from '../src/slack/turn-job-types.ts';
import { unusedEngineBinding, useOfflineEngineLaneForTests } from './fixtures/engine-binding.ts';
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
  const runtime = await start({ agents: [ChickpeaSlack, WorkerAgent], providers: [faux.provider] });
  const records: Record<string, unknown>[] = [];
  const info = console.info;
  t.mock.method(console, 'info', (record: Record<string, unknown>, ...args: unknown[]) => {
    if (record?.event === 'chickpea.native_engine.submission_shadow') records.push(record);
    else info(record, ...args);
  });
  try {
    await withTestRunLane(async lane => {
      useOfflineEngineLaneForTests({
        CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId: AGENT.id, engine: 'claude-code', ownerMembershipId: lane.actorMembershipId }]),
        ENGINE: unusedEngineBinding,
      });
      const parts = await lane.parts();
      let memoryUid: string | null = null;
      for (const name of ['new', 'fold', 'edit', 'memory', 'held-memory', 'management', 'coding', 'image', 'image-limited', 'failure']) {
        await t.test(name, async () => {
          const turn = {
            ...lane.turn, text: 'Check <42> & "43".',
            ...(name === 'edit' ? { edit: { editedTs: '1793440001.000100', previousText: 'Check 41.' } } : {}),
          };
          const { workspaceId, channelId, threadTs, eventId, messageTs, userId } = turn;
          const withMemory = name === 'memory' || name === 'held-memory';
          const input: CompileRuntimePlanV2Input = {
            turn, assignment: {
              workspaceId, channelId, agentId: AGENT.id, model: canonical, agent: { ...AGENT, model: canonical, repositories: [] },
            },
            instructions: 'Answer in Slack.', memoryEpoch: withMemory ? 3 : 1,
            runtimeModel: 'claude-code/' + model, runtimeModelRoute: { source: 'native_engine', engine: 'claude-code' },
            codingWorkspace: name === 'coding', webSearch: name === 'new',
            ...(name === 'image-limited' ? { imageCapability: {
              role: 'image', filled: true, acceptsImageInput: false, maxOutputsPerCall: 1, supportsOutputControls: false,
            } } : {}),
            ...(name === 'image' ? { imageCapability: { role: 'image', filled: true, acceptsImageInput: true } } : {}),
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
            schemaVersion: 2, agentName: 'chickpea-slack-v2', instanceId: withMemory ? deriveRuntimePlanInstanceId(plan) : 'shadow-' + name,
            uid: name === 'held-memory' ? memoryUid : null,
            idempotencyKey: name, message: {
              kind: 'signal', type: 'slack.message', tagName: 'slack_message', body,
              attributes: {
                workspaceId, channelId, threadTs: threadTs!, slackUserId: userId, eventId, messageTs,
                turnJobId: name, requesterText: turn.text, conversationKind: 'im',
                ...(name === 'management' ? { workspaceChangeTools: 'mounted' } : {}),
              },
            },
          };
          if (withMemory) rememberInProcessTurnInput(createSlackTurnInput({
            turnJobId: name, instanceId: envelope.instanceId, runtimePlan: plan, ...memory,
          }));
          const now = Date.now();
          const shadow = shadowSubmission(plan, envelope, memory, now,
            name === 'failure' ? () => { throw new Error('private failure'); } : undefined);
          assert.equal(shadow.reason, name === 'failure' ? 'render_failed' : name === 'held-memory' ? 'thread_memory' : 'static');
          if (name === 'new') {
            const reason = (overrides: Partial<CompileRuntimePlanV2Input>) =>
              shadowSubmission(compileRuntimePlanV2({ ...input, ...overrides }), envelope, {}, now).reason;
            const personal = parts.connections.find(({ account }) => account.policy.kind === 'api')!;
            assert.equal(reason({ effectiveConnections: [{ ...personal, scope: 'personal' }] }), 'personal_connection');
            assert.equal(reason({ connectionAuthorizations: parts.connectionAuthorizations! }), 'personal_connection');
            assert.equal(reason({
              effectiveConnections: parts.connections.filter(({ account }) => account.policy.kind === 'managed'),
            }), 'managed_connector');
            assert.equal(shadowSubmission(plan, { ...envelope, uid: 'held' }, {}, now).reason, 'thread_change_tools');
            assert.equal(shadowSubmission(plan, { ...envelope, message: {
              ...envelope.message, attributes: { ...envelope.message.attributes, threadFileIds: 'F000001' },
            } }, {}, now).reason, 'thread_files');
            assert.equal(shadowSubmission(plan, { ...envelope, message: {
              ...envelope.message, attributes: { ...envelope.message.attributes, attachmentFileIds: 'F000001' },
            } }, {}, now).reason, 'attachment');
          }
          const before = records.length;
          const harness = new SlackHarnessTurn({
            shadow, turnJobId: name, tools: 'mounted', reserved: /^cp_/, authorize: async () => true,
            open: () => ({
              firstPermit: true,
              job: { hostId: 'offline', harness: 'claude-code', instanceId: envelope.instanceId, submissionId: randomUUID(),
                generation: 1, fundingId: 'offline', model: canonical, expiresAt: now + 30_000 },
              async exchange({ job, command }) {
                return { job, progress: command.kind === 'start' ? { kind: 'answer', text: 'Done.' } : { kind: 'erased' } };
              },
            }),
          });
          faux.setResponses([async context => {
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
          await handle.read(receipt);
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
        });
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
  assert.equal(diff({ signals: { ...start.signals, effort: 'high' } }), 'signals');
});
