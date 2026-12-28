import { CODEX_VERSION } from '../src/sandbox/native/engine-spec.ts';
import { fileCheckRequests } from './helpers/file-check-requests.ts';
import { clearFunding } from './helpers/funded-schedule.ts';
import { savedSubscription } from './fixtures/engine-binding.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { authorizeEngineSource, rejectEngineCredential, requestEngineRenewal } from '../src/config/engine-source.ts';
import { joinThinkingBudget } from '../src/sandbox/native/engine-link-budget.ts';
import { fakeClefEnv } from './helpers/fake-clef.ts';
import { authorizeEgress } from '../src/sandbox/native/engine-grant.ts';
import { catalogDigest } from '../src/sandbox/native/codex-outbound.ts';
import { setNodeRoutineSchedulerAvailable } from '../src/routines/runtime-state.ts';
import { look, openPicturePage } from './helpers/engine-picture.ts';
import { portsForBegin } from '../src/slack/legacy-turn-store.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { CfSlackStateStore } from '../src/config/cf-state-proxies.ts';
import type { TagStateRpc } from '../src/config/state-rpc.ts';
import { deriveSlackTurnInstanceId } from '../src/agents/runtime-plan.ts';
import { renderSlackReplyFooterBlock, replyFooterModelLabel } from '../src/slack/message-format.ts';
import { slackAgentThreadKey } from '../src/slack/thread-key.ts';
import { localSlackPresentationStatePort } from '../src/slack/presentation-state-port.ts';
import { ThreadRunnerJobStore } from '../src/slack/thread-runner-jobs.ts';
import { runnerTurnJobsPort, runThreadRunnerAlarm } from '../src/slack/thread-runner-loop.ts';
import { executeTurnJob, type TurnExecutionPorts } from '../src/slack/turn-executor.ts';
import { releasedSettlement } from './helpers/mixed-build.ts';
import { engineSandboxStandIn, PARAGRAPH, ENDING } from './helpers/engine-sandbox.ts';
import { existsSync } from 'node:fs';
import type { EngineTrace } from '../src/sandbox/native/engine-timing.ts';
import type { EngineReport } from '../src/sandbox/native/engine-contract.ts';
import { MainTiming } from '../src/sandbox/native/engine-host.ts';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { test, type TestContext } from 'node:test';

import {
  createAssistantMessageEventStream, createProvider, getCurrentTools,
  type AssistantMessage, type AssistantMessageEventStream, type JsonObject, type Message, type Model, type StreamFunction,
} from '@earendil-works/pi-ai';
import { instrument, useTool, type FlueExecutionInterceptor } from '@flue/runtime';
import { registerFlueAgents } from '@flue/runtime/internal';
import { sqlite, start } from '@flue/runtime/node';
import { Hono } from 'hono';

import { enroll, workspaceEnv, hostedPin, installHostedPin, useOfflineEngineLaneForTests } from './fixtures/engine-binding.ts';
import { TurnTimeline } from '../src/observability/turn-timeline.ts';
import { opaqueTurnRef, ModelStepMarks } from '../src/observability/runtime-latency.ts';
import { responseMetadataInterceptor, observeResponseMetadata } from '../src/usage/response-metadata.ts';
import { modelAccessInterceptor } from '../src/agents/model-access-lookup.ts';
import { createNativeEngineInterceptor } from '../src/agents/native-engine-provider.ts';
import { ChickpeaSlack } from '../src/agents/slack-thread.ts';
import { type EngineStart } from '../src/config/engine-authority.ts';
import { agentFailureDiagnosticsInterceptor, modelStepFacts } from '../src/slack/agent-failure-diagnostics.ts';
import { prepareAtHandoff, releaseStoredAdmission } from '../src/slack/engine-admission.ts';
import { abortSlackThreadAgent, promptSlackThreadAgent } from '../src/slack/flue-dispatch.ts';
import { sqlStorage } from './helpers/agent-object-sql.ts';
import {
  rememberInProcessTurnInput, readStagedSlackTurnInput, readStagedTurnInputJson,
  slackThreadCloudflareExtension, stageSlackTurnInputOnAgentObject,
} from '../src/agents/turn-input.ts';
import { admitSetupWake, channel } from '../src/channels/slack.ts';
import { configureModelRequestRecorder, currentModelRequestPurpose, observeModelAccess } from '../src/config/model-access.ts';
import { configureModelAccessResolver } from '../src/config/model-access.ts';
import { registerPiProvider } from '../src/config/pi-provider-registry.ts';
import { type EngineAuthorityRequest } from '../src/config/engine-authority.ts';
import { buildTagStateStores } from '../src/state/tag-state-stores.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import { noteAgentAuthoringActivation } from '../src/management/workspace-change-tools.ts';
import { memoryToolPolicyInterceptor, observeMemoryToolPolicy } from '../src/memory/tool-policy.ts';
import { engineSandboxId, nativeEnginesConfigured } from '../src/sandbox/native/engine-config.ts';
import { TOOL_BOUNDARY_PULL_INTERVAL_MS } from '../src/slack/follow-ups.ts';
import { observeSlackAnswerStep, slackToolBoundaryFoldInterceptor } from '../src/slack/follow-up-fold.ts';
import { resolveSlackInstallationExecutionContext } from '../src/slack/installation-execution.ts';
import { registerNodeSetupWakeAdmitter, setNodeTurnRelayWakeDefaults } from '../src/slack/node-turn-relay.ts';
import { observePresentationToolPolicy, presentationToolPolicyInterceptor } from '../src/slack/presentation-tool-policy.ts';
import { freezeRuntimePlanForTurn, PINNED_MODEL_REPAIR_TEXT, runTurn } from '../src/slack/run-turn.ts';
import { resolveAgentRunPlan } from '../src/agents/run-plan-resolution.ts';
import { createWorkspaceTools } from '../src/sandbox/workspace-tools.ts';
import { codingSandbox, checkout, clone } from './helpers/engine-workspace.ts';
import { AGENT_FAILURE_TEXT } from '../src/slack/web-client-presenter.ts';
import { workModelInvocationInterceptor } from '../src/work/model-invocation.ts';
import { installStubMcpServer } from './helpers/stub-mcp-server.ts';
import { MCP_ACCOUNT, MCP_TOOLS, MCP_URL } from './helpers/test-run-lane.ts';
import { AGENT, BOT, MEMBER, OWNER, OWNER_DM, PRIVATE_AGENT, PUBLIC_CHANNEL, TEAM, everyRow, opened, texts, withLane, type Lane } from './helpers/web-chat-lane.ts';

/**
 * One offline Slack lane on the Node target, with the Flue runtime and the
 * interceptors a Slack turn runs under. A signed Slack event goes in through
 * the events route, and the reply is read from the fake Slack backend.
 *
 * The engine object is a stand-in made of the real parts: EngineState
 * holds the grant, engineDaemon is the daemon, and prepareExecution drives
 * the fake CLI as its binary. The loopback Messages server spends and
 * reports through the state's `egress` for each actual request.
 *
 * Three things here are the lane's and not the product's. The offline lane
 * seam lets the Node target hold an engine route. The interceptor is given the
 * lane's env, which a Cloudflare Agent object reads from its own context. And
 * a Pi turn of the Agent's Anthropic model is answered by a scripted provider.
 */

const MODEL_ID = 'claude-sonnet-5-5';
const AGENT_MODEL = `anthropic/${MODEL_ID}`;
const READ = `mcp__${MCP_ACCOUNT}__${MCP_TOOLS.read}`;

function ordinaryFooter(agentModel: string) {
  return renderSlackReplyFooterBlock({
    agentName: 'Sprout', agentId: AGENT, publicUrl: 'https://chickpea.example',
    modelLabel: replyFooterModelLabel({ agentModel, codingWorkerRan: false }),
  }).elements[0]!.text;
}

const REPLY_FOOTER = ordinaryFooter(AGENT_MODEL);
const CODEX_FOOTER = ordinaryFooter('openai/gpt-6.1-terra');

// One purple pixel and a private text chunk. Neither goes in the fake CLI's report.
function pictureFixture() {
  const chunk = (name: string, data: Buffer) => {
    const bytes = Buffer.alloc(data.length + 12);
    bytes.writeUInt32BE(data.length);
    bytes.write(name, 4);
    bytes.set(data, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  // The privacy check also searches 18-byte prefixes across earlier retained images.
  const marker = randomUUID() + '-private-picture';
  const raw = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000001000000010802000000', 'hex')),
    chunk('tEXt', Buffer.from('Comment\0' + marker)),
    chunk('IDAT', deflateSync(Buffer.from([0, 128, 0, 128]))), chunk('IEND', Buffer.alloc(0)),
  ]);
  return { raw, marker };
}

interface ScriptCall { name: string; args: JsonObject }

// Pad a real JPEG with legal comment segments to hit the exact transport boundary.
async function phonePicture(size: number, marker: string) {
  const { JpegEncoder } = await import('image-in-browser/lib/src/formats/jpeg-encoder.js');
  const { MemoryImage } = await import('image-in-browser/lib/src/image/image.js');
  const jpeg = new JpegEncoder(80).encode({ image: new MemoryImage({ width: 8, height: 8, numChannels: 3 }) });
  const data = Buffer.alloc(size);
  data.set(jpeg.subarray(0, 2));
  let at = 2;
  const end = size - jpeg.length + 2;
  while (at < end) {
    const length = Math.min(65_535, end - at);
    assert.ok(length >= 4);
    data.writeUInt16BE(0xfffe, at);
    data.writeUInt16BE(length - 2, at + 2);
    if (at === 2) data.write(marker, at + 4);
    at += length;
  }
  data.set(jpeg.subarray(2), end);
  return data;
}

type PiReply = (model: Model<string>) => AssistantMessage['content'];

/** The Agent's Anthropic model on Pi: the judge's side call is answered as a reply, and each step by the next script entry. */
function piStandIn() {
  const model = {
    id: MODEL_ID, name: MODEL_ID, api: 'anthropic-messages', provider: 'anthropic', baseUrl: 'https://provider.invalid',
    reasoning: false, input: ['text', 'image'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000, maxTokens: 8_192,
  } as Model<'anthropic-messages'>;
  const script: PiReply[] = [];
  const pending: { forbidVision?: boolean; abort?: () => Promise<void>; react?: boolean; approval?: string } = {};
  const replies: Message[][] = [];
  const answer = (sent: Model<string>, content: AssistantMessage['content'], signal?: AbortSignal): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();
    const final: AssistantMessage = {
      role: 'assistant', content, api: sent.api, provider: sent.provider, model: sent.id, timestamp: Date.now(),
      stopReason: content.some((part) => part.type === 'toolCall') ? 'toolUse' : 'stop',
      usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    queueMicrotask(() => {
      const partial: AssistantMessage = { ...final, content: [] };
      stream.push({ type: 'start', partial: { ...partial } });
      if (pending.abort && signal) {
        signal.addEventListener('abort', () => {
          stream.push({ type: 'error', reason: 'aborted', error: { ...partial, stopReason: 'aborted', errorMessage: 'Aborted.' } });
          stream.end();
        }, { once: true });
        setTimeout(pending.abort, 10);
        return;
      }
      content.forEach((block, contentIndex) => {
        partial.content = [...partial.content, block];
        if (block.type === 'text') {
          stream.push({ type: 'text_start', contentIndex, partial: { ...partial } });
          stream.push({ type: 'text_delta', contentIndex, delta: block.text, partial: { ...partial } });
          stream.push({ type: 'text_end', contentIndex, content: block.text, partial: { ...partial } });
        } else if (block.type === 'toolCall') {
          stream.push({ type: 'toolcall_start', contentIndex, partial: { ...partial } });
          stream.push({ type: 'toolcall_end', contentIndex, toolCall: block, partial: { ...partial } });
        }
      });
      stream.push({ type: 'done', reason: final.stopReason as 'stop' | 'toolUse', message: final });
      stream.end();
    });
    return stream;
  };
  const vision: Message[][] = [];
  const requests: string[] = [];
  const stream: StreamFunction = (sent, context, options) => {
    requests.push(currentModelRequestPurpose() ?? 'unknown');
    if (currentModelRequestPurpose() === 'vision') {
      if (pending.forbidVision) throw new Error('Unexpected vision request.');
      vision.push(context.messages);
      return answer(sent, [{ type: 'text', text: 'A violet circle.' }]);
    }
    if (currentModelRequestPurpose() === 'attachment') {
      if (pending.forbidVision) throw new Error('Unexpected attachment inspection.');
      return answer(sent, [{ type: 'text', text: 'A label skill.' }]);
    }
    if (currentModelRequestPurpose() === 'intent') {
      if (JSON.stringify(context.messages).includes('Judge only whether the person')) {
        return answer(sent, [{ type: 'text', text: JSON.stringify({ approval: pending.approval ?? 'other' }) }]);
      }
      if (pending.react) return answer(sent, [{ type: 'text', text: JSON.stringify({
        disposition: 'react_only', reason: 'pure_ack', reaction: 'agreement', target: 'trigger',
      }) }]);
      return answer(sent, [{ type: 'text', text: JSON.stringify({ disposition: 'reply', reason: 'substantive_request' }) }]);
    }
    // Exercise the provider fetch wrapper against the in-process HTTP stand-in.
    void options?.fetch?.('http://127.0.0.1/offline-model');
    if (pending.abort) return answer(sent, [], options?.signal);
    replies.push(context.messages);
    const next = script.shift();
    assert.ok(next, 'a scripted Pi reply remains for every Pi step');
    return answer(sent, next(sent));
  };
  registerPiProvider(createProvider({
    id: 'anthropic', auth: { apiKey: { name: 'stand-in', resolve: async () => ({ auth: {} }) } },
    models: [model], api: { stream, streamSimple: stream },
  }));
  return { script, replies, requests, pending, vision };
}

const ingress = new Hono().route('/channels/slack', channel.route());

async function deliver(event: Record<string, unknown>, suffix = '') {
  const ts = String(event.event_ts ?? event.ts);
  const body = JSON.stringify({
    type: 'event_callback', team_id: TEAM, api_app_id: 'A0WEBCHAT1',
    event_id: `Ev${ts.replace('.', '')}${suffix}`, event_time: Math.floor(Number(ts)), event,
  });
  await signedRequest('events', body);
}

async function signedRequest(kind: 'events' | 'interactions', body: string) {
  const time = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', 'offline-signing-secret').update(`v0:${time}:${body}`).digest('hex');
  const tasks: Promise<unknown>[] = [];
  const response = await ingress.request('/channels/slack/' + kind, {
    method: 'POST', body,
    headers: { 'content-type': kind === 'events' ? 'application/json' : 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': String(time), 'x-slack-signature': `v0=${signature}` },
  }, undefined, { waitUntil: (task: Promise<unknown>) => tasks.push(task), passThroughOnException() {}, props: {} });
  assert.equal(response.status, 200);
  for (const task of tasks) await task;
}

async function provision(lane: Lane) {
  const { config } = lane.stores;
  const agent = await config.getAgent(AGENT);
  await config.updateAgent(AGENT, {
    model: AGENT_MODEL,
    slackPresence: {
      requestedHandle: 'sprout', normalizedHandle: 'sprout', desiredState: 'active', health: 'healthy', userGroupId: 'SSPROUT',
      avatar: { kind: 'generated', revision: 1, seed: 'sprout' },
    },
  }, agent.revision);
  await config.putConnectionAccount({
    id: MCP_ACCOUNT, providerId: 'orders-mcp', label: 'Orders', workspaceId: TEAM, ownerKind: 'team',
    createdByMembershipId: lane.owner.membership.id, secretRefId: `secret_${MCP_ACCOUNT}`, lifecycle: 'ready',
    policy: {
      kind: 'mcp', url: MCP_URL, transport: 'streamable-http', authMode: 'none', headerNames: [],
      discoveredTools: Object.values(MCP_TOOLS).map((name) => ({ name })), allowedTools: [MCP_TOOLS.read],
      toolPolicies: { [MCP_TOOLS.read]: { effect: 'read' }, [MCP_TOOLS.write]: { effect: 'write' } },
    },
  }, 0);
  await config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: MCP_ACCOUNT, providerId: 'orders-mcp', allowedCapabilities: [], enabled: true,
  });
}

interface UsageRow {
  provider: string; model: string; purpose: string; funding: string; outcome: string; id: string | null;
  input: number; output: number; cached: number; written: number; price: number | null; priced: string | null;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// These two Stop cases write state without sending Flue's abort. Let the
// provider's abort window expire on the next timer turn, after Stop is recorded.
function expireAbortWindow(t: TestContext) {
  const schedule = globalThis.setTimeout;
  const timer = t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms: number, ...args: unknown[]) => {
    // Only the provider passes a promise resolver directly. The worker's
    // shutdown watchdog has the same delay and a zero-argument callback.
    if (ms !== 5_000 || fn.length !== 1) return schedule(fn, ms, ...args);
    timer.mock.restore();
    return schedule(fn, 0, ...args);
  });
}

// Each group owns its lane, runtime and clock. Keep turns that read earlier
// history or memory in the same group, in order, under one test deadline.
const slackGroups = {
  routing: 'a Slack turn of an engine Agent runs through the production provider, interceptor, authorization and engine host',
  disconnect: 'Disconnect gives a pinned Agent repair reply, fences the next permit and restores ordinary Slack turns',
  members: 'Slack engine member controls, creator messages and subscription funding',
  tools: 'Slack engine tools, streaming, plan changes and memory replay',
  media: 'Slack engine pictures, files and image generation',
  runner: 'Slack engine runner steering and early starts',
  failures: 'Slack engine early stops and failures',
  management: 'Slack engine Agent changes, funding and approvals',
};

for (const name of Object.keys(slackGroups) as (keyof typeof slackGroups)[]) {
  test(slackGroups[name], t => runSlackGroup(t, name));
}

async function runSlackGroup(t: TestContext, name: keyof typeof slackGroups) {
  // Several simulated RPCs overlap the Node runner. Scope Worker keyring selection to the state call.
  const worker = new AsyncLocalStorage<boolean>();
  const agent = navigator.userAgent;
  t.mock.getter(Object.getPrototypeOf(navigator), 'userAgent', () => worker.getStore() ? 'Cloudflare-Workers' : agent);
  const withCloudflareUserAgent = <T>(run: () => Promise<T>) => worker.run(true, run);
  const seconds = Math.floor(Date.now() / 1000) - 60;
  let tick = 0;
  const timestamp = () => `${seconds}.${String(++tick).padStart(6, '0')}`;
  const previousKey = process.env.ANTHROPIC_API_KEY;
  // The Pi turns and the judge need the installation's Anthropic key to be present. The stand-in provider never sends it.
  process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-offline-not-a-key';
  const orders = {
    answers: [] as (string | Error)[],
    during: undefined as (() => Promise<void>) | undefined,
  };
  const mcp = installStubMcpServer(MCP_URL, Object.values(MCP_TOOLS), {
    inputSchema: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] },
    async onRequest(method) {
      if (method !== 'tools/call' || !orders.during) return;
      const during = orders.during;
      orders.during = undefined;
      await during();
    },
    answer() {
      const next = orders.answers.shift();
      assert.ok(next, 'the test set an answer for every read');
      return next;
    },
  });
  const skillFile = { id: 'F0000000LAB', name: 'SKILL.md', mimetype: 'text/plain',
    url_private_download: 'https://files.slack.com/files-pri/T123-F0000000LAB/SKILL.md' };
  const group = { id: 'SSPROUT', name: 'Sprout', handle: 'sprout', date_update: 1, date_delete: 0 };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    if (path === '/api/usergroups.list') return Promise.resolve(Response.json({ ok: true, usergroups: [group] }));
    if (path === '/api/usergroups.update') return Promise.resolve(Response.json({ ok: true, usergroup: group }));
    if (String(input) === 'https://slack.com/api/files.info') return Promise.resolve(Response.json({ ok: true, file: skillFile }));
    if (String(input) === skillFile.url_private_download) return Promise.resolve(new Response(
      '---\nname: parcel-label\ndescription: Format a label.\n---\nPrint the zone first.\n'));
    assert.equal(new URL(input instanceof Request ? input.url : String(input)).hostname, '127.0.0.1', 'the lane is offline');
    if (String(input) === 'http://127.0.0.1/offline-model') return Promise.resolve(new Response('ok'));
    return originalFetch(input, init);
  };
  const latencies: Record<string, unknown>[] = [];
  const info = console.info;
  const decisions: string[] = [];
  const shadows: Array<{ reason: string; mismatch: string; turnRef: string; match: Record<string, boolean> }> = [];
  const handoffs: unknown[] = [];
  const steering: unknown[] = [];
  const traces: EngineTrace[] = [];
  console.info = (record, ...args) => {
    if (record?.event === 'chickpea.native_engine.steering') steering.push(record);
    else if (record?.event === 'chickpea.native_engine.handoff') handoffs.push(record);
    else if (record?.event === 'turn_latency') latencies.push(record);
    else if (record?.event === 'chickpea.native_engine.early_start') decisions.push(record.reason);
    else if (record?.event === 'chickpea.native_engine.trace') traces.push(structuredClone(record));
    else if (record?.event === 'chickpea.native_engine.submission_shadow') shadows.push(record);
    else info(record, ...args);
  };
  const warn = console.warn;
  const engineEvents: Array<Record<string, unknown>> = [];
  console.warn = (...args: unknown[]) => {
    const [first] = args;
    if (first && typeof first === 'object' && String((first as { event?: unknown }).event).startsWith('chickpea.native_engine.')) {
      engineEvents.push(first as Record<string, unknown>);
    } else {
      warn(...args);
    }
  };

  let laneEnv: PlatformEnv | undefined;
  const standIn = await engineSandboxStandIn(() => nativeEnginesConfigured(laneEnv));
  try {
    await withLane(async (lane) => {
      await provision(lane);
      configureModelRequestRecorder((record) => lane.stores.usage.recordModelRequest(record));
      const pi = piStandIn();
      let resolutions = 0;
      let forbidCredential = false;
      let imageGrants: number | undefined;
      configureModelAccessResolver({ async resolve(grant: { providerId: string; runId: string }) {
        // Only the existing generation operation has a separate image-service grant.
        if (imageGrants !== undefined && grant.providerId === 'openai' && grant.runId === 'image-generation') {
          imageGrants++;
          return { apiKey: 'offline-image-only', baseUrl: 'https://image.invalid' };
        }
        resolutions++;
        if (forbidCredential) throw new Error('Unexpected workspace credential access.');
        return { apiKey: 'sk-ant-api03-offline-not-a-key' };
      } } as never);
      const engines = JSON.stringify([{ engine: 'claude-code' }]);
      const state = buildTagStateStores(lane.db, {}, { gatewayLeaseOwner: 'offline' });
      const { GATEWAY_DEPLOYMENT_IDENTITY_SETTING } = await import('../src/slack/gateway/identity.ts');
      state.settings.setSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING,
        JSON.stringify({ version: 1, deploymentId: 'deployment_' + 'x'.repeat(32) }));
      let stateEntries = 0;
      let rotations = 0;
      const renewalTasks: Promise<void>[] = [];
      let forcedPosts = 0;
      const memberChecks: EngineAuthorityRequest[] = [];
      const setVariable = (present: boolean) => {
        laneEnv = {
          ...workspaceEnv,
          CF_VERSION_METADATA: { id: 'fixture-build' },
          TAG_STATE: { getByName: () => ({
            async settingGetMany(keys: readonly string[]) {
              return { ok: true, value: state.settings.getSettings(keys).map(value => value ?? null) };
            },
            async configModelConnection(vendor: 'anthropic' | 'openai') {
              return { ok: true, value: await state.config.getModelConnection(vendor, laneEnv) };
            },
            async engineStart(request: EngineStart) {
              standIn.seen.starts++;
              if (standIn.seen.lose === 'stop-authority') standIn.seen.pressStop!();
              if (standIn.seen.lose === 'refused') return { ok: true, value: null };
              const value = await withCloudflareUserAgent(async () =>
                (await import('../src/config/engine-source.ts')).authorizeEarlySource(state, laneEnv!, structuredClone(request)));
              if (standIn.seen.lose === 'authority') {
                standIn.seen.lose = '';
                throw new Error('lost authority');
              }
              return { ok: true, value };
            },
            ...(standIn.seen.lose === 'missing-method' ? { engineStart: undefined } : {}),
            async engineScope(engine: 'claude-code' | 'codex') {
              return { ok: true, value: await withCloudflareUserAgent(async () =>
                (await import('../src/config/engine-source.ts')).engineScope(state, laneEnv!, engine)) };
            },
            async engineRenew(id: string) {
              return { ok: true, value: await withCloudflareUserAgent(async () => requestEngineRenewal(state, laneEnv!, id, {
                waitUntil(task) { renewalTasks.push(task); },
                async fetch() { forcedPosts++; return new Response(null, { status: 503 }); },
              })) };
            },
            async engineRejected(engine: 'claude-code' | 'codex', id: string) {
              return { ok: true, value: await withCloudflareUserAgent(() => rejectEngineCredential(state, laneEnv!, engine, id)) };
            },
            async engineAuthority(request: EngineAuthorityRequest) {
              stateEntries++;
              await standIn.seen.interrupt?.('authority');
              if (standIn.seen.refuseCatalog) {
                memberChecks.push(request);
                const { syntheticAccess } = await import('./fixtures/workspace-subscription.ts');
                const value = await withCloudflareUserAgent(() => authorizeEngineSource(state, laneEnv, request, true, {
                  async fetch() {
                    rotations++;
                    return Response.json({ access_token: syntheticAccess(Date.now() + 172_800_000), refresh_token: 'fabricated_rotated' });
                  },
                }));
                return { ok: true, value };
              }
              return { ok: true, value: await withCloudflareUserAgent(() => authorizeEngineSource(state, laneEnv, structuredClone(request))) };
            },
          }) },
          ENGINE: {
            idFromName(name: string) { return name; },
            get: (name: string) => ({

              engineLink(...args: Parameters<typeof joinThinkingBudget>) {
                const call = joinThinkingBudget(...args);
                if (!standIn.seen.early && call.op !== 'prepare') assert.equal(name, engineSandboxId(stagedReads.at(-1)!));
                return standIn.forTurn(name).engineLink(call);
              },
            }),
          },
          ...(present ? { CHICKPEA_NATIVE_ENGINES: engines } : {}),
        };
        useOfflineEngineLaneForTests(laneEnv);
      };

      function selectEngine(engine: 'claude-code' | 'codex') {


        Object.assign(laneEnv!, workspaceEnv);
        laneEnv!.CHICKPEA_NATIVE_ENGINES = engines.replace('claude-code', engine);
      }

      const stagedReads: string[] = [];
      const engineInterceptor = createNativeEngineInterceptor({
        env: () => laneEnv,
        staged(turnJobId) {
          stagedReads.push(turnJobId);
          const staged = readStagedSlackTurnInput(turnJobId);
          const part = standIn.seen.drift;
          if (part && staged?.early) staged.early.digests[part] = '0'.repeat(64);
          return staged;
        },
      });
      const db = sqlite();
      const connect = db.connect.bind(db);
      const persisted: string[] = [];
      const attachments: Buffer[] = [];
      db.connect = async () => {
        const stores = await connect();
        const { conversationStreamStore: stream, attachmentStore: store } = stores;
        const append = stream.append.bind(stream);
        const put = store.put.bind(store);
        stream.append = input => {
          if (forbidCredential) persisted.push(JSON.stringify(input.records));
          return append(input);
        };
        store.put = input => {
          if (forbidCredential) attachments.push(Buffer.from(input.bytes));
          return put(input);
        };
        return stores;
      };
      // Node has no Worker binding. Mount the direct tools for coding cases
      // and keep the production function identity for Flue dispatch.
      let workspace: ReturnType<ReturnType<typeof codingSandbox>['session']> | undefined;
      const Agent = Object.assign((props: Parameters<typeof ChickpeaSlack>[0]) => {
        const instructions = ChickpeaSlack(props);
        if (workspace) for (const tool of createWorkspaceTools({ directOnly: true, resolve: () => workspace })) useTool(tool);
        return instructions;
      }, ChickpeaSlack);
      const teammate = { kind: 'member' as const, membershipId: lane.member.membership.id };
      const fundedEngines = [['claude-code', AGENT_MODEL], ['codex', 'openai/gpt-6.1-terra']] as const;
      const ordersAccount = async () => (await lane.stores.config.listConnectionAccounts(TEAM)).find(a => a.id === MCP_ACCOUNT)!;
      const { testAdminAuthority, testAdminHeaders } = await import('./helpers/admin-auth.ts');
      const { createAdminRoutes } = await import('../src/admin/routes.ts');
      const admin = createAdminRoutes({ store: lane.stores.config, memory: lane.stores.memory,
        ...testAdminAuthority('fixture', undefined, undefined, {
          membershipId: teammate.membershipId, userId: lane.member.user.id, role: 'admin',
          organizationId: lane.member.membership.organizationId, authenticatorKind: 'test_slack_session',
          credentialId: 'fixture', correlationId: 'request', machine: false,
        }) });
      const remember = async (body: string, stale = false) => {
        const current = await lane.stores.memory.getAgentMemory(AGENT);
        const response = await admin.request('http://localhost/admin/api/agents/' + AGENT + '/memory', {
          method: 'PUT', headers: testAdminHeaders('fixture', { 'content-type': 'application/json' }),
          body: JSON.stringify({ body, expectedRevision: current.revision - Number(stale) }),
        });
        assert.equal(response.status, stale ? 409 : 200);
      };

      const runtime = await start({ agents: [Agent], providers: [], db });
      registerFlueAgents([{ identity: ChickpeaSlack.agentName, agent: ChickpeaSlack }]);
      const passThrough: FlueExecutionInterceptor = (_operation, _context, next) => next();
      const outcomes: unknown[] = [];
      const steps = new ModelStepMarks(Date.now, { info(record) {
        if (record.event === 'model_step') outcomes.push(record.outcome);
      } });
      const instruments: Array<[FlueExecutionInterceptor, Parameters<typeof instrument>[0]['observe']?]> = [
        [agentFailureDiagnosticsInterceptor],
        [responseMetadataInterceptor, observeResponseMetadata],
        [memoryToolPolicyInterceptor, observeMemoryToolPolicy],
        [presentationToolPolicyInterceptor, observePresentationToolPolicy],
        [slackToolBoundaryFoldInterceptor, observeSlackAnswerStep],
        [passThrough, noteAgentAuthoringActivation],
        [workModelInvocationInterceptor], [modelAccessInterceptor, observeModelAccess], [engineInterceptor],
        [(op, _ctx, next) => steps.intercept(op, next), event => steps.observe(event, undefined, modelStepFacts)],
      ];
      const disposers = instruments.map(([interceptor, observe = () => {}]) => instrument({ interceptor, observe, dispose() {} }));
      let mixed: 'old-reader' | 'old-writer' | undefined;
      let checkpoints = 0;
      let toolObserved: (() => void) | undefined;
      const runs = new Map<string, string>();
      const relay = {
        resolveInstallation: (workspaceId) => resolveSlackInstallationExecutionContext(workspaceId),
        executeTurn(turn, assignment, _platform, options) {
          if (options?.turnId && options.runId) runs.set(options.turnId, options.runId);
          // The fake workspace runs many turns in one second. Give each
          // opening its own budget so the timing assertions exercise Slack.
          // Only the checkpoint boundary is held back. A released store cannot
          // enroll or authorize an engine. Keep the real funding gates in place.
          if (mixed && options?.flueDispatch) {
            const dispatch = options.flueDispatch;
            const save = dispatch.recordSettlement.bind(dispatch);
            const mode = mixed;
            const ports = portsForBegin({ turnJobs: {
              recordFlueSettlement: (_id, value) => {
                checkpoints++;
                return save(releasedSettlement(value));
              },
            } } as TurnExecutionPorts, {});
            dispatch.recordSettlement = value => {
              assert.equal(value.outcome, 'completed');
              assert.equal(typeof value.fileRepairRequested, 'boolean');
              if (mode === 'old-reader') return ports.turnJobs.recordFlueSettlement(options.turnId!, value);
              checkpoints++;
              return save({ outcome: 'completed', settledAt: value.settledAt, result: value.result });
            };
          }
          const seen = standIn.seen;
          if (seen.early && options?.turnId && !options.engineRunnerAttempt) {
            assert.ok(state.turnJobs.assignRunner(options.turnId));
            state.turnJobs.confirmRunner(options.turnId);
          }
          return runTurn(turn, assignment, laneEnv, {
            ...options,
            ...(toolObserved ? {
              agentPrompt: input => promptSlackThreadAgent({
                ...input,
                onConversationChunk(chunk, submissionId) {
                  input.onConversationChunk?.(chunk, submissionId);
                  if (chunk.type === 'tool-input') toolObserved?.();
                },
              }),
            } : {}),
            ...(seen.early ? {
              locallyStopped: () => state.turnJobs.runnerView(options!.turnId!).job?.stop?.role === 'stopped',
              ...(seen.early === 'baseline' ? {} : { engineRunnerAttempt: seen.early === 'retry' ? 2 : 1 }),
              agentPrompt: async input => {
                // Use the Worker classifier and eligibility gate between the real
                // dispatch transaction and stage. Flue itself runs in Node.
                const prepare = input.state.prepare.bind(input.state);
                if (seen.lose === 'armed') input.state.earlyEngine = true;
                let restore = () => {};
                if (seen.worker) input.state.prepare = async (...args) => {
                  const envelope = await prepare(...args);
                  if (seen.lose === 'old-state' && envelope.schemaVersion === 2) delete envelope.engineBounds;
                  const target = t.mock.getter(Object.getPrototypeOf(navigator), 'userAgent', () => 'Cloudflare-Workers');
                  restore = () => target.mock.restore();
                  return envelope;
                };
                try {
                  return await promptSlackThreadAgent({ ...input,
                    dispatchAllowed: async () => {
                      if (seen.early === 'runner') {
                        while (!seen.requested && performance.now() - seen.stage < 3000) await new Promise(resolve => setTimeout(resolve, 2));
                        assert.ok(seen.requested, 'the first request arrived while dispatch was blocked');
                      }
                      if (seen.lose === 'dispatch') throw new Error('dispatch unavailable');
                      if (seen.lose === 'lost-spare') {
                        await releaseStoredAdmission(laneEnv!, state.turnJobs, options!.turnId!, true);
                        seen.events.push(standIn.grant() ? 'still active' : 'released');
                      }
                      return true;
                    },
                    onDispatchSent: () => {
                      seen.events.push('dispatch');
                      input.onDispatchSent?.();
                    },
                    stageTurnInput: async (staged, expected) => {
                      restore();
                      restore = () => {};
                      seen.events.push('stage');
                      // The control is already parked too. Neither interval includes CLI boot.
                      if (seen.early === 'baseline') {
                        const plan = input.runtimePlan!;
                        const route = plan.runtimeModelRoute;
                        assert.ok(route?.source === 'native_engine');
                        const sandbox = standIn.forTurn(engineSandboxId(staged.turnJobId));
                        const scope = await withCloudflareUserAgent(async () =>
                          (await import('../src/config/engine-source.ts')).engineScope(state, laneEnv!, route.engine));
                        assert.ok(scope);
                        const prepared = await sandbox.engineLink({
                          deploymentId: scope.installation,
                          op: 'prepare', engine: route.engine, readyBy: Date.now() + 15_000, turn: {
                            ...scope, turnJobId: staged.turnJobId, instanceId: staged.instanceId, flueSubmissionId: staged.submissionId!,
                            agentId: plan.agentId, apiModel: plan.model.split('/')[1]!,
                            ...(route.engine === 'codex' ? { engine: route.engine } : {}),
                          },
                        });
                        assert.ok(prepared.ok);
                      }
                      seen.stage = performance.now();
                      const build = seen.early === 'missing' ? undefined : seen.early === 'older' ? 'old-build' : 'fixture-build';
                      if (staged.early) {
                        assert.equal(seen.starts, 1, 'authority was sent alongside stage');
                        await new Promise(resolve => setTimeout(resolve, 5));
                        assert.equal(seen.spends, 0, 'no spend before proof');
                        assert.equal(seen.link.at(-1), 'prepare', 'no claim before proof');
                      }
                      const sql = sqlStorage();
                      const Agent = slackThreadCloudflareExtension.base(class {
                        ctx = { storage: { sql } };
                        env = { CF_VERSION_METADATA: { id: build } };
                      });
                      let proof: string | void;
                      try {
                        const object = Reflect.construct(Agent, [{ id: { name: staged.instanceId } }, {}]);
                        const env = { FLUE: { idFromName: () => staged.instanceId, get: () => object } };
                        proof = await stageSlackTurnInputOnAgentObject(env, 'FLUE', staged, expected);
                        const json = readStagedTurnInputJson(sql, staged.turnJobId)!;
                        rememberInProcessTurnInput(JSON.parse(json));
                        await input.state.stageTurnInput?.(json);
                      } finally {
                        sql.db.close();
                      }
                      if (seen.lose === 'receipt') {
                        const save = input.state.recordReceipt;
                        input.state.recordReceipt = async receipt => {
                          const result = await save(receipt);
                          if (seen.lose === 'receipt') {
                            seen.lose = '';
                            throw new Error('lost receipt response');
                          }
                          return result;
                        };
                      }
                      if (seen.lose === 'stage') throw new Error('lost stage response');
                      return proof;
                    },
                  });
                } finally {
                  restore();
                  input.state.prepare = prepare;
                }
              },
            } : {}),
            ...(options?.presentationState ? { presentationState: {
              ...options.presentationState,
              reserveSlackActivityStatus: () => ({ outcome: 'reserved' as const, budgetVersion: 1 }),
            } } : {}),
          });
        },
      } satisfies Parameters<typeof setNodeTurnRelayWakeDefaults>[0];
      setNodeTurnRelayWakeDefaults(relay);

      const pendingTurns = async () => {
        const list = lane.stores.slackState.listPendingTurns;
        assert.ok(list, 'the Node state store lists its pending turns');
        return list.call(lane.stores.slackState);
      };

      /** One Slack message to the Agent and everything its turn left behind. */
      async function say(input: {
        user: string; text: string; beforeAttach?: true; files?: object[]; thread?: string; reactionTo?: string; mode?: string; during?: (root: string) => Promise<void>;
      }) {
        standIn.seen.mode = input.mode ?? 'answer';
        const ts = timestamp();
        const root = input.thread ?? ts;
        const mark = lane.slack.wireLog.length;
        const usageMark = Number(lane.db.get('SELECT COALESCE(MAX(rowid), 0) AS mark FROM usage_model_requests')!.mark);
        const calls = mcp.calls.length;
        const link = standIn.seen.link.length;
        const launches = standIn.seen.launches.length;
        const reports = standIn.seen.reports.length;
        const read = stagedReads.length;
        const events = engineEvents.length;
        const traceMark = traces.length;
        const shadowMark = shadows.length;
        const entryMark = stateEntries;
        // Nine reads exceed the trace's 64-span window. Count authorizations
        // at their start for that turn, before the trace discards any spans.
        const starts = input.beforeAttach || input.mode === 'picture-budget' || (standIn.seen.script?.calls.length ?? 0) > 8 ? t.mock.method(MainTiming.prototype, 'start') : undefined;
        const responding = deliver(input.reactionTo ? {
          type: 'reaction_added', user: input.user, reaction: '+1', item_user: BOT, event_ts: ts,
          item: { type: 'message', channel: PUBLIC_CHANNEL, ts: input.reactionTo },
        } : {
          type: 'message', channel: PUBLIC_CHANNEL, channel_type: 'channel', user: input.user, ts,
          text: input.thread ? input.text : `<!subteam^SSPROUT|@sprout> ${input.text}`,
          ...(input.files ? { files: input.files } : {}),
          ...(input.thread ? { thread_ts: input.thread } : {}),
        });
        await input.during?.(root);
        await responding;
        const writes = lane.slack.wireLog.slice(mark)
          .filter(({ kind, method }) => kind === 'slack' && method.startsWith('chat.'));
        const footerBlock = (writes.at(-1)?.body.blocks as Array<{ elements?: Array<{ text?: string }> }> | undefined)?.at(-1);
        const turnJobId = `msg:${PUBLIC_CHANNEL}:${ts}`;
        const runId = runs.get(turnJobId);
        const gates = traces.slice(traceMark).flatMap(t => t.spans).filter(s => s.phase.startsWith('authorize_'));
        starts?.mock.restore();
        const count = starts?.mock.calls.filter(call => call.arguments[1].startsWith('authorize_')).length ?? gates.length;
        assert.equal(stateEntries - entryMark, count, 'one state entry per authorization');
        for (const gate of gates) assert.equal(gate.count, 1, gate.phase);
        return {
          root, mark, turnJobId,
          timing: latencies.filter(row => row.turnRef === opaqueTurnRef(turnJobId)),
          instance: lane.db.get('SELECT agent_instance_id AS instance FROM turn_jobs WHERE id = ?', turnJobId)?.instance,
          finals: lane.slack.finals().filter((entry) => entry.index >= mark).map((entry) => [entry.channel, entry.threadTs, entry.text]),
          footer: footerBlock?.elements?.[0]?.text,
          replyRows: lane.db.all(
            `SELECT provider, model, purpose, funding_source AS funding, outcome, provider_response_id AS id,
               input_tokens AS input, output_tokens AS output, cache_read_tokens AS cached, cache_write_tokens AS written,
               list_price_usd_micros AS price, price_version_id AS priced
             FROM usage_model_requests WHERE rowid > ? AND purpose = 'reply' ORDER BY rowid`, usageMark,
          ).map((row) => ({ ...row })) as unknown as UsageRow[],
          turnRow: { ...lane.db.get(
            `SELECT operation_status AS status, provider_route AS route, requested_provider AS provider,
               credential_ref_id AS credential, credential_version AS version, estimate_completeness AS estimate
             FROM usage_measurements WHERE operation_id = ?`, turnJobId,
          ) },
          routeEvidence: runId ? { ...lane.db.get(
            `SELECT provider_auth_route AS auth, catalog_source AS source, catalog_revision AS revision,
               catalog_digest AS digest, compiled_profile AS profile, model_credential_ref AS credential
             FROM run_executions WHERE run_id = ?`, runId,
          ) } : undefined,
          reads: mcp.calls.slice(calls),
          link: standIn.seen.link.slice(link),
          launches: standIn.seen.launches.slice(launches),
          reports: standIn.seen.reports.slice(reports),
          stagedReads: stagedReads.slice(read),
          engineEvents: engineEvents.slice(events),
          traces: traces.slice(traceMark), shadows: shadows.slice(shadowMark),
        };
      }

      async function streamedTurn(mode: 'stream' | 'stop-stream' | 'host' | 'host-tool' | 'host-activate' | 'host-cut', thread?: string) {
        const mark = lane.slack.wireLog.length;
        const visible = Promise.withResolvers<void>();
        const deadline = Promise.withResolvers<never>();
        const finish = Promise.withResolvers<void>();
        standIn.seen.continueAnswer = finish.promise;
        const log = lane.slack.wireLog;
        const push = log.push;
        log.push = (...entries) => {
          const length = push.apply(log, entries);
          queueMicrotask(() => {
            const text = lane.wire(mark)
              .filter(({ ok, method }) => ok && (method === 'chat.startStream' || method === 'chat.appendStream'))
              .flatMap(({ body }) => (body.chunks ?? []) as { type: string; text?: string }[])
              .filter(({ type }) => type === 'markdown_text').map(({ text }) => text).join('');
            if (text === PARAGRAPH) visible.resolve();
          });
          return length;
        };
        let waitingFor = 'Slack did not receive the first paragraph while the CLI waited.';
        const timer = setTimeout(() => deadline.reject(new Error(waitingFor)), 10_000);
        const turn = say({ user: OWNER, text: 'How do I find a missing parcel?', mode, ...(thread ? { thread } : {}) });
        try {
          await Promise.race([
            visible.promise, deadline.promise, turn.then(() => assert.fail('the turn ended before Slack received the paragraph')),
          ]);
          const start = lane.wire(mark).find(({ method }) => method === 'chat.startStream');
          assert.ok(start?.ok && start.responseTs, 'Slack opened the stream');
          assert.ok(!lane.sentToSlack(mark).includes('chat.stopStream'), 'the stream is still open');
          const { pid, helper } = standIn.seen.launches.at(-1)!.report();
          assert.ok(alive(pid), 'the CLI is still running when Slack holds the first paragraph');
          if (mode === 'stop-stream') {
            assert.ok(helper && alive(helper) && alive(-pid), 'the CLI has a live process group including a helper');
            waitingFor = 'Stop did not end the turn while the CLI waited.';
            await deliver({
              type: 'agent_session_stopped', channel: PUBLIC_CHANNEL, thread_ts: start.body.thread_ts, user: OWNER,
              event_ts: timestamp(), streaming_message_ts: [start.responseTs],
            });
            await Promise.race([turn, deadline.promise]);
          }
        } finally {
          clearTimeout(timer);
          log.push = push;
          finish.resolve();
          standIn.seen.continueAnswer = undefined;
          await turn;
        }
        return turn;
      }

      const usageOf = (report: EngineReport) => ({
        provider: 'claude-code', model: MODEL_ID, purpose: 'reply', funding: 'customer',
        outcome: report.state === 'final' ? 'completed' : 'stopped', id: report.responseId,
        input: report.usage.input, output: report.usage.output, cached: report.usage.cacheRead, written: report.usage.cacheWrite,
        price: null, priced: null,
      });
      const NO_EVIDENCE = { auth: null, source: null, revision: null, digest: null, profile: null, credential: null };
      /** A native turn's own usage row: the engine on its owner's plan, with no stored credential and no price. */
      const PI_TURN = {
        status: 'completed', route: 'anthropic', provider: 'anthropic', credential: 'cred_anthropic_environment', version: 1, estimate: 'complete',
      };
      const ENGINE_TURN = { route: 'claude-code', provider: 'claude-code', credential: null, version: null, estimate: 'not_priced' };

      async function configureImages() {
        const { PROVIDER_KEY_SETTING_KEYS } = await import('../src/config/provider-keys.ts');
        await lane.stores.settings.setSetting(PROVIDER_KEY_SETTING_KEYS.openai, 'offline-image-decoy');
        await lane.stores.config.putWorkspaceModelRole({
          workspaceId: TEAM, role: 'image', modelId: 'openai/gpt-image-2.5-flare',
        }, 0);
      }

      async function withdrawOrders() {
        const withdrawn = await ordersAccount();
        await lane.stores.config.putConnectionAccount({ ...withdrawn, lifecycle: 'revoked' }, withdrawn.revision);
      }

      async function enrollEngine(orders: 'ready' | 'revoked') {
        setVariable(true);
        await enroll(lane.stores.config, AGENT, AGENT_MODEL);
        await configureImages();
        if (orders === 'revoked') await withdrawOrders();
      }

      function observePictures(t: TestContext) {
        const logs: string[] = [];
        for (const level of ['log', 'warn', 'info', 'error', 'debug'] as const) {
          const write = console[level];
          t.mock.method(console, level, (...args: unknown[]) => {
            logs.push(JSON.stringify(args, (_key, value) => value instanceof Error ? value.stack : value));
            write(...args);
          });
        }
        pi.pending.forbidVision = forbidCredential = true;
        const { seen } = standIn;
        t.after(() => {
          seen.oldDaemon = seen.noMedia = pi.pending.forbidVision = forbidCredential = false;
          seen.viewed.length = 0;
          seen.script = undefined;
        });
        const start = persisted.length;
        return (markers: string[], extra: unknown[], retained = new Map<string, Buffer>()) => {
          let rows = everyRow(lane);
          // Generation already keeps one expiring original per saved handle.
          // Account for precisely those chunks. Any other copy still fails.
          for (const [id, bytes] of retained) {
            const entry = JSON.stringify({ key: 'generated_images:v1:' + id + ':0', value: bytes.toString('base64') });
            const masked = rows.replace(entry.slice(1, -1), '');
            assert.ok(rows !== masked, 'the existing recovery copy was retained');
            rows = masked;
          }
          const surfaces = [...logs, ...persisted.slice(start), rows, JSON.stringify(extra),
            ...attachments.map(bytes => bytes.toString('utf8')), ...attachments.map(bytes => bytes.toString('base64'))];
          assert.ok(logs.some(line => line.includes('native_engine.trace')));
          assert.ok(persisted.length > start);
          for (const marker of markers) {
            for (const needle of [marker, ...[0, 1, 2].map(offset =>
              Buffer.from(marker.slice(offset, offset + 18)).toString('base64'))]) {
              assert.ok(!surfaces.some(text => text.includes(needle)), 'private picture escaped the link');
            }
          }
          assert.equal(attachments.length, 0);
          assert.deepEqual([resolutions, pi.requests], [0, []]);
        };
      }

      async function removeOpenAI() {
        const { removePart, setting } = await import('../src/config/workspace-connection-record.ts');
        const store = { db: state.config.db, settings: state.settings, identity: state.identity, env: laneEnv! };
        store.db.transaction(() => {
          removePart(store, 'openai', 'access');
          removePart(store, 'openai', 'refresh');
          state.settings.deleteSetting(setting('openai'));
        });
      }

      async function codexTurn(t: TestContext) {
        await enroll(lane.stores.config, AGENT, 'openai/gpt-6.1-terra', 'codex');
        selectEngine('codex');
        t.after(async () => {
          await removeOpenAI();
          selectEngine('claude-code');
          await enroll(lane.stores.config, AGENT, AGENT_MODEL);
        });
      }

      async function routing() {
        let mixedThread = '';
        let piInstance: unknown;
        const piRaw = 'pi-only-detail-7781';
        function checkTiming(rows: Record<string, unknown>[], native: boolean) {
          assert.equal(rows.length, 1);
          const row = rows[0]!;
          for (const field of ['memory', 'planFreeze', 'memoryLease', 'history', 'names', 'judgmentBasis',
            'usageAdmission', 'presentationEligibility', 'titleDone', 'openingStatusSent', 'openingStatusAck',
            'promptAssembled', 'stageStart', 'stageReturn', 'dispatchSend', 'agentEntry', 'runnerResult',
            'presenterSend', 'slackAck', 'lastRequiredInput', ...(native ? [] : ['modelRequestSent', 'modelHeaders'])]) {
            assert.equal(typeof row[field + 'Ms'], 'number', field + ': ' + JSON.stringify(row));
          }
          assert.doesNotMatch(JSON.stringify(row), /order 4|channelId|userId|promptText/i);
        }

        await t.test('allow-listed without a funding row: the event takes the Pi path and the footer is unchanged', async () => {
          setVariable(true);
          orders.answers.push(piRaw);
          pi.script.push(
            () => [{ type: 'toolCall', id: 'call_pi_1', name: READ, arguments: { order: '42' } }],
            () => [{ type: 'text', text: 'Order 42 is packed.' }],
          );
          const { ConfigStoreLogic } = await import('../src/config/store.ts');
          const reads = t.mock.method(ConfigStoreLogic.prototype, 'getModelConnection');
          mixed = 'old-reader';
          const turn = await say({ user: OWNER, text: 'Is order 42 packed?' });
          mixed = undefined;
          assert.equal(checkpoints, 1);
          reads.mock.restore();
          assert.ok(reads.mock.callCount() >= 2, 'admission and live rechecks');
          checkTiming(turn.timing, false);
          mixedThread = turn.root;
          piInstance = turn.instance;
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'Order 42 is packed.']]);
          assert.equal(turn.footer, `Sprout | ${AGENT_MODEL} | <https://chickpea.example/admin/agents/agent_sprout|Configure>`);
          assert.ok(resolutions > 0, 'the ordinary control resolves its key');
          assert.deepEqual([turn.link, turn.launches.length, standIn.hosted()], [[], 0, false], 'the engine object was never addressed');
          assert.deepEqual(turn.reads, [MCP_TOOLS.read]);
          assert.deepEqual(turn.replyRows.map(({ provider, outcome }) => [provider, outcome]),
            [['anthropic', 'completed'], ['anthropic', 'completed']]);
          assert.notEqual(turn.routeEvidence?.source, null, 'a Pi run records its catalog route');
          assert.deepEqual(turn.turnRow, PI_TURN, 'a Pi turn\'s row names the provider and the credential it used');
          assert.equal(pi.replies.length, 2);
        });

        await t.test('a released runner checkpoint completes on a current store', async () => {
          pi.script.push(() => [{ type: 'text', text: 'Ready.' }]);
          mixed = 'old-writer';
          const turn = await say({ user: OWNER, text: 'Are you ready?' });
          mixed = undefined;
          assert.equal(checkpoints, 2);
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'Ready.']]);
        });

        await t.test('ordinary browser_look asks one tool-free question and returns only its answer', async t => {
          const jpeg = await phonePicture(2048, randomUUID());
          openPicturePage(t, () => jpeg);
          laneEnv!.BROWSERBASE_API_KEY = 'bb_offline';
          const before = pi.replies.length;
          try {
            pi.script.push(
              () => [{ type: 'toolCall', id: 'call_look', name: look.name, arguments: look.args }],
              () => [{ type: 'text', text: 'Violet.' }],
            );
            const turn = await say({ user: OWNER, text: look.args.question });
            assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'Violet.']]);
            assert.equal(pi.vision.length, 1);
            assert.deepEqual(getCurrentTools(pi.vision[0]!), []);
            const messages = pi.vision[0]!.filter(message => message.role !== 'system');
            assert.equal(messages.length, 1);
            assert.deepEqual(messages[0]!.content, [
              { type: 'text', text: 'Question: ' + look.args.question },
              { type: 'image', data: jpeg.toString('base64'), mimeType: 'image/jpeg' },
            ]);
            const result = JSON.stringify(pi.replies.at(-1));
            assert.match(result, /A violet circle/);
            assert.ok(!result.includes(jpeg.toString('base64')));
          } finally {
            delete laneEnv!.BROWSERBASE_API_KEY;
            pi.replies.length = before;
          }
        });

        // The no-Stop cases pin the pre-fence failure sequence, including
        // both Flue prompt interceptors and the runner's own failure.
        async function abortDuringModel(engine: boolean, stop: boolean) {
          const errors: string[] = [];
          const saved = console.error;
          console.error = (line, facts) => { errors.push(line?.event ?? facts?.stage ?? line); };
          const start = outcomes.length;
          const finish = Promise.withResolvers<void>();
          const seen = standIn.seen;
          if (engine) {
            seen.continueAnswer = finish.promise;
            laneEnv!.CHICKPEA_SLACK_ANSWER_RELEASE = 'host';
          }
          try {
            const result = await say({ user: OWNER, text: 'Where is order 43?', mode: engine ? 'host' : 'answer',
              async during(root) {
                const abort = async () => {
                  if (stop) assert.equal(state.turnJobs.steer({
                    kind: 'stop', threadKey: `${TEAM}:${PUBLIC_CHANNEL}:${root}`, source: 'typed',
                    stopperUserId: OWNER, cutoffTs: timestamp(),
                  }).outcome, 'stopped');
                  await abortSlackThreadAgent(state.turnJobs.runnerView(`msg:${PUBLIC_CHANNEL}:${root}`).job!.dispatchEnvelope!);
                };
                if (!engine) pi.pending.abort = abort;
                else seen.interrupt = async point => {
                  if (point !== 'poll') return;
                  seen.interrupt = undefined;
                  await abort();
                };
              },
            });
            assert.deepEqual({ errors, outcome: outcomes.slice(start), status: result.turnRow.status },
              stop ? { errors: [], outcome: ['aborted'], status: 'interrupted' } : {
                errors: ['agent.execution_failed', 'agent.execution_failed', 'run.failed'],
                outcome: ['error'], status: 'failed',
              });
          } finally {
            console.error = saved;
            delete pi.pending.abort;
            finish.resolve();
            seen.continueAnswer = seen.interrupt = undefined;
            delete laneEnv!.CHICKPEA_SLACK_ANSWER_RELEASE;
          }
        }

        await t.test('Pi abort without a Stop preserves failure diagnostics', () => abortDuringModel(false, false));
        await t.test('Pi abort with a recorded Stop is quiet', () => abortDuringModel(false, true));

        await t.test('a thread whose first turn ran on Pi: the native turn receives the Pi tool result once', async () => {
          pi.requests.length = resolutions = 0;
          await enroll(lane.stores.config, AGENT, AGENT_MODEL);
          setVariable(true);
          orders.answers.push('due Thursday');
          mixed = 'old-reader';
          const turn = await say({ user: OWNER, text: 'And when is order 43 due?', thread: mixedThread });
          mixed = undefined;
          assert.equal(checkpoints, 3);
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, mixedThread, 'Order 43: due Thursday']]);
          assert.equal(turn.footer, REPLY_FOOTER);
          assert.equal(pi.replies.length, 3, 'no Pi step answered this turn');
          assert.deepEqual([resolutions, pi.requests], [0, []]);
          assert.ok(piInstance && turn.instance === piInstance, 'both turns ran in the thread\'s one Flue instance');
          const { stdin } = turn.launches[0]!.report();
          for (const earlier of ['Is order 42 packed?', 'Order 42 is packed.', 'And when is order 43 due?']) {
            assert.ok(stdin.includes(earlier), `the engine's prompt holds "${earlier}"`);
          }
          assert.equal(stdin.split(piRaw).length, 2);
          assert.ok(JSON.stringify(pi.replies[1]).includes(piRaw), 'which the Pi turn itself did read');
        });

        await configureImages();
        const { ConfigStoreLogic } = await import('../src/config/store.ts');
        const roles = t.mock.method(ConfigStoreLogic.prototype, 'getAgentModelRole');
        let nativeThread = '';
        const firstRaw = 'ships Tuesday from dock 7';

        await t.test('one read tool call then an answer: one reply in the thread, the ordinary footer, one tool call, engine usage rows', async () => {
          orders.answers.push(firstRaw);
          const turn = await say({ user: OWNER, text: 'Where is order 43?' });
          checkTiming(turn.timing, true);
          assert.equal(turn.timing[0]?.turnRef, turn.traces[0]?.turnRef);
          nativeThread = turn.root;
          roles.mock.restore();
          assert.equal(roles.mock.calls.some(call => call.arguments[1] === 'image'), true,
            'the configured image service remains available');
          assert.deepEqual([resolutions, pi.requests], [0, []]);
          assert.deepEqual(turn.traces.map(t => t.process).sort(), ['companion', 'daemon', 'main']);
          assert.equal(new Set(turn.traces.map(t => t.turnRef)).size, 1);
          assert.equal(new Set(turn.traces.map(t => t.launchRef)).size, 1);
          const expected = {
            main: ['step_to_link', 'authorize_start', 'authorize_permit', 'authorize_result', 'authorize_read',
              'authorize_answer', 'claim', 'permit', 'result', 'poll', 'erase', 'answer_to_flue'],
            companion: ['reserve', 'container_start', 'inactivity_timeout', 'intercept_http', 'intercept_https',
              'readiness', 'active_commit', 'daemon_prepare', 'daemon_claim', 'claim_received', 'prepare_requested', 'parked_verified', 'claim_to_first_request', 'daemon_poll', 'daemon_permit', 'daemon_result',
              'daemon_erase', 'spend_commit', 'revoke', 'destroy'],
            daemon: ['boot_prepare', 'empty_bridge', 'catalog_refresh', 'catalog_status', 'home_ready', 'bridge_listening', 'permit_wait', 'prompt_written', 'spawn', 'privilege_check',
              'stdin_sent', 'input_released', 'mcp_initialize', 'mcp_tools_list', 'first_stdout', 'first_answer', 'exit', 'close'],
            outbound: [],
          };
          for (const trace of turn.traces) {
            assert.match(trace.turnRef, /^turn_[a-f0-9]{24}$/);
            assert.equal(trace.dropped, 0);
            for (const phase of expected[trace.process]) assert.ok(trace.spans.some(s => s.phase === phase), phase);
            for (const span of trace.spans) {
              assert.deepEqual(Object.keys(span).sort(), [
                ...(span.count === undefined ? [] : ['count']), 'endMs', ...(span.phase === 'container_start' ? ['instance'] : []), 'name', 'outcome', 'phase', 'startMs',
              ]);
              assert.ok(span.startMs >= 0 && span.endMs >= span.startMs);
              if (span.phase.startsWith('authorize_')) assert.equal(span.count, 1);
              if (span.phase === 'readiness') assert.equal(span.count, 1);
            }
          }
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, `Order 43: ${firstRaw}`]]);
          assert.equal(turn.footer, REPLY_FOOTER);
          assert.deepEqual(turn.reads, [MCP_TOOLS.read], 'one tool call reached the connection, through Flue');
          assert.deepEqual(turn.link, ['claim', 'permit', 'result', 'permit', 'erase']);
          assert.equal(turn.reports.length, 2);
          assert.deepEqual(turn.replyRows, turn.reports.map(usageOf), 'one row per model request, as the Worker counted it');
          assert.deepEqual(turn.turnRow, { status: 'completed', ...ENGINE_TURN });
          assert.deepEqual(turn.routeEvidence, NO_EVIDENCE, 'the run claims no catalog route and no key');
          assert.equal(standIn.grant(), undefined, 'the grant ended with the turn');
          assert.deepEqual(turn.stagedReads.length, 1);
          assert.deepEqual(turn.engineEvents, []);

          const [launch] = turn.launches;
          const report = launch!.report();
          assert.deepEqual(report.allowed, ['mcp__chickpea']);
          assert.deepEqual(report.listed, [
            'read', 'write', 'edit', 'bash', 'grep', 'glob', 'task', 'activate_skill', 'read_skill_resource',
            'post_artifact', 'complete_file_delivery', 'read_web_page', 'manage_scheduled_work', 'prepare_connector_setup',
            'inspect_workspace', 'discover_slack_channels', 'test_connection', 'inspect_connection', 'save_connection_key',
            'try_connection', 'inspect_memory', 'update_agent_memory', 'inspect_routines', 'request_chickpea_handoff',
            'export_workspace_recipe', 'preview_workspace_recipe', 'revoke_setup_link', 'import_skill', 'manage_agent_skill',
            'propose_skill_import', 'read_slack_list', 'read_slack_list_item', 'create_slack_list_item', 'update_slack_list_item',
            'create_slack_task_list', 'share_slack_list', 'read_slack_thread', 'read_slack_channel', 'lookup_slack_user',
            'start_slack_group_dm', 'read_slack_canvas', 'create_slack_canvas', 'update_slack_canvas', 'create_slack_channel',
            'reply_in_thread', 'present_table', 'present_cards', 'present_chart', 'present_details', 'ask_user', 'offer_actions',
            'request_form', 'update_card', 'stream_answer', 'generate_image', 'recover_image', 'read_slack_file', READ,
          ], 'the CLI received the full mounted roster under its Flue names');
          assert.equal(report.env.CLAUDE_CODE_OAUTH_TOKEN, launch!.placeholder);
          assert.match(launch!.placeholder, /^sk-ant-oat01-cpe-[0-9a-f]{32}$/);
          assert.ok(!('NATIVE_ENGINE_CLAUDE_TOKEN' in report.env));
          assert.ok(report.stdin.includes('Where is order 43?'));
          assert.ok(report.systemPrompt.includes('Help the team.'));
        });

        await t.test('a second native turn in the thread: the prompt holds the earlier answer and its tool result', async () => {
          standIn.seen.parkNext = true;
          orders.answers.push('signed for by R. Okafor');
          const turn = await say({ user: OWNER, text: 'Who signed for it?', mode: 'observe', thread: nativeThread });
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, nativeThread, 'Order 43: signed for by R. Okafor']]);
          assert.deepEqual(standIn.seen.callsBeforeSpend.filter(kind => kind !== 'poll'), ['claim'],
            'only observation may follow parked acceptance before the first spend');
          assert.equal(turn.launches.length, 1);
          const { stdin } = turn.launches[0]!.report();
          for (const earlier of ['Where is order 43?', `Order 43: ${firstRaw}`, 'Who signed for it?']) {
            assert.ok(stdin.includes(earlier), `the engine's prompt holds "${earlier}"`);
          }
          assert.equal(stdin.split(firstRaw).length - 1, 2, 'one result and one answer, without a duplicate Slack row');
          assert.deepEqual(turn.replyRows, turn.reports.map(usageOf));
        });

        await t.test('a teammate asks the shared Agent under the same workspace connection', async () => {
          orders.answers.push('packed');
          const turn = await say({ user: MEMBER, text: 'Where is order 43?' });
          assert.equal(turn.finals.length, 1);
          assert.ok(turn.launches.length);
          assert.ok(turn.reports.length);
          assert.equal(pi.replies.length, 3);
        });

        await t.test('a failed owner lookup spends nothing and the redelivered event gets one answer', async () => {
          const ts = timestamp();
          const event = {
            type: 'message', channel: PUBLIC_CHANNEL, channel_type: 'channel', user: OWNER, ts,
            text: '<!subteam^SSPROUT|@sprout> When is order 43 due?',
          };
          const identity = lane.stores.identity;
          const provision = identity.provisionSlackMember;
          const launches = standIn.seen.launches.length;
          const replies = () => lane.slack.finals().filter(entry => entry.threadTs === ts).map(entry => entry.text);
          let attempts = 0;
          identity.provisionSlackMember = async () => {
            attempts++;
            throw Object.assign(new Error('temporary lookup failure'), { retryable: true });
          };
          try {
            await deliver(event);
            assert.ok(attempts > 0);
            assert.deepEqual(replies(), []);
            assert.equal(standIn.seen.launches.length, launches);
            assert.equal(lane.db.get('SELECT id FROM turn_jobs WHERE id = ?', 'msg:' + PUBLIC_CHANNEL + ':' + ts), undefined);
          } finally {
            identity.provisionSlackMember = provision;
          }
          orders.answers.push('due Thursday');
          await deliver(event);
          await deliver(event);
          assert.deepEqual(replies(), ['Order 43: due Thursday']);
          assert.equal(standIn.seen.launches.length, launches + 1);
        });

        await t.test('the next speaker sees a teammate as history', async () => {
          const earlier = 'The shipping deadline is Friday.';
          const first = await say({ user: MEMBER, text: earlier });
          assert.equal(first.finals.length, 1);
          lane.slack.configure({ slack: { repliesPages: [{ messages: [
            { user: MEMBER, ts: first.root, thread_ts: first.root, text: earlier },
          ] }] } });
          try {
            orders.answers.push('due Wednesday');
            const reply = await say({ user: OWNER, text: 'When is order 43 due?', thread: first.root });
            assert.deepEqual(reply.finals, [[PUBLIC_CHANNEL, first.root, 'Order 43: due Wednesday']]);
            const { stdin } = reply.launches[0]!.report();
            assert.ok(stdin.includes(earlier));
            assert.ok(stdin.includes('When is order 43 due?'));
            assert.equal(reply.launches.length, 1);
          } finally {
            lane.slack.configure({ slack: { repliesPages: [{ messages: [] }] } });
          }
        });

        await withdrawOrders();
        await t.test('engine abort without a Stop preserves failure diagnostics', () => abortDuringModel(true, false));
      }

      async function members() {
        const message = (thread_ts: string, text: string) => ({
          type: 'message', channel: PUBLIC_CHANNEL, channel_type: 'channel', user: MEMBER, ts: timestamp(), thread_ts, text,
        });
        async function twice(event: Record<string, unknown>) {
          await deliver(event);
          await deliver(event);
          await deliver(event, 'again');
        }
        const seen = standIn.seen;

        async function browserReplies(engine: 'standard' | 'codex' | 'claude-code') {
          for (const text of ['approve', 'stop']) {
            await t.test(engine + ' member browser ' + text + ' answers only their own step once, including after redelivery with a new pending step', async () => {
              const { createBrowserAction, getBrowserAction } = await import('../src/browser/actions.ts');
              if (engine === 'standard') {
                pi.script.push(() => [{ type: 'text', text: 'Ready.' }], () => [{ type: 'text', text: 'Done.' }]);
              }
              const first = await say({ user: OWNER, text: 'Hello!', mode: 'plain-text' });
              const hold = () => createBrowserAction(lane.stores.settings, {
                workspaceId: TEAM, channelId: PUBLIC_CHANNEL, threadTs: first.root, agentId: AGENT,
                actorSlackUserId: MEMBER, actorMembershipId: lane.member.membership.id,
                loginId: 'wl_' + 'a'.repeat(32), host: 'example.org', url: 'https://example.org/',
                title: 'Plan', ref: 'e3', role: 'button', name: 'Confirm', occurrence: 0, action: 'click', description: 'Confirm',
              });
              const held = await hold();
              const event = message(first.root, text);
              const spends = () => engine === 'standard' ? pi.replies.length : seen.spends;
              const start = spends();
              await twice(event);
              const answered = await getBrowserAction(lane.stores.settings, held.id);
              assert.equal(answered?.status, text === 'approve' ? 'approved' : 'consumed');
              if (text === 'approve') assert.equal(answered?.approvedMessageTs, event.ts);
              const next = await hold();
              await deliver(event);
              assert.equal((await getBrowserAction(lane.stores.settings, next.id))?.status, 'pending');
              assert.equal(spends(), start + 1);
              assert.ok(lane.db.get('SELECT id FROM turn_jobs WHERE id = ?', 'msg:' + PUBLIC_CHANNEL + ':' + event.ts));
            });
          }
        }

        setVariable(true);
        await browserReplies('standard');
        await enrollEngine('ready');

        async function memberControls(engine: 'codex' | 'claude-code') {
          const codex = engine === 'codex';
          const tool = codex ? 'tool' : 'answer';
          await t.test(engine + ' names a subscription limit in Slack and answers again after reset', async () => {
            const ask = () => say({ user: MEMBER, text: 'Hello!', mode: codex ? 'answer' : 'plain-text' });
            const errors = t.mock.method(console, 'error');
            seen.limit = true;
            const limited = await ask().finally(() => { seen.limit = false; errors.mock.restore(); });
            const endings = errors.mock.calls.map(call => call.arguments[0]).filter(line => line?.event === 'run.failed');
            assert.deepEqual(endings.map(line => [line.kind, line.engine, line.stage, line.cause, line.notice]),
              [['slack_thread', codex ? 'chatgpt_subscription' : 'claude_subscription', 'model', 'engine_plan_limit', 'posted']]);
            const provider = codex ? 'ChatGPT' : 'Claude';
            assert.deepEqual(limited.finals, [[PUBLIC_CHANNEL, limited.root,
              `This workspace's ${provider} subscription has reached its usage limit, so I can't answer right now. It works again when the limit resets.`]]);
            assert.equal(limited.launches.length, 1);
            assert.deepEqual(limited.replyRows.map(row => row.outcome), ['error']);
            const next = await ask();
            assert.deepEqual(next.finals, [[PUBLIC_CHANNEL, next.root, 'OK']]);
          });
          await t.test(engine + ' answers the built-in Agent DM, a private Agent and a teammate in web chat', async () => {
            const { config } = lane.stores;
            const model = codex ? 'openai/gpt-6.1-terra' : AGENT_MODEL;
            await config.putWorkspaceModelDefault({ workspaceId: TEAM, modelId: model, provenance: 'admin_selected',
              lastChangedByMembershipId: lane.owner.membership.id }, (await config.getWorkspaceModelDefault(TEAM))?.revision ?? 0);
            await config.updateAgent(PRIVATE_AGENT, { model }, undefined);
            seen.mode = codex ? 'answer' : 'plain-text';
            const before = seen.spends;
            const keyCalls = resolutions;
            const ts = timestamp();
            await deliver({ type: 'message', channel: OWNER_DM, channel_type: 'im', user: OWNER, ts, text: 'Hello Chickpea.' });
            assert.equal(seen.spends, before + 1, 'built-in DM');
            assert.ok(lane.slack.finals().some(row => JSON.stringify(row).includes(ts) && JSON.stringify(row).includes('OK')));
            for (const [as, agent] of [['member', AGENT], ['owner', PRIVATE_AGENT]] as const) {
              const conversation = await opened(lane, as, agent);
              const response = await lane.request(as, '/messages', { agent, key: 'send-' + engine + '-' + as,
                body: { conversation, text: 'Hello from the panel.' } });
              assert.equal(response.body.accepted, true, JSON.stringify(response.body));
              const until = Date.now() + 8_000;
              for (;;) {
                const read = await lane.request(as, '', { agent, query: 'conversation=' + conversation });
                assert.equal(read.status, 200);
                if (!read.body.running) {
                  assert.ok(texts(read.body).some(text => text.includes('OK')), JSON.stringify(texts(read.body)));
                  break;
                }
                assert.ok(Date.now() < until, 'web reply completed');
                await new Promise(resolve => setTimeout(resolve, 20));
              }
            }
            assert.deepEqual([seen.spends - before, resolutions], [3, keyCalls]);
          });
          for (const button of [false, true]) {
            await t.test(engine + ' member check-in and ' + (button ? 'button' : 'typed') + ' Stop during a tool', async () => {
              const start = seen.spends;
              orders.answers.push('already packed');
              const turn = await say({ user: OWNER, text: 'Look up the parcel.', mode: tool, async during(root) {
                orders.during = async () => {
                  await twice(message(root, 'Any update?'));
                  await twice(button ? {
                    type: 'agent_session_stopped', channel: PUBLIC_CHANNEL, thread_ts: root, user: MEMBER,
                    event_ts: timestamp(), streaming_message_ts: [],
                  } : message(root, '<!subteam^SSPROUT|@sprout> stop please!'));
                };
              } });
              assert.deepEqual(lane.wire(turn.mark).filter(w => w.method === 'chat.postEphemeral').map(w => w.body.user), [MEMBER]);
              assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, `Stopped by <@${MEMBER}>.`]]);
              assert.equal(seen.spends - start, 1);
              assert.deepEqual(turn.link.slice(-3), ['stop', 'erase', 'release']);
              assert.equal(standIn.grant(), undefined);
            });
          }
          await t.test(engine + ' member Stop before attach', async () => {
            const start = seen.spends;
            let sent = false;
            try {
              const turn = await say({ user: OWNER, text: 'Look up the parcel.', mode: 'plain-text', beforeAttach: true, async during(root) {
                seen.interrupt = async point => {
                  if (point !== 'authority') return;
                  seen.interrupt = undefined;
                  sent = true;
                  await twice(message(root, 'stop'));
                };
              } });
              assert.ok(sent);
              assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, `Stopped by <@${MEMBER}>.`]]);
              assert.equal(seen.spends, start);
              assert.equal(standIn.grant(), undefined);
            } finally {
              seen.interrupt = undefined;
            }
          });
          for (const text of ['!memory help', '!routines help']) {
            await t.test(engine + ' member ' + text + ' runs once without a model', async () => {
              const first = await say({ user: OWNER, text: 'Hello!', mode: 'plain-text' });
              const event = message(first.root, text);
              const start = seen.spends;
              const before = lane.slack.finals().length;
              const piStart = pi.requests.length;
              await twice(event);
              assert.equal(lane.slack.finals().length, before + 1);
              assert.match(lane.slack.finals().at(-1)!.text, /memory|routine|schedule/i);
              assert.deepEqual([seen.spends, pi.requests.length], [start, piStart]);
              assert.equal(state.turnJobs.getFrozenRuntimePlan(`msg:${PUBLIC_CHANNEL}:${event.ts}`), undefined);
            });
          }
          for (const text of ['approve', 'no thanks']) {
            await t.test(engine + ' member answers a pending change with ' + text, async t => {
              const { ManagementStoreLogic } = await import('../src/management/store.ts');
              const first = await say({ user: OWNER, text: 'Review this change.', mode: 'plain-text' });
              const event = message(first.root, text);
              const start = seen.spends;
              const proposalId = 'changeset_fixture';
              let pending = true;
              t.mock.method(ManagementStoreLogic.prototype, 'getActiveChangeSetProposal', () => pending ? {
                status: 'pending', proposedMessageTs: first.root, proposalId, operations: [{ kind: 'archive_agent' }],
              } as never : undefined);
              const retire = t.mock.method(ManagementStoreLogic.prototype, 'markChangeSetProposalStale', () => {
                pending = false;
                return { status: 'stale' } as never;
              });
              await twice(event);
              const id = `msg:${PUBLIC_CHANNEL}:${event.ts}`;
              if (text === 'approve') {
                const row = lane.db.get('SELECT turn_json FROM turn_jobs WHERE id = ?', id);
                assert.ok(row);
                assert.equal(JSON.parse(String(row.turn_json)).managementApprovalProposalId, proposalId);
              } else assert.equal(retire.mock.calls.length, 1);
              assert.equal(!!state.turnJobs.getFrozenRuntimePlan(id), text !== 'approve');
              assert.equal(seen.spends, start + Number(text !== 'approve'));
            });
          }
          await browserReplies(engine);
          for (const kind of ['browser', 'change']) {
            await t.test(engine + ' member ' + kind + ' buttons settle only their own card once', async t => {
              const { uiSurfaceId, uiValue, uiBlockId, uiActionId } = await import('../src/slack/ui/surface.ts');
              const { createBrowserAction, getBrowserAction } = await import('../src/browser/actions.ts');
              const { root, turnJobId } = await say({ user: OWNER, text: 'Hello!', mode: 'plain-text' });
              const start = seen.spends;
              const piStart = pi.requests.length;
              const { ManagementStoreLogic } = await import('../src/management/store.ts');
              const proposalId = 'changeset_card';
              let pending = false;
              t.mock.method(ManagementStoreLogic.prototype, 'getActiveChangeSetProposal', () => pending ? {
                status: 'pending', proposedMessageTs: root, proposalId, operations: [{ kind: 'archive_agent' }],
              } as never : undefined);
              const retire = t.mock.method(ManagementStoreLogic.prototype, 'markChangeSetProposalStale', () => {
                pending = false;
                return { status: 'stale' } as never;
              });
              const surface = lane.stores.slackState.executeUiSurface!;
              for (const choice of [0, 1]) {
                pending = kind === 'change';
                const held = pending ? undefined : await createBrowserAction(lane.stores.settings, {
                  workspaceId: TEAM, channelId: PUBLIC_CHANNEL, threadTs: root, agentId: AGENT,
                  actorSlackUserId: MEMBER, actorMembershipId: lane.member.membership.id,
                  loginId: 'wl_' + 'a'.repeat(32), host: 'example.org', url: 'https://example.org/',
                  title: 'Plan', ref: 'e3', role: 'button', name: 'Confirm', occurrence: 0, action: 'click', description: 'Confirm',
                });
                const id = uiSurfaceId(turnJobId, 'host-approval:' + choice);
                const messageTs = timestamp(), actionTs = timestamp(), now = Date.now();
                await surface({ kind: 'put_surface', record: {
                  id, namespace: 'host', workspaceId: TEAM, channelId: PUBLIC_CHANNEL, threadTs: root,
                  conversationThreadTs: root, conversationKind: 'channel', agentId: AGENT, turnJobId, requesterUserId: MEMBER,
                  spec: held ? { kind: 'approval', approval: 'browser_step', browserActionId: held.id, description: 'Confirm', host: held.host }
                    : { kind: 'approval', approval: 'workspace_change', proposalId },
                  status: 'open', messageTs, createdAt: now, updatedAt: now, expiresAt: now + 60_000,
                } });
                const click = (user: string) => signedRequest('interactions', new URLSearchParams({ payload: JSON.stringify({
                  type: 'block_actions', team: { id: TEAM }, user: { id: user }, api_app_id: 'A0WEBCHAT1', trigger_id: '123.456.abc',
                  container: { type: 'message', channel_id: PUBLIC_CHANNEL, message_ts: messageTs, is_ephemeral: false },
                  channel: { id: PUBLIC_CHANNEL }, message: { ts: messageTs, thread_ts: root },
                  actions: [{ type: 'button', action_id: uiActionId('host', 'approval', choice), block_id: uiBlockId('host', id, 1),
                    value: uiValue(id, choice), action_ts: actionTs }],
                }) }).toString());
                await click(OWNER);
                const open = await surface({ kind: 'get_surface', id });
                assert.ok(open.kind === 'surface' && open.surface?.status === 'open');
                if (held) assert.equal((await getBrowserAction(lane.stores.settings, held.id))?.status, 'pending');
                await click(MEMBER);
                await click(MEMBER);
                const current = await surface({ kind: 'get_surface', id });
                assert.ok(current.kind === 'surface' && current.surface?.resolution?.byUserId === MEMBER);
                if (held) assert.equal((await getBrowserAction(lane.stores.settings, held.id))?.status, choice ? 'consumed' : 'approved');
                else if (choice) assert.equal(retire.mock.calls.length, 1);
                else {
                  const row = lane.db.get('SELECT turn_json FROM turn_jobs WHERE id = ?', `msg:${PUBLIC_CHANNEL}:${actionTs}`);
                  assert.ok(row);
                  assert.equal(JSON.parse(String(row.turn_json)).managementApprovalProposalId, proposalId);
                }
                assert.equal(pi.requests.length, piStart);
                assert.equal(seen.spends - start, held ? choice + 1 : choice);
              }
            });
          }
          await t.test(engine + ' answers two members with attributed history', async () => {
            const earlier = 'The shipping deadline is Friday.';
            const start = seen.spends;
            const first = await say({ user: MEMBER, text: earlier, mode: codex ? 'answer' : 'plain-text' });
            assert.equal(first.launches.length, 1);
            assert.deepEqual(first.finals, [[PUBLIC_CHANNEL, first.root, 'OK']]);
            assert.equal(seen.spends, start + 1);
            lane.slack.configure({ slack: { repliesPages: [{ messages: [
              { user: MEMBER, ts: first.root, thread_ts: first.root, text: earlier },
            ] }] } });
            try {
              const question = 'Which day is the shipping deadline?';
              const reply = await say({ user: OWNER, text: question, thread: first.root, mode: 'deadline' });
              assert.equal(reply.launches.length, 1);
              const launch = reply.launches[0]!;
              const prompt: string = codex ? launch.frames().find(f => f.method === 'turn/start')!.params.input[0]!.text
                : launch.report().stdin;
              const [context, request] = prompt.split('Current Slack request (this is the only current user intent');
              const history = codex ? JSON.stringify(launch.frames().filter(f => f.method === 'thread/inject_items')) + context : context;
              const row = history!.split('\n').find(line => line.includes(earlier));
              assert.ok(row && history!.includes(MEMBER) && history!.includes(first.root));
              assert.ok(request?.includes(question) && !request.includes(earlier));
              assert.deepEqual(reply.finals, [[PUBLIC_CHANNEL, first.root, 'Friday']]);
              assert.equal(seen.spends - start, 2);
            } finally {
              lane.slack.configure({ slack: { repliesPages: [{ messages: [] }] } });
            }
          });
        }
        async function creatorFold(engine: 'codex' | 'claude-code') {
          const codex = engine === 'codex';
          const seen = standIn.seen;
          await t.test(engine + ' joins a teammate at the tool boundary and leaves undelivered input queued', async () => {
            const receipts = codex ? ['pinned'] : ['pinned', 'stream', 'assistant', 'answer', 'result', 'unnamed'];
            for (const path of ['accepted', 'history', 'old daemon', 'refused', 'stop', ...receipts]) {
              const twoRounds = receipts.includes(path);
              const previous = 'Read the fruit catalog.';
              const detail = 'The depot closes at noon.';
              let thread: string | undefined;
              if (path === 'history') {
                orders.answers.push('catalog page 37');
                const prior = await say({ user: OWNER, text: previous, mode: 'page' });
                thread = prior.root;
                const ts = timestamp();
                // Earlier channel history that predates this turn.
                lane.slack.configure({ slack: { repliesPages: [{ messages: [
                  { user: OWNER, ts: thread, thread_ts: thread, text: previous },
                  { user: MEMBER, ts, thread_ts: thread, text: detail },
                ] }] } });
              }
              const start = seen.spends;
              const launches = seen.launches.length;
              const piStart = pi.requests.length;
              const memberText = 'Also check the depot for my parcel.';
              const creatorText = 'Use the south depot instead.';
              const late: Promise<void>[] = [];
              let event: Record<string, unknown> | undefined;
              seen.oldDaemon = path === 'old daemon';
              orders.answers.push('warehouse receipt');
              if (twoRounds) {
                orders.answers.push('second depot receipt');
                const name = codex ? '$READ' : READ;
                seen.script = { calls: ['43', '44'].map(order => ({ name, args: { order } })), reply: 'OK', receipt: path };
              }
              try {
                const turn = await say({
                  ...(thread ? { thread } : {}),
                  user: OWNER, text: 'Look up my parcel.',
                  mode: twoRounds ? 'script' : path === 'refused' ? 'refuse-steer' : codex ? 'tool' : 'answer',
                  async during(root) {
                    orders.during = async () => {
                      const member = {
                        type: 'message', channel: PUBLIC_CHANNEL, channel_type: 'channel', user: MEMBER, ts: timestamp(),
                        thread_ts: root, text: memberText,
                      };
                      const ts = timestamp();
                      event = { ...member, ts, user: MEMBER, text: creatorText };
                      seen.mode = 'plain-text';
                      late.push(deliver(event));
                      const until = Date.now() + 5_000;
                      while (!lane.db.get('SELECT id FROM turn_jobs WHERE id = ?', `msg:${PUBLIC_CHANNEL}:${ts}`)) {
                        assert.ok(Date.now() < until, 'the creator message entered the queue');
                        await new Promise(resolve => setTimeout(resolve, 10));
                      }
                      late.push(deliver(event, 'again'));
                      if (path === 'stop') await deliver({ ...member, ts: timestamp(), text: 'stop' });
                    };
                  },
                });
                assert.ok(event);
                await Promise.all(late);
                const until = Date.now() + 10_000;
                for (;;) {
                  const pending = await pendingTurns();
                  assert.ok(Date.now() < until, 'the thread drained');
                  if (pending.length === 0) break;
                  await new Promise(resolve => setTimeout(resolve, 20));
                }
                await deliver(event);
                const first = turn.launches[0]!;
                const frames = codex ? first.frames() : [];
                const sent = codex ? frames.filter(f => f.method === 'turn/steer').map(f => f.params.input[0]!.text)
                  : first.report().followUps ?? [];
                const accepted = (twoRounds && path !== 'unnamed') || path === 'accepted' || path === 'history';
                assert.equal(first.grantLaunches, 1);
                if (thread) assert.equal(turn.shadows[0]?.reason, 'thread_history');
                else assert.equal(turn.shadows[0]?.match.signals, true);
                const stopped = path === 'stop';
                const waiting = !accepted && !stopped;
                assert.equal(sent.length, path === 'old daemon' || stopped ? 0 : 1, path);
                if (sent.length) {
                  assert.ok(sent[0]!.includes(creatorText));
                  assert.ok(!sent[0]!.includes(memberText));
                  const initial = codex ? frames.find(f => f.method === 'turn/start')!.params.input[0]!.text : first.report().stdin;
                  assert.ok(!initial.includes(creatorText));
                  if (thread) {
                    const [prior, current] = codex
                      ? [JSON.stringify(frames.find(f => f.method === 'thread/inject_items')), initial]
                      : initial.split('</prior_work>');
                    if (codex) {
                      const order = ['thread/inject_items', 'turn/start', 'turn/steer'];
                      assert.deepEqual(frames.map(f => f.method).filter(method => order.includes(method)), order);
                    }
                    assert.ok(prior && prior.includes(previous) && prior.includes('catalog page 37') && prior.includes('apples'));
                    assert.ok(!prior.includes(creatorText) && !prior.includes('Look up my parcel.'));
                    assert.ok(current && current.includes('Look up my parcel.'));
                    const row = current.split('\n').find(line => line.includes(detail));
                    assert.ok(row?.includes(MEMBER) && row.includes('role=human'));
                    assert.ok(!sent[0]!.includes(detail) && !sent[0]!.includes('catalog page 37'));
                  }
                  assert.match(JSON.stringify(codex ? frames : first.report().calls), /warehouse receipt/);
                }
                assert.equal(seen.launches.length - launches, waiting ? 2 : 1, path);
                assert.equal(seen.spends - start, stopped ? 1 : 1 + turn.reads.length + Number(waiting), path);
                assert.equal(pi.requests.length, piStart);
                assert.deepEqual(turn.reads, Array(twoRounds ? 2 : 1).fill(MCP_TOOLS.read));
                const replies = lane.slack.finals().filter(f => f.index >= turn.mark);
                assert.equal(replies.length, waiting ? 2 : 1, path);
                if (twoRounds) {
                  assert.equal(replies[0]!.text, 'OK', path);
                  assert.match(JSON.stringify(codex ? frames : first.report().calls), /second depot receipt/);
                }
                if (stopped) assert.equal(replies[0]!.text,
                  `Stopped by <@${MEMBER}>.\n\n1 message was not read and can be sent again.`);
                if (waiting) {
                  const next = seen.launches.at(-1)!;
                  const text: string = codex ? next.frames().find(f => f.method === 'turn/start')!.params.input[0]!.text
                    : next.report().stdin;
                  const request = text.split('Current Slack request (this is the only current user intent')[1];
                  assert.ok(request?.includes(creatorText) && !request.includes(memberText));
                  if (path === 'unnamed') assert.equal(replies[1]!.text, 'OK');
                }
                assert.equal(standIn.grant(), undefined);
              } finally {
                orders.during = undefined;
                if (thread) lane.slack.configure({ slack: { repliesPages: [{ messages: [] }] } });
                seen.oldDaemon = false;
                seen.script = undefined;
              }
            }
          });
        }
        await memberControls('claude-code');
        await creatorFold('claude-code');

        await t.test('a teammate folds into the current turn without starting a second engine', async () => {
          orders.answers.push('out for delivery');
          let late: Record<string, unknown> | undefined;
          const turn = await say({
            user: OWNER, text: 'Is order 43 out yet?',
            async during(root) {
              orders.during = async () => {
                late = {
                  type: 'message', channel: PUBLIC_CHANNEL, channel_type: 'channel', user: MEMBER, ts: timestamp(),
                  thread_ts: root, text: 'Also check order 44 for me.',
                };
                await deliver(late);
                await deliver({ ...late, ts: timestamp(), text: 'status?' });
                await deliver({
                  type: 'reaction_added', user: MEMBER, reaction: 'eyes', event_ts: timestamp(),
                  item: { type: 'message', channel: PUBLIC_CHANNEL, ts: root },
                });
              };
            },
          });
          assert.equal(lane.wire(turn.mark).filter(w => w.method === 'chat.postEphemeral').length, 1);
          assert.ok(late, 'the teammate wrote while the owner\'s tool call ran');
          await deliver(late);
          const deadline = Date.now() + 10_000;
          for (;;) {
            const pending = await pendingTurns();
            assert.ok(Date.now() < deadline, 'the teammate\'s own turn ended');
            if (pending.length === 0) break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          const finals = lane.slack.finals().filter((entry) => entry.index >= turn.mark).map((entry) => [entry.threadTs, entry.text]);
          assert.deepEqual(finals, [[turn.root, 'Order 43: out for delivery']]);
          assert.ok(lane.db.get('SELECT id FROM turn_jobs WHERE id = ?', 'msg:' + PUBLIC_CHANNEL + ':' + late.ts));
          assert.deepEqual(standIn.seen.link.slice(-5), ['claim', 'permit', 'result', 'permit', 'erase']);
          assert.equal(turn.launches.length, 1);
          assert.equal(standIn.seen.launches.at(-1), turn.launches[0], 'no engine started for the teammate');
          assert.match(JSON.stringify(turn.launches[0]!.report()), /Also check order 44/);
          assert.deepEqual(turn.engineEvents, []);
        });

        resolutions = 0;
        const ordinary = pi.replies.length;
        await enroll(lane.stores.config, AGENT, 'openai/gpt-6.1-terra', 'codex');
        selectEngine('codex');
        for (const mode of ['answer', 'tool']) {
          await t.test('Codex subscription ' + mode, async () => {
            if (mode === 'tool') orders.answers.push('parcel-in-transit');
            const text = 'Please check order 43.';
            const turn = await say({ user: OWNER, text, mode });
            assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'OK']]);
            assert.equal(turn.launches.length, 1);
            const frames = turn.launches[0]!.frames();
            const thread = frames.find(frame => frame.method === 'thread/start')!.params;
            assert.ok(thread.baseInstructions.length > 0);
            assert.equal(thread.developerInstructions, '');
            assert.equal(frames.find(frame => frame.method === 'turn/start')!.params.effort, 'medium');
            assert.equal(turn.shadows[0]?.match.signals, true);
            assert.ok(frames.find(frame => frame.method === 'turn/start')!.params.input[0]!.text.includes(text));
            assert.deepEqual(turn.reads, mode === 'tool' ? [MCP_TOOLS.read] : []);
            if (mode === 'tool') assert.match(JSON.stringify(frames), /parcel-in-transit/);
            assert.equal(turn.replyRows.length, mode === 'tool' ? 2 : 1);
            for (const row of turn.replyRows) assert.deepEqual([row.provider, row.model], ['codex', 'gpt-6.1-terra']);
            assert.equal(turn.turnRow.credential, null);
            assert.equal(turn.footer, CODEX_FOOTER);
            assert.equal(resolutions, 0);
          });
        }
        await t.test('Codex stops at compaction after a tool and explains the context limit once', async t => {
          orders.answers.push('parcel-in-transit');
          const errors = t.mock.method(console, 'error', () => {});
          const turn = await say({ user: OWNER, text: 'Check order 43.', mode: 'context' });
          const endings = errors.mock.calls.map(call => call.arguments[0]).filter(line => line?.event === 'run.failed');
          assert.deepEqual(endings.map(line => [line.engine, line.stage, line.cause, line.notice]),
            [['chatgpt_subscription', 'model', 'context_too_long', 'posted']]);
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root,
            'This request turned up more than the selected model can read at once. Ask for a smaller part of it, or start a new conversation. If I was changing something, check it before you ask again.']]);
          assert.deepEqual(turn.reads, [MCP_TOOLS.read]);
          assert.equal(turn.launches.length, 1);
          assert.equal(turn.reports.length, 1);
        });
        for (const path of ['parallel calls', 'serial calls', 'Stop', 'revocation']) {
          await t.test('Codex three-call batch with ' + path, async () => {
            const serial = path === 'serial calls';
            const interrupted = path === 'Stop' || path === 'revocation';
            const before = standIn.seen.spends;
            const correction = 'Use the south depot instead.';
            const closed: number[] = [];
            let followUp: Promise<void> | undefined;
            const route = laneEnv!.CHICKPEA_NATIVE_ENGINES!;
            orders.answers.push('first receipt', new Error('second unavailable'), 'last receipt');
            try {
              const turn = await say({
                user: OWNER, text: 'Check orders 41, 42 and 43.', mode: serial ? 'batch-serial' : 'batch-parallel',
                async during(root) {
                  const checkCredit = async () => {
                    const grant = standIn.grant()!;
                    const { placeholder, turn: { apiModel: model }, permittedSeq: seq } = grant;
                    assert.equal(grant.closedSeq, seq);
                    assert.equal(grant.spent, 1);
                    assert.equal(authorizeEgress(structuredClone(grant), { op: 'spend', placeholder, model, seq, deploymentId: grant.source!.installationId, seal: grant.seal, bindingDigest: grant.bindingDigest }).allow, false);
                    closed.push(seq);
                  };
                  orders.during = async () => {
                    orders.during = async () => {
                      await checkCredit();
                      if (path === 'revocation') {
                        standIn.seen.interrupt = async point => {
                          if (point === 'authority') laneEnv!.CHICKPEA_NATIVE_ENGINES = engines;
                        };
                      } else if (path === 'Stop') await deliver({
                        type: 'agent_session_stopped', channel: PUBLIC_CHANNEL, thread_ts: root, user: OWNER,
                        event_ts: timestamp(), streaming_message_ts: [],
                      });
                      else orders.during = checkCredit;
                    };
                    if (serial) {
                      const ts = timestamp();
                      followUp = deliver({ type: 'message', channel: PUBLIC_CHANNEL, channel_type: 'channel',
                        user: OWNER, thread_ts: root, ts, text: correction });
                      const until = Date.now() + 5000;
                      while (!lane.db.get('SELECT id FROM turn_jobs WHERE id = ?', `msg:${PUBLIC_CHANNEL}:${ts}`)) {
                        assert.ok(Date.now() < until, 'creator message was queued');
                        await new Promise(resolve => setTimeout(resolve, 10));
                      }
                    }
                  };
                },
              });
              await followUp;
              assert.deepEqual(turn.reads, Array(interrupted ? 2 : 3).fill(MCP_TOOLS.read));
              assert.deepEqual(closed, interrupted ? [3] : [3, 5]);
              assert.equal(standIn.grant(), undefined);
              assert.equal(turn.launches.length, 1);
              const frames = turn.launches[0]!.frames();
              const results = frames.filter(frame => 'result' in frame);
              assert.equal(standIn.seen.spends - before, interrupted ? 1 : 2);
              assert.deepEqual(turn.reports.map(r => r.seq), interrupted ? [1] : [1, 7]);
              if (path === 'Stop') {
                assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, `Stopped by <@${OWNER}>.`]]);
                assert.equal(turn.footer, CODEX_FOOTER);
              }
              if (interrupted) {
                assert.deepEqual(turn.link.slice(-3), ['stop', 'erase', 'release']);
                assert.deepEqual(results, [{ id: 3, result: {
                  success: true, contentItems: [{ type: 'inputText', text: 'first receipt' }],
                } }]);
                if (path === 'revocation') assert.ok(turn.traces.some(t => t.spans.some(
                  s => s.phase === 'authorize_result' && s.outcome === 'refused',
                )));
                return;
              }
              assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'OK']]);
              assert.deepEqual(results, (serial ? [1, 2, 3] : [3, 2, 1]).map((id, index) => ({
                id, result: { success: index !== 1, contentItems: [
                  { type: 'inputText', text: ['first receipt', 'second unavailable', 'last receipt'][index] },
                ] },
              })));
              const steers = frames.filter(frame => frame.method === 'turn/steer');
              assert.equal(steers.length, serial ? 1 : 0);
              if (serial) assert.ok(steers[0]!.params.input[0]!.text.includes(correction));
              const [first, last] = turn.reports.map(r => ({ ...usageOf(r), provider: 'codex', model: 'gpt-6.1-terra' }));
              const empty = { ...first, id: null, input: 0, output: 0, cached: 0, written: 0 };
              assert.deepEqual(turn.replyRows, [first, empty, empty, last]);
            } finally {
              standIn.seen.interrupt = undefined;
              laneEnv!.CHICKPEA_NATIVE_ENGINES = route;
              orders.answers.length = 0;
              orders.during = undefined;
            }
          });
        }
        await memberControls('codex');
        await creatorFold('codex');
        await t.test('Codex answers a teammate', async () => {
          const turn = await say({ user: MEMBER, text: 'Check order 43.', mode: 'answer' });
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'OK']]);
        });
        await t.test('a Codex catalog challenge stops the launch and paces renewal without signing out', async t => {
          const { seedSubscription } = await import('./fixtures/workspace-subscription.ts');
          const { removePart, setting, credential } = await import('../src/config/workspace-connection-record.ts');
          const { transport: companion } = await import('./fixtures/workspace-source.ts');
          const { base, headers } = await import('./fixtures/codex/request.ts');
          const { engineOutbound } = await import('../src/sandbox/native/engine-outbound.ts');
          const store = { db: state.config.db, settings: state.settings, identity: state.identity, env: laneEnv! };
          store.db.transaction(() => {
            removePart(store, 'openai', 'access');
            removePart(store, 'openai', 'refresh');
            state.settings.deleteSetting(setting('openai'));
          });
          await seedSubscription(store.db, 'openai', 600_000);
          t.after(() => { standIn.seen.refuseCatalog = undefined; });
          const requests: string[] = [];
          const statuses: number[] = [];
          const before = standIn.seen.spends;
          const send = engineOutbound({ now: Date.now, async fetch(input) {
            requests.push(new Request(input).method);
            return new Response(null, { status: 401 });
          } });
          standIn.seen.refuseCatalog = async (engine, placeholder) => {
            for (let i = 0; i < 2; i++) {
              const result = await send(new Request(base + 'codex/models?client_version=' + CODEX_VERSION, {
                headers: { ...headers, authorization: 'Bearer ' + placeholder },
              }), { ...companion, CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
                ENGINE: { idFromString: String, get: () => ({ engineEgress: engine.egress.bind(engine) }) },
              }, { engine: 'codex', containerId: 'a'.repeat(64) });
              statuses.push(result.status);
            }
          };
          for (const attempt of [1, 2]) {
            const turn = await say({ user: attempt === 1 ? MEMBER : OWNER, text: 'Check order 43.' });
            assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, AGENT_FAILURE_TEXT]]);
            assert.equal(turn.launches.length, 1);
            // The failed Agent step still records an error, without vendor usage.
            assert.deepEqual(turn.replyRows.map(row => [row.outcome, row.id, row.input, row.output, row.cached, row.written]),
              [['error', null, 0, 0, 0, 0]]);
            assert.equal(rotations, 1);
            assert.ok(memberChecks.length > 1 && memberChecks[0]!.claimBy);
            assert.ok(memberChecks.slice(1).every(request => !('claimBy' in request)));
            await Promise.all(renewalTasks);
            assert.equal(renewalTasks.length, attempt);
            assert.equal(forcedPosts, 0);
            assert.deepEqual(requests, Array(attempt).fill('GET'));
            assert.deepEqual(statuses, Array(attempt).fill([401, 404]).flat());
            assert.equal(standIn.seen.spends, before);
            assert.equal((await state.config.getModelConnection('openai', laneEnv)).usable, true);
            assert.ok(state.settings.getEncryptedCredentialRevision(credential('openai', 'access')));
            memberChecks.length = 0;
          }
        });
        setVariable(true);
        await t.test('Codex funding and a Claude-only allow-list give the creator one pinned Agent repair reply', async () => {
          const turn = await say({ user: OWNER, text: 'Check order 43.' });
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, PINNED_MODEL_REPAIR_TEXT]]);
          assert.deepEqual([turn.launches, turn.replyRows], [[], []]);
          assert.equal(resolutions, 0);
          assert.equal(pi.replies.length, ordinary);
        });
        await enroll(lane.stores.config, AGENT, AGENT_MODEL);

        await t.test('a creator reaction candidate goes through admission without a paid judgment', async () => {
          setVariable(true);
          pi.requests.length = resolutions = 0;
          const root = timestamp(), reply = timestamp();
          await lane.stores.config.putAgentThreadRoute({
            workspaceId: TEAM, channelId: PUBLIC_CHANNEL, threadTs: root, agentId: AGENT, agentGeneration: 1,
          });
          lane.slack.configure({ slack: { repliesPages: [{ messages: [
            { type: 'message', ts: root, thread_ts: root, user: OWNER, text: 'When is it due?' },
            { type: 'message', ts: reply, thread_ts: root, user: BOT, bot_id: 'BSPROUT', text: 'Due Tuesday.' },
          ] }] } });
          try {
            const candidate = await say({ user: OWNER, text: '', reactionTo: reply });
            assert.ok(lane.sentToSlack(candidate.mark).includes('reactions.get'));
            assert.ok(lane.sentToSlack(candidate.mark).includes('conversations.replies'), 'the classifier hydrated context');
            assert.deepEqual([candidate.finals, candidate.launches, resolutions, pi.requests], [[], [], 0, []]);
          } finally {
            lane.slack.configure({ slack: { repliesPages: [] } });
          }
        });

        await t.test('a conditional reply to a waiting proposal reaches the local approval judge', async t => {
          setVariable(true);
          const { ManagementStoreLogic } = await import('../src/management/store.ts');
          const { TurnJobStoreLogic } = await import('../src/slack/turn-jobs.ts');
          const first = await say({ user: OWNER, text: 'Review this change.', mode: 'plain-text' });
          const latest = t.mock.method(TurnJobStoreLogic.prototype, 'latestAgentTurnMessageTs');
          const operations = [{ kind: 'archive_agent' }];
          let summaries = 0;
          t.mock.method(ManagementStoreLogic.prototype, 'getActiveChangeSetProposal', () => ({
            status: 'pending', proposedMessageTs: first.root, proposalId: 'changeset_fixture',
            get operations() { summaries++; return operations; },
          }) as never);
          pi.requests.length = resolutions = 0;
          const reply = await say({ user: OWNER, thread: first.root, text: 'Yes please, but change the date first.', mode: 'plain-text' });
          assert.ok(latest.mock.calls.some(call => call.result === first.root));
          assert.ok(summaries > 0, 'admission built the approval summary');
          assert.deepEqual([resolutions, pi.requests], [0, []]);
          assert.equal(reply.launches.length, 1);
        });

        await t.test('open and blocked subscriptions judge candidates, approvals and replacements without the decoy', async () => {
          const { admissionJudges } = await import('../src/slack/turn-judges.ts');
          const { resolveModelRoute } = await import('../src/config/model-routing.ts');
          const { classifySkillReplacement } = await import('../src/slack/interaction-intent.ts');
          const config = lane.stores.config;
          pi.requests.length = resolutions = 0;
          for (const enabled of [false, true]) {
            setVariable(enabled);
            const route = await resolveModelRoute(AGENT_MODEL, config, laneEnv);
            assert.equal(Boolean(route), enabled);
            const { classify, approve } = admissionJudges(route?.harness !== 'standard');
            const text = 'Maybe take another look at this?';
            const requestedModel = AGENT_MODEL;
            assert.equal((await classify({
              workspaceId: TEAM, channelId: PUBLIC_CHANNEL, eventId: 'candidate', source: 'reaction_added',
              guaranteed: false, text, requestedModel, profileInstructions: 'Read orders.',
            }, laneEnv)).intent.disposition, 'ignore');
            assert.equal((await approve({ text, change: 'Archive Sprout', requestedModel }, { env: laneEnv })).approval, 'other');
            const replace = route?.harness === 'standard' &&
              (await classifySkillReplacement({ text, skillNames: ['orders'], requestedModel }, { env: laneEnv })).replace;
            assert.equal(replace, false);
            assert.deepEqual([resolutions, pi.requests], [0, []]);
          }
        });
      }

      async function disconnect() {
        const { rotateInstallationModelCredential } = await import('../src/config/model-credential-refs.ts');
        const { attestConnectionAction, workspaceConnection } = await import('../src/config/workspace-connection.ts');
        const { setting } = await import('../src/config/workspace-connection-record.ts');
        const { membership: owner } = lane.owner;
        const actor = { membershipId: owner.id, organizationId: owner.organizationId, userId: owner.userId,
          installationId: null, session: 'a'.repeat(64) };
        const remove = () => withCloudflareUserAgent(async () => {
          const env = laneEnv!;
          const expectedRevision = (await state.config.getModelConnection('anthropic', env)).revision;
          assert.ok(expectedRevision);
          const result = await workspaceConnection({ ...state, db: lane.db, env }, attestConnectionAction(env, {
            vendor: 'anthropic', actor, kind: 'disconnect', expectedRevision,
          }));
          assert.ok('status' in result);
        });
        delete process.env.ANTHROPIC_API_KEY;
        await enrollEngine('ready');
        await remove();
        const errors = t.mock.method(console, 'error');
        const missing = await say({ user: OWNER, text: 'Check the parcel.' });
        errors.mock.restore();
        const failures = errors.mock.calls.map(call => call.arguments[0]).filter(line => line?.event === 'run.failed');
        assert.deepEqual(failures.map(line => [line.stage, line.cause, line.notice, line.errorKind]),
          [['prepare', 'model_connection_missing', 'posted', 'RuntimeModelReadinessError']]);
        assert.deepEqual(missing.finals, [[PUBLIC_CHANNEL, missing.root, PINNED_MODEL_REPAIR_TEXT]]);
        assert.deepEqual([missing.link, missing.launches, resolutions, pi.requests], [[], [], 0, []]);

        const saved = await rotateInstallationModelCredential('anthropic', { kind: 'save', apiKey: 'offline-saved' },
          { env: laneEnv, settings: lane.stores.settings, usage: lane.stores.usage });
        await enroll(lane.stores.config, AGENT, AGENT_MODEL);
        orders.answers.push('arrived');
        standIn.seen.interrupt = async point => {
          if (point !== 'result') return;
          standIn.seen.interrupt = undefined;
          await remove();
        };
        const running = await say({ user: OWNER, text: 'Check order 43.' });
        const gates = running.traces.flatMap(trace => trace.spans)
          .filter(span => span.phase === 'authorize_permit' || span.phase === 'authorize_result');
        assert.deepEqual(gates.slice(-2).map(span => [span.phase, span.outcome]),
          [['authorize_result', 'ok'], ['authorize_permit', 'refused']]);
        assert.equal(running.reports.length, 1);
        assert.deepEqual([running.turnRow.credential, resolutions, pi.requests], [null, 0, []]);
        assert.equal(state.settings.getSetting(setting('anthropic')), undefined);
        assert.deepEqual(lane.db.all("SELECT * FROM app_encrypted_credential_revisions WHERE credential_key LIKE 'workspace_subscription.%'"), []);

        const { installationModelAccessResolver } = await import('../src/config/installation-model-access.ts');
        configureModelAccessResolver({ async resolve(grant, env) {
          resolutions++;
          const current = await installationModelAccessResolver.resolve(grant, env);
          assert.equal(current.apiKey, 'offline-saved');
          return current;
        } });
        const companion = t.mock.method(laneEnv!.ENGINE as { get(name: string): unknown }, 'get');
        pi.script.push(() => [{ type: 'text', text: 'Ready.' }]);
        const next = await say({ user: OWNER, text: 'Are you ready?' });
        assert.equal(companion.mock.callCount(), 0);
        assert.deepEqual(next.finals, [[PUBLIC_CHANNEL, next.root, 'Ready.']]);
        assert.deepEqual(next.turnRow, { ...PI_TURN, credential: saved.credentialRefId, version: saved.version });
        assert.ok(resolutions > 0);
        assert.deepEqual([next.link, next.launches], [[], []]);
      }

      async function tools() {
        await enrollEngine('ready');

        await t.test('Stop while the engine is waiting: the turn ends as a stopped turn, and the engine is stopped, erased and released', async () => {
          orders.answers.push('held at customs');
          const waiting = Promise.withResolvers<void>();
          standIn.seen.onWaiting = () => waiting.resolve();
          const turn = await say({
            user: OWNER, text: 'Where is order 43 now?', mode: 'stop-mid-read',
            async during(root) {
              await waiting.promise;
              const press = {
                type: 'agent_session_stopped', channel: PUBLIC_CHANNEL, thread_ts: root, user: OWNER,
                event_ts: timestamp(), streaming_message_ts: [],
              };
              await deliver(press);
              await deliver(press);
            },
          });
          standIn.seen.onWaiting = undefined;
          assert.deepEqual(turn.traces.map(t => t.process).sort(), ['companion', 'daemon', 'main']);
          assert.ok(turn.traces.some(t => t.spans.some(s => s.phase === 'daemon_stop')));
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, `Stopped by <@${OWNER}>.`]]);
          assert.equal(turn.footer, REPLY_FOOTER);
          assert.deepEqual(turn.link, ['claim', 'permit', 'result', 'permit', 'stop', 'erase', 'release']);
          assert.deepEqual(turn.replyRows, turn.reports.map(usageOf), 'the request cut by the stop is recorded as stopped');
          assert.deepEqual(turn.turnRow, { status: 'interrupted', ...ENGINE_TURN });
          assert.deepEqual(turn.reports.map(({ state }) => state), ['final', 'started']);
          assert.equal(standIn.grant(), undefined);
          const { helper } = turn.launches[0]!.report();
          assert.ok(helper && !alive(helper), 'the CLI\'s whole process group was killed');
          const posted = lane.slack.wireLog.length;
          await new Promise((resolve) => setTimeout(resolve, 300));
          assert.equal(lane.slack.wireLog.length, posted, 'nothing is posted after the stop');
        });

        await t.test('two calls in one response: an error reaches the CLI and the second call needs no model request', async () => {
          orders.answers.push(new Error('Order 43 is unavailable.'), 'ships Friday');
          const turn = await say({ user: OWNER, text: 'Check orders 43 and 44.', mode: 'two-calls' });
          assert.deepEqual(turn.reads, [MCP_TOOLS.read, MCP_TOOLS.read]);
          assert.deepEqual(turn.link, ['claim', 'permit', 'result', 'permit', 'result', 'permit', 'erase']);
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'Order 44: ships Friday']]);
          const [launch] = turn.launches;
          assert.deepEqual(launch!.report().calls.map(({ result }) => result), [
            { isError: true, content: [{ type: 'text', text: 'Order 43 is unavailable.' }] },
            { content: [{ type: 'text', text: 'ships Friday' }] },
          ], 'the first call failed and the second succeeded');
          assert.equal(launch!.spent, 2, 'the grant counts requests across three permits');
          assert.deepEqual(turn.reports.map(({ seq }) => seq), [1, 5]);
          const first = usageOf(turn.reports[0]!);
          assert.deepEqual(turn.replyRows, [
            first, { ...first, id: null, input: 0, output: 0, cached: 0, written: 0 }, usageOf(turn.reports[1]!),
          ], 'the step between requests has zero usage and no response id');
        });

        await t.test('a late request during the second tool cannot consume credit or prevent a legitimate answer', async () => {
          orders.answers.push('shipped', 'ships Friday');
          const turn = await say({ user: OWNER, text: 'Check orders 43 and 44.', mode: 'late-spend' });
          assert.deepEqual(turn.reports.map(({ seq }) => seq), [1, 5]);
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'Order 44: ships Friday']]);
          assert.equal(turn.replyRows.at(-1)!.outcome, 'completed');
          assert.equal(standIn.grant(), undefined);
        });

        for (const engine of ['claude-code', 'codex']) {
          await t.test(engine + ' sees a PDF page and restores just the receipt on a follow-up', async t => {
            if (engine === 'codex') await codexTurn(t);
            const checkPrivate = observePictures(t);
            const { seen } = standIn;
            const { makeTextPdf } = await import('./helpers/pdf.ts');
            const { MemoryImage } = await import('image-in-browser/lib/src/image/image.js');
            const { JpegEncoder } = await import('image-in-browser/lib/src/formats/jpeg-encoder.js');
            const jpeg = new JpegEncoder(80).encode({ image: new MemoryImage({ width: 8, height: 8, numChannels: 3 }) });
            const encoded = Buffer.from(jpeg).toString('base64');
            const marker = randomUUID();
            const pdf = Buffer.concat([makeTextPdf(['', '']), Buffer.from('%' + marker)]);
            const file = { id: 'F123SCAN', name: 'scan.pdf', mimetype: 'application/pdf', size: pdf.length };
            const url = 'https://files.slack.com/files-pri/TTEST-F123SCAN/scan.pdf';
            const fetch = globalThis.fetch;
            t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
              if (String(input) === 'https://slack.com/api/files.info') return Response.json({ ok: true, file: { ...file, url_private: url } });
              if (String(input) === url) return new Response(pdf, { headers: { 'content-type': file.mimetype } });
              return fetch(input, init);
            });
            const pages: number[] = [];
            seen.render = async (bytes, page, count) => {
              assert.deepEqual(Buffer.from(bytes), pdf);
              assert.equal(count, 2);
              pages.push(page);
              return jpeg;
            };
            const previousResults = seen.pictureResults;
            t.after(() => {
              seen.render = undefined;
              seen.pictureResults = previousResults;
            });
            const ask = (page: number, thread?: string) => {
              seen.script = { calls: [{ name: 'read_slack_file', args: { file: 'file:1', page } }], reply: '' };
              return say({ user: OWNER, text: 'Which color on page ' + page + '?', mode: 'picture-script',
                ...(thread ? { thread } : { files: [file] }) });
            };
            const first = await ask(2);
            assert.deepEqual(pages, [2]);
            assert.deepEqual(first.finals, [[PUBLIC_CHANNEL, first.root, 'Purple.']]);
            assert.deepEqual(seen.viewed[0]?.[1], { type: 'image', mimeType: 'image/jpeg', data: encoded });
            assert.match(seen.viewed[0]![0]!.text!, /scan.pdf.*page 2 of 2/i);
            lane.slack.configure({ slack: { repliesPages: [{ messages: [
              { user: OWNER, ts: first.root, text: 'Which color on page 2?', files: [file] },
            ] }] } });
            t.after(() => { lane.slack.configure({ slack: { repliesPages: [{ messages: [] }] } }); });
            const second = await ask(1, first.root);
            assert.deepEqual(pages, [2, 1]);
            const prior = engine === 'codex' ? JSON.stringify(second.launches[0]!.frames()) : second.launches[0]!.report().stdin;
            assert.match(prior, /scan.pdf.*page 2 of 2/i);
            assert.ok(!prior.includes(encoded));
            assert.deepEqual(second.replyRows.map(row => row.provider), [engine, engine]);
            checkPrivate([marker, encoded], [first.finals, second.finals, prior]);
          });
        }

        await t.test('unchecked shell work resumes the call, output and draft before the file check and posts only the new answer', async () => {
          const requests = fileCheckRequests();
          const dispose = instrument({ interceptor: passThrough, observe: requests.observe, dispose() {} });
          const turn = await say({ user: OWNER, text: 'Run printf finished and tell me the output.', mode: 'file-check' }).finally(dispose);
          requests.assertStable();
          assert.deepEqual(turn.launches.map((launch) => launch.grantLaunches), [1, 2]);
          const [first, second] = turn.launches.map((launch) => launch.report());
          const output = first!.calls[0]!.result.content[0]!.text;
          assert.match(output, /finished/);
          const { argv, resume, stdin, listed } = second!;
          assert.ok(resume, 'the file check must resume the shell call, its result and the first answer');
          assert.ok(argv.includes('--resume=' + resume.path));
          assert.deepEqual(resume.lines.map(({ message }) => message), [
            { role: 'user', content: first!.stdin },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_fake_1', name: 'mcp__chickpea__bash',
              input: { command: 'printf finished' } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fake_1', content: [{ type: 'text', text: output }] }] },
            { role: 'assistant', content: [{ type: 'text', text: 'It printed finished.' }] },
          ]);
          assert.match(stdin, /<slack_file_delivery_check /);
          assert.ok(listed.includes('bash'));
          const [repeat, finish] = second!.calls;
          assert.equal(repeat!.result.isError, true);
          assert.match(repeat!.result.content[0]!.text, /File delivery repair can only read and export/);
          assert.ok(!finish!.result.isError);
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'The shell printed finished.']]);
          assert.equal(standIn.grant(), undefined);
        });

        await t.test('replacing memory resumes a withheld inspection and the save receipt under a new grant placeholder', async () => {
          const previous = 'The warehouse opens at six.';
          const body = 'The warehouse opens at nine.';
          await lane.stores.memory.putAgentMemory({ agentId: AGENT, body: previous, expectedRevision: 0 });
          const turn = await say({ user: OWNER, text: `Replace the warehouse hours in memory. Remember: ${body}`, mode: 'memory' });
          assert.equal(turn.shadows.length, 1);
          assert.equal(turn.shadows[0]?.reason, 'remote_mcp');
          assert.equal(turn.shadows[0]?.turnRef, turn.traces.find(trace => trace.turnRef)?.turnRef);
          assert.equal(turn.launches.length, 2, 'the save replaced the launch');
          assert.equal(turn.traces.flatMap(t => t.spans).filter(s => s.phase === 'authorize_refresh').length, 2);
          const [first, second] = turn.launches;
          const original = first!.report().stdin;
          assert.ok(original.includes(previous));
          assert.equal(second!.previousAllowed, false, 'the first placeholder is denied while the second grant is live');
          const { argv, resume } = second!.report();
          assert.ok(resume, 'the replacement CLI got a session file');
          assert.ok(argv.includes('--resume=' + resume.path));
          assert.ok(!JSON.stringify(resume.lines).includes(previous), 'the removed note never reaches the replacement');
          const [prompt, ...history] = resume.lines.map(({ message }) => message);
          assert.deepEqual(prompt, { role: 'user', content: original.replace(previous, body) }, 'the new note replaced the old one');
          const operationId = lane.db.get(
            "SELECT operation_id FROM management_requests WHERE status = 'completed' ORDER BY rowid DESC LIMIT 1",
          )?.operation_id;
          assert.ok(operationId);
          assert.deepEqual(history, [
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_fake_1', name: 'mcp__chickpea__inspect_memory', input: {} }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fake_1', content: [{
              type: 'text', text: "This call completed earlier in this turn and must not be repeated (arguments and output withheld because the Agent's memory was replaced).",
            }] }] },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_save', name: 'mcp__chickpea__update_agent_memory',
              input: { expectedRevision: 1, body } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_save',
              content: [{ type: 'text', text: JSON.stringify({ operationId, revision: 2 }) }] }] },
          ], 'the inspection is withheld and the save keeps its receipt');
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'I saved the new hours.']]);
          assert.deepEqual(await lane.stores.memory.getAgentMemory(AGENT), { agentId: AGENT, body, revision: 2 });
          const next = await say({ user: OWNER, thread: turn.root, text: 'When does the warehouse open?', mode: 'plain-text' });
          const replay = next.launches[0]!.report().stdin;
          assert.ok(replay.includes('inspect_memory') && replay.includes('update_agent_memory'));
          assert.ok(replay.includes(body) && !replay.includes(previous));
        });

        await t.test('activating agent-authoring adds the change tools before the next request in the same launch', async () => {
          const turn = await say({ user: OWNER, text: 'What can you do with agent-authoring?', mode: 'activate' });
          assert.equal(turn.launches.length, 1);
          const [launch] = turn.launches;
          const { listed, refreshed, calls } = launch!.report();
          assert.ok(launch!.resultReads, 'the activation result carried the new tool list');
          assert.deepEqual(refreshed, launch!.resultReads, 'the CLI listed the updated tools before taking the result');
          assert.deepEqual(refreshed!.filter((name) => !listed.includes(name)).sort(), [
            'apply_workspace_changes', 'get_operation', 'propose_workspace_changes', 'undo_workspace_change',
          ]);
          assert.ok(!calls[0]!.result.isError, 'agent-authoring activated');
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'I can propose workspace changes.']]);
        });

        for (const reason of ['empty', 'thinking', 'max_tokens']) {
          await t.test('Claude continues a chat after ' + reason, async () => {
            standIn.seen.script = { calls: [{ name: '$ENDING', args: { reason } }], reply: 'Completed.' };
            try {
              const turn = await say({ user: OWNER, text: 'Check the shipment.', mode: 'script' });
              assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'Completed.']]);
              assert.deepEqual(turn.reports.map(r => r.seq), [1, 3]);
              assert.deepEqual(turn.replyRows, turn.reports.map(usageOf));
              assert.deepEqual(turn.reads, []);
            } finally { standIn.seen.script = undefined; }
          });
        }

        await t.test('a cut after visible text never posts the tail as the answer', async () => {
          const turn = await streamedTurn('host-cut');
          assert.deepEqual(turn.reports.map(r => r.seq), [1]);
          assert.doesNotMatch(JSON.stringify(lane.wire(turn.mark)), /remaining words/);
        });

        await t.test('a declared answer reaches Slack while the CLI is still writing it', async t => {
          laneEnv!.CHICKPEA_SLACK_ANSWER_RELEASE = 'declared';
          t.after(() => { delete laneEnv!.CHICKPEA_SLACK_ANSWER_RELEASE; });
          const turn = await streamedTurn('stream');
          assert.ok(turn.traces.some(t => t.spans.some(s => s.phase === 'authorize_prefix')));
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, PARAGRAPH + '\n\n' + ENDING]]);
          assert.deepEqual(turn.replyRows, turn.reports.map(usageOf));
        });

        for (const mode of ['host', 'host-tool'] as const) {
          await t.test('host permits the first paragraph before CLI completion: ' + mode, async () => {
            laneEnv!.CHICKPEA_SLACK_ANSWER_RELEASE = 'host';
            if (mode === 'host-tool') orders.answers.push('delivered');
            const fetch = globalThis.fetch;
            const append = Promise.withResolvers<void>();
            const tool = Promise.withResolvers<void>();
            let held = false;
            let watchdog: ReturnType<typeof setTimeout> | undefined;
            if (mode === 'host-tool') {
              watchdog = setTimeout(() => {
                append.resolve();
                tool.resolve();
              }, 10_000);
              standIn.seen.continueTool = append.promise;
              let waitingForAck = false;
              toolObserved = () => {
                held = waitingForAck;
                tool.resolve();
              };
              globalThis.fetch = async (input, init) => {
                const response = await fetch(input, init);
                if (response.url.endsWith('/chat.appendStream')) {
                  waitingForAck = true;
                  append.resolve();
                  await tool.promise;
                  waitingForAck = false;
                }
                return response;
              };
            }
            try {
              const turn = await streamedTurn(mode);
              assert.ok(turn.traces.some(t => t.spans.some(s => s.phase === 'authorize_prefix')));
              assert.deepEqual(turn.replyRows, turn.reports.map(usageOf));
              assert.equal(turn.traces.flatMap(t => t.spans).filter(s => s.phase === 'first_answer_delta').length, 1);
              assert.equal(turn.footer, REPLY_FOOTER);
              const wire = lane.wire(turn.mark);
              assert.equal(wire.filter(w => JSON.stringify(w.body.blocks)?.includes(REPLY_FOOTER)).length, 1);
              if (mode === 'host-tool') {
                const start = wire.find(w => w.method === 'chat.startStream')!;
                assert.deepEqual(wire.filter(w => w.method === 'chat.delete' && w.ok).map(w => w.body.ts), [start.responseTs]);
                assert.equal(held, true, 'the tool reached the relay before the append response');
                assert.deepEqual(wire.filter(w => w.ok && w.method.startsWith('chat.')).map(w => w.method),
                  ['chat.startStream', 'chat.appendStream', 'chat.stopStream', 'chat.delete', 'chat.postMessage']);
                assert.equal(JSON.stringify(wire).includes('_Corrected_'), false);
                assert.equal(turn.reads.length, 1);
                assert.deepEqual(turn.finals.at(-1), [PUBLIC_CHANNEL, turn.root, 'The parcel was delivered.']);
              } else assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, PARAGRAPH + '\n\n' + ENDING]]);
              assert.equal(turn.timing[0]?.shownAnswerRetired, mode === 'host-tool');
            } finally {
              clearTimeout(watchdog);
              globalThis.fetch = fetch;
              toolObserved = undefined;
              standIn.seen.continueTool = undefined;
              append.resolve();
              tool.resolve();
              delete laneEnv!.CHICKPEA_SLACK_ANSWER_RELEASE;
            }
          });
        }

        await t.test('Stop seals the streamed paragraph, ends the engine and lets the next turn start in the thread', async () => {
          const turn = await streamedTurn('stop-stream');
          const { pid, helper } = turn.launches[0]!.report();
          assert.ok(helper && !alive(helper) && !alive(pid) && !alive(-pid), 'Stop killed the whole CLI process group');
          assert.equal(standIn.grant(), undefined, 'Stop released the grant');
          assert.deepEqual(turn.link.slice(-3), ['stop', 'erase', 'release']);
          const wire = lane.wire(turn.mark);
          const streamTs = wire.find(({ method }) => method === 'chat.startStream')!.responseTs;
          const sealed = wire.filter(({ method }) => method === 'chat.stopStream');
          assert.deepEqual(sealed.map(({ ok, body }) => [ok, body.ts]), [[true, streamTs]]);
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, `${PARAGRAPH}\n\nStopped by <@${OWNER}>.`]],
            'Stop sealed the same message with the paragraph and the Stop note');
          assert.deepEqual(turn.turnRow, { status: 'interrupted', ...ENGINE_TURN });
          assert.deepEqual(turn.reports.map(({ state }) => state), ['final', 'started']);
          assert.deepEqual(turn.replyRows, turn.reports.map(usageOf), 'one stopped row carries the cut request’s started report');
          const posted = lane.slack.wireLog.length;
          await new Promise((resolve) => setTimeout(resolve, 300));
          assert.equal(lane.slack.wireLog.length, posted, 'nothing is posted for 300 ms after Stop');

          orders.answers.push('at the depot');
          const next = await say({ user: OWNER, thread: turn.root, text: 'Where is order 43?' });
          assert.deepEqual(next.engineEvents, [], 'the next turn starts without a busy refusal');
          assert.equal(next.launches.length, 1);
          assert.deepEqual(next.finals, [[PUBLIC_CHANNEL, turn.root, 'Order 43: at the depot']]);
        });

        await t.test('a 50,000-unit tool result reaches the CLI whole in one launch', async () => {
          const page = Array.from({ length: 5_000 }, (_, i) => 'Item ' + String(i).padStart(4, '0') + '\n').join('');
          assert.equal(page.length, 50_000);
          orders.answers.push(page);
          const turn = await say({ user: OWNER, text: 'What is the last item in order 43?', mode: 'large-result' });
          assert.equal(turn.launches.length, 1);
          const { calls } = turn.launches[0]!.report();
          assert.equal(calls.length, 1);
          assert.ok(!calls[0]!.result.isError, 'the hosted result limit admits 50,000 units');
          assert.equal(calls[0]!.result.content[0]!.text, page, 'the CLI received every line of the page');
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'Item 4999']]);
        });

        for (const engine of ['claude-code', 'codex'] as const) {
          await t.test(engine + ' answers a follow-up from the hidden end of an earlier page without another read', async () => {
            if (engine === 'codex') {
              await enroll(lane.stores.config, AGENT, 'openai/gpt-6.1-terra', 'codex');
              selectEngine('codex');
            }
            try {
              const reference = randomUUID();
              orders.answers.push('Some text about an apple. '.repeat(350) + ' reference=' + reference);
              const first = await say({ user: OWNER, text: 'Read the page and summarize it in two lines.', mode: 'page' });
              assert.deepEqual(first.reads, [MCP_TOOLS.read]);
              assert.deepEqual(first.finals, [[PUBLIC_CHANNEL, first.root, 'The page describes apples.\nThere are several varieties.']]);
              const next = await say({ user: OWNER, thread: first.root, text: 'What is the page reference?', mode: 'reference' });
              assert.equal(next.instance, first.instance);
              assert.deepEqual(next.reads, []);
              assert.equal(next.reports.length, 1);
              assert.deepEqual(next.finals, [[PUBLIC_CHANNEL, first.root, reference]]);
              assert.ok(!JSON.stringify([next.shadows, next.traces, next.engineEvents,
                readStagedSlackTurnInput(next.turnJobId)]).includes(reference));
            } finally {
              setVariable(true);
              await enroll(lane.stores.config, AGENT, AGENT_MODEL);
            }
          });
        }

        for (const engine of ['claude-code', 'codex'] as const) {
          await t.test(engine + ' recalls a hidden result across both funding switches and a speaker change', async () => {
            const { config } = lane.stores;
            const fund = async () => {
              if (engine === 'codex') {
                await enroll(config, AGENT, 'openai/gpt-6.1-terra', 'codex');
                selectEngine('codex');
              } else await enroll(config, AGENT, AGENT_MODEL);
            };
            const reference = randomUUID();
            const secondReference = randomUUID();
            try {
              await fund();
              orders.answers.push('reference=' + reference);
              const first = await say({ user: OWNER, text: 'Summarize this page.', mode: 'page' });
              await clearFunding(config, AGENT);
              await config.updateAgent(AGENT, { model: AGENT_MODEL }, undefined);
              const thread = first.root;
              pi.script.push(() => [{ type: 'text', text: /reference=([a-f0-9-]+)/.exec(JSON.stringify(pi.replies.at(-1)))?.[1] ?? 'UNKNOWN' }]);
              const ordinary = await say({ user: OWNER, thread, text: 'Which reference?' });
              assert.deepEqual(ordinary.finals, [[PUBLIC_CHANNEL, thread, reference]]);
              pi.script.push(
                () => [{ type: 'toolCall', id: 'call_pi_page', name: READ, arguments: { order: '43' } }],
                () => [{ type: 'text', text: 'The next page describes pears.' }],
              );
              orders.answers.push('reference=' + secondReference);
              const member = await say({ user: MEMBER, thread, text: 'Read the next page and summarize it.' });
              assert.deepEqual(member.reads, [MCP_TOOLS.read]);
              assert.equal(member.instance, first.instance);
              await fund();
              const next = await say({ user: OWNER, thread, text: 'What is the next reference?', mode: 'reference' });
              assert.deepEqual(next.finals, [[PUBLIC_CHANNEL, thread, secondReference]]);
              assert.deepEqual(next.reads, []);
              const launch = next.launches[0]!;
              const input = engine === 'codex' ? JSON.stringify(launch.frames()) : launch.report().stdin;
              for (const token of [reference, secondReference, MEMBER, OWNER, 'personal connected accounts']) assert.ok(input.includes(token), token);
            } finally {
              await removeOpenAI();
              setVariable(true);
              resolutions = pi.requests.length = pi.script.length = 0;
              await enroll(config, AGENT, AGENT_MODEL);
            }
          });
        }

        await t.test('a previous daemon or relay gets the full bounded prompt and no private transcript', async () => {
          const seen = standIn.seen;
          const reference = randomUUID();
          orders.answers.push('reference=' + reference);
          const first = await say({ user: OWNER, text: 'Summarize this page.', mode: 'page' });
          const visible = 'Summarize this page.';
          lane.slack.configure({ slack: { repliesPages: [{ messages: [
            { user: OWNER, ts: first.root, thread_ts: first.root, text: visible },
          ] }] } });
          try {
            for (const peer of ['daemon', 'relay', 'current']) {
              seen.oldDaemon = peer === 'daemon';
              seen.oldRelay = peer === 'relay';
              const next = await say({ user: OWNER, thread: first.root, text: 'Check again?', mode: 'reference' });
              assert.deepEqual(next.finals, [[PUBLIC_CHANNEL, first.root, peer === 'current' ? reference : 'UNKNOWN']]);
              assert.equal(next.launches[0]!.report().stdin.split('</prior_work>').at(-1)!.includes(visible), peer !== 'current');
              assert.equal(next.launches[0]!.report().stdin.includes(reference), peer === 'current');
            }
          } finally {
            seen.oldDaemon = seen.oldRelay = false;
            lane.slack.configure({ slack: { repliesPages: [{ messages: [] }] } });
          }
        });

        for (const [engine, pin] of fundedEngines) {
          for (const change of ['memory save', 'Admin forget', 'instructions', 'grant withdrawal']) {
            await t.test(engine + ' keeps its plan through ' + change + ' and refreshes next turn', async () => {
              const { config } = lane.stores;
              const agent = await config.getAgent(AGENT);
              const account = await ordersAccount();
              const memory = await lane.stores.memory.getAgentMemory(AGENT);
              const marker = 'Sort receipts by parcel number.';
              selectEngine(engine);
              await enroll(config, AGENT, pin, engine);
              pi.requests.length = resolutions = 0;
              forbidCredential = true;
              orders.answers.push('arrived');
              orders.during = async () => {
                if (change === 'instructions') await config.updateAgent(AGENT, { instructions: marker }, undefined);
                else if (change === 'grant withdrawal') {
                  await config.putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision);
                } else await remember(change === 'Admin forget' ? '' : marker);
              };
              try {
                const first = await say({ user: OWNER, text: 'Recheck order 43.', mode: engine === 'codex' ? 'tool' : 'answer' });
                assert.equal(orders.during, undefined);
                assert.deepEqual(first.finals, [[PUBLIC_CHANNEL, first.root, engine === 'codex' ? 'OK' : 'Order 43: arrived']]);
                assert.equal(first.replyRows.length, 2);
                const next = await say({ user: OWNER, text: 'Check the latest instructions.', mode: engine === 'codex' ? 'answer' : 'plain-text' });
                assert.deepEqual(next.finals, [[PUBLIC_CHANNEL, next.root, 'OK']]);
                const prompts = [first, next].map(turn => {
                  assert.equal(turn.turnRow.credential, null);
                  assert.equal(turn.launches.length, 1);
                  assert.ok(turn.replyRows.every(r => r.provider === engine && r.outcome === 'completed'));
                  const launch = turn.launches[0]!;
                  if (engine === 'codex') return JSON.stringify(launch.frames());
                  const { stdin, systemPrompt, listed, env } = launch.report();
                  assert.ok(!existsSync(join(env.HOME!)), 'the launch home is erased');
                  return JSON.stringify([stdin, systemPrompt, listed]);
                });
                const needle = change === 'Admin forget' ? memory.body : change === 'grant withdrawal' ? READ : marker;
                assert.deepEqual(prompts.map(text => text.includes(needle)),
                  needle === marker ? [false, true] : [true, false]);
                assert.deepEqual([resolutions, pi.requests], [0, []]);
                assert.equal(standIn.grant(), undefined);
              } finally {
                forbidCredential = false;
                orders.during = undefined;
                orders.answers.length = 0;
                if (change === 'instructions') await config.updateAgent(AGENT, { instructions: agent.instructions }, undefined);
                if (change === 'grant withdrawal') await config.putConnectionAccount(account, (await ordersAccount()).revision);
                if (change === 'memory save' || change === 'Admin forget') await remember(memory.body);
              }
            });
          }
        }
        setVariable(true);
        await enroll(lane.stores.config, AGENT, AGENT_MODEL);
        await withdrawOrders();

        await t.test('Flue executes the early tool once and keeps the reply for an ordinary follow-up', async () => {
          const { config } = lane.stores;
          const seen = standIn.seen;
          seen.early = 'runner';
          seen.requested = seen.starts = seen.spends = seen.released = 0;
          try {
            const first = await say({ user: OWNER, text: 'What are the warehouse hours?', mode: 'activate' });
            assert.equal(first.launches.length, 1);
            assert.equal(first.launches[0]!.report().calls.length, 1);
            assert.equal(first.reports.length, 2);
            assert.deepEqual([seen.spends, seen.released], [2, 1]);
            assert.deepEqual(first.finals, [[PUBLIC_CHANNEL, first.root, 'I can propose workspace changes.']]);
            assert.equal(resolutions, 0);
            seen.early = '';
            await clearFunding(config, AGENT);
            pi.script.push(() => [{ type: 'text', text: 'I remember.' }]);
            const next = await say({ user: OWNER, thread: first.root, text: 'What did you say?' });
            assert.deepEqual(next.finals, [[PUBLIC_CHANNEL, first.root, 'I remember.']]);
            assert.ok(JSON.stringify(pi.replies.at(-1)).includes('I can propose workspace changes.'));
          } finally {
            seen.early = '';
            resolutions = pi.requests.length = pi.script.length = 0;
            await enroll(config, AGENT, AGENT_MODEL);
          }
        });

        await t.test('Codex predictions exclude continuing user history without remote MCP', async () => {
          await enroll(lane.stores.config, AGENT, 'openai/gpt-6.1-terra', 'codex');
          selectEngine('codex');
          try {
            const first = await say({ user: OWNER, text: 'When does the warehouse open?' });
            const second = await say({ user: OWNER, text: 'And tomorrow?', thread: first.root });
            for (const turn of [first, second]) {
              assert.equal(turn.shadows[0]?.reason, turn === first ? 'static' : 'thread_history');
              assert.equal(turn.shadows[0]?.mismatch, turn === first ? 'none' : 'user');
            }
          } finally {
            setVariable(true);
            await enroll(lane.stores.config, AGENT, AGENT_MODEL);
          }
        });

        await t.test('a file check leaves the next turn with its ordinary instructions', async () => {
          const first = await say({ user: OWNER, text: 'Run printf finished.', mode: 'file-check' });
          assert.equal(first.launches.length, 2);
          assert.equal(lane.db.get(`SELECT json_type(flue_settlement_json, '$.fileRepairRequested') AS repair
            FROM turn_jobs WHERE agent_instance_id = ?`, String(first.instance))?.repair, 'true');
          const next = await say({ user: OWNER, text: 'And Friday?', thread: first.root, mode: 'plain-text' });
          assert.equal(next.instance, first.instance);
          assert.doesNotMatch(next.launches[0]!.report().systemPrompt, /export-only file delivery repair/);
          assert.notEqual(next.shadows[0]?.mismatch, 'instructions');
          assert.equal(next.shadows[0]?.reason, 'thread_history');
        });

        await t.test('a prior failed stream leaves a held thread dynamic', async () => {
          const first = await say({ user: OWNER, text: 'When does the warehouse open?', mode: 'stream' });
          assert.deepEqual(first.finals, [[PUBLIC_CHANNEL, first.root, AGENT_FAILURE_TEXT]]);
          const next = await say({ user: OWNER, text: 'And Friday?', thread: first.root, mode: 'plain-text' });
          assert.equal(next.shadows[0]?.reason, 'thread_history');
        });

        await t.test('a held native thread repeats memory in its second prompt despite Flue holding it', async () => {
          const first = await say({ user: OWNER, text: 'When does the warehouse open?', mode: 'plain-text' });
          const second = await say({ user: OWNER, text: 'Does that include Friday?', thread: first.root, mode: 'plain-text' });
          assert.equal(first.instance, second.instance);
          for (const turn of [first, second]) {
            assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'OK']]);
            const report = turn.launches[0]!.report();
            assert.ok(report.stdin.includes('The warehouse opens at nine.'));
            assert.ok(!report.systemPrompt.includes('The warehouse opens at nine.'));
            assert.equal(turn.shadows.length, 1);
            assert.equal(turn.shadows[0]?.mismatch, turn === first ? 'none' : 'user');
          }
          assert.equal(first.shadows[0]?.reason, 'static');
          assert.equal(second.shadows[0]?.reason, 'thread_history');
        });

        await t.test('a late false receipt cannot hide real Flue activation from the next render', async () => {
          const seed = await say({ user: OWNER, text: 'Open today?', mode: 'plain-text' });
          const older = await say({ user: OWNER, text: 'And tomorrow?', thread: seed.root, mode: 'plain-text' });
          const jobs = state.turnJobs;
          const receipt = jobs.getFlueReceipt(older.turnJobId)!;
          const settled = jobs.getFlueSettlement(older.turnJobId)!;
          assert.equal(settled.outcome, 'completed');
          assert.equal(settled.workspaceChangeToolsKept, false);
          // Lose the local checkpoints while keeping the real Flue conversation.
          lane.db.run('UPDATE turn_jobs SET dispatch_receipt_json = NULL, flue_settlement_json = NULL WHERE id = ?', older.turnJobId);
          const newer = await say({ user: OWNER, text: 'Inspect your settings.', thread: seed.root, mode: 'activate' });
          jobs.recordFlueReceipt(older.turnJobId, receipt);
          jobs.recordFlueSettlement(older.turnJobId, settled);
          assert.equal(lane.db.get('SELECT mirror_job_id FROM slack_agent_bindings WHERE instance_id = ?',
            String(seed.instance))?.mirror_job_id, newer.turnJobId);
          const next = await say({ user: OWNER, text: 'And Friday?', thread: seed.root, mode: 'plain-text' });
          assert.ok(next.launches[0]!.report().listed.includes('propose_workspace_changes'));
          assert.equal(next.shadows[0]?.reason, 'thread_history');
          assert.equal(next.shadows[0]?.mismatch, 'user');
        });

        await t.test('the runner shadow matches the native start with memory and detects held change tools', async () => {
          const fresh = await say({ user: OWNER, text: 'What are the warehouse hours?', mode: 'activate' });
          assert.equal(fresh.shadows.length, 1);
          const [shadow] = fresh.shadows;
          assert.equal(shadow!.reason, 'static');
          assert.deepEqual(shadow!.match, { instructions: true, tools: true, user: true, signals: true });
          assert.equal(shadow!.mismatch, 'none');
          assert.ok(fresh.launches[0]!.report().stdin.includes('The warehouse opens at nine.'));
          const held = await say({ user: OWNER, text: 'And tomorrow?', thread: fresh.root, mode: 'plain-text' });
          assert.deepEqual(held.finals, [[PUBLIC_CHANNEL, held.root, 'OK']]);
          for (const name of ['propose_workspace_changes', 'apply_workspace_changes', 'undo_workspace_change', 'get_operation']) {
            assert.ok(held.launches[0]!.report().listed.includes(name));
          }
          assert.equal(held.shadows.length, 1);
          assert.equal(held.shadows[0]?.reason, 'thread_history');
          assert.equal(held.shadows[0]?.mismatch, 'user');
          // Simulate binding expiry while the deterministic Flue instance survives.
          assert.ok(typeof fresh.instance === 'string');
          lane.db.run('UPDATE slack_agent_bindings SET updated_at = 0 WHERE instance_id = ?', fresh.instance);
          const recovered = await say({ user: OWNER, text: 'And Saturday?', thread: fresh.root, mode: 'plain-text' });
          assert.equal(recovered.instance, fresh.instance);
          assert.equal(recovered.shadows[0]?.reason, 'thread_history');
          assert.equal(recovered.shadows[0]?.mismatch, 'tool_roster');
          assert.ok(recovered.launches[0]!.report().listed.includes('propose_workspace_changes'));
          assert.ok(lane.db.get('SELECT uid FROM slack_agent_bindings WHERE instance_id = ?', fresh.instance)?.uid);
        });
      }

      async function media() {
        await enrollEngine('revoked');

        await t.test('a Slack picture reaches the CLI on upload and only its receipt is replayed on a follow-up', async t => {
          const { raw, marker } = pictureFixture();
          const jpegMarker = 'private-jpeg-' + randomUUID();
          const checkPrivate = observePictures(t);
          let source = raw;
          let thumb: Buffer | undefined;
          let broken = false;
          const thumbnailUrl = 'https://files.slack.com/files-tmb/TTEST-F123PHOTO-abc/sample_800.png';
          const file = { id: 'F123PHOTO', name: 'sample.png', mimetype: 'image/png', size: raw.length };
          const url = 'https://files.slack.com/files-pri/TTEST-F123PHOTO/sample.png';
          const fetch = globalThis.fetch;
          const { seen } = standIn;
          let downloads = 0;
          let lookups = 0;
          globalThis.fetch = async (input, init) => {
            if (String(input) === 'https://slack.com/api/files.info') {
              lookups++;
              assert.equal(String(init?.body), 'file=' + file.id);
              return Response.json({ ok: true, file: { ...file, url_private: url, ...(thumb ? { thumb_800: thumbnailUrl } : {}) } });
            }
            if (String(input) === thumbnailUrl && thumb) return new Response(Uint8Array.from(thumb));
            if (String(input) === url) {
              if (broken) throw new Error(marker + jpegMarker + source.toString('base64'));
              downloads++;
              return new Response(source, { headers: { 'content-type': file.mimetype } });
            }
            return fetch(input, init);
          };
          try {
            seen.worker = true;
            seen.early = 'dynamic';
            const ignored = await say({ user: OWNER, text: 'Just say OK.', files: [file], mode: 'plain-text' });
            assert.deepEqual(ignored.finals, [[PUBLIC_CHANNEL, ignored.root, 'OK']]);
            assert.equal(lookups, 1, 'without a thread image record, classify the unknown upload from metadata');
            assert.equal(downloads, 0, 'the intake never downloads the picture');
            assert.match(ignored.launches[0]!.report().stdin, /New uploads.*view: true/);
            const first = await say({ user: OWNER, text: 'What color is this?', files: [file], mode: 'picture' });
            assert.deepEqual(first.finals, [[PUBLIC_CHANNEL, first.root, 'Purple.']]);
            assert.equal(first.shadows[0]?.reason, 'attachment');
            assert.match(first.launches[0]!.report().stdin, /file:1.*Upload 1/);
            assert.equal(downloads, 1);
            lane.slack.configure({ slack: { repliesPages: [{ messages: [
              { user: OWNER, ts: first.root, text: 'What color is this?', files: [file] },
            ] }] } });
            seen.early = 'held';
            seen.spends = seen.starts = seen.requested = 0;
            const later = await say({ user: OWNER, text: 'Look at the picture again.', thread: first.root, mode: 'picture' });
            assert.deepEqual(later.finals, [[PUBLIC_CHANNEL, first.root, 'Purple.']]);
            assert.equal(later.shadows[0]?.mismatch, 'user');
            assert.ok(later.shadows[0]?.match.tools);
            assert.equal(later.link.filter(op => op === 'claim').length, 1);
            const prior = later.launches[0]!.report().stdin.split('</prior_work>')[0]!;
            assert.match(prior, /PNG.*attached/i);
            assert.ok(!prior.includes(raw.toString('base64')));
            assert.match(later.launches[0]!.report().stdin, /handle=file:1.*sample.png/);
            assert.equal(downloads, 2);
            assert.equal(seen.viewed.length, 2);
            for (const content of seen.viewed) {
              assert.equal(content.length, 2);
              assert.equal(content[0]?.type, 'text');
              assert.match(content[0]!.text!, /PNG.*attached/i);
              assert.ok(content[0]!.text!.length < 300);
              assert.equal(content[1]?.type, 'image');
              assert.equal(content[1]?.mimeType, 'image/png');
              assert.ok(content[1]?.data === raw.toString('base64'));
            }
            seen.early = '';
            seen.worker = false;
            const ask = (mode: string) => say({ user: OWNER, text: 'Look at the picture.', files: [file], mode });
            seen.noMedia = true;
            const old = await ask('picture');
            assert.equal(downloads, 2, 'an older companion needs no download');
            assert.equal(seen.pictureResults, 2);
            assert.equal(old.reports.length, 2);
            assert.match(seen.viewed.at(-1)![0]!.text!, /can’t view pictures right now/);
            assert.equal(seen.viewed.at(-1)!.length, 1);
            seen.noMedia = false;
            const repair = await ask('picture-repair');
            const resume = repair.launches[1]?.report().resume;
            assert.ok(resume);
            assert.match(JSON.stringify(resume.lines), /PNG.*attached/);
            source = await phonePicture(8 * 1024 * 1024, jpegMarker);
            Object.assign(file, { name: 'sample.jpg', mimetype: 'image/jpeg', size: source.length });
            const photo = await ask('picture');
            assert.deepEqual(photo.finals, [[PUBLIC_CHANNEL, photo.root, 'Purple.']]);
            const original = seen.viewed.at(-1)!;
            assert.equal(original[1]?.mimeType, 'image/jpeg');
            assert.ok(original[1]?.data === source.toString('base64'));
            seen.oldDaemon = true;
            const beforeLegacy = downloads;
            await ask('picture');
            assert.equal(downloads, beforeLegacy);
            assert.match(seen.viewed.at(-1)![0]!.text!, /too large/);
            seen.oldDaemon = false;
            broken = true;
            const fault = await ask('picture');
            broken = false;
            assert.match(seen.viewed.at(-1)![0]!.text!, /can’t view pictures right now/);
            const failure = JSON.stringify(seen.viewed.at(-1));
            file.size = 8 * 1024 * 1024 + 1;
            thumb = pictureFixture().raw;
            const before = downloads;
            const reduced = await ask('picture');
            assert.deepEqual(reduced.finals, [[PUBLIC_CHANNEL, reduced.root, 'Purple.']]);
            assert.ok(seen.viewed.at(-1)![1]!.data === thumb.toString('base64'));
            thumb = undefined;
            await ask('picture');
            assert.equal(downloads, before);
            assert.match(seen.viewed.at(-1)![0]!.text!, /too large.*smaller.*screenshot/);
            source = await phonePicture(2_000_000, jpegMarker);
            file.size = source.length;
            const budget = await ask('picture-budget');
            assert.deepEqual(budget.finals, [[PUBLIC_CHANNEL, budget.root, 'No picture.']]);
            const last = seen.viewed.slice(-9);
            assert.deepEqual(last.map(parts => parts.length), [2, 2, 2, 2, 2, 2, 2, 2, 1]);
            assert.match(last[8]![0]!.text!, /as many pictures as fit.*new message/);
            checkPrivate([marker, jpegMarker], [resume, fault.engineEvents, fault.finals, failure]);
            for (const format of ['PNG', 'JPEG']) assert.ok(persisted.some(line => line.includes(format) && line.includes('attached')));
          } finally {
            seen.early = '';
            seen.worker = false;
            lane.slack.configure({ slack: { repliesPages: [{ messages: [] }] } });
            globalThis.fetch = fetch;
          }
        });

        for (const engine of ['claude-code', 'codex']) {
          await t.test(engine + ' answers a file fact from its first request without inspection or stored excerpts', async t => {
            if (engine === 'codex') await codexTurn(t);
            const checkPrivate = observePictures(t);
            const marker = 'private-excerpt-' + randomUUID();
            const day = 'Day' + randomUUID().slice(0, 8);
            const data = 'The shipping deadline is ' + day + '. ' + marker;
            const file = { id: 'F123DATES', name: 'dates.txt', mimetype: 'text/plain', size: data.length };
            const url = 'https://files.slack.com/files-pri/TTEST-F123DATES/dates.txt';
            let downloads = 0;
            const fetch = globalThis.fetch;
            t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
              if (String(input) === 'https://slack.com/api/files.info') return Response.json({ ok: true, file: { ...file, url_private: url } });
              if (String(input) === url) {
                downloads++;
                return new Response(data, { headers: { 'content-type': file.mimetype } });
              }
              return fetch(input, init);
            });
            const turn = await say({ user: OWNER, text: 'Which day is the shipping deadline?', files: [file], mode: 'deadline' });
            assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, day]]);
            assert.equal(downloads, 1);
            assert.equal(turn.launches.length, 1);
            const launch = turn.launches[0]!;
            const first = engine === 'codex' ? launch.frames().find(f => f.method === 'turn/start')!.params.input[0]!.text
              : launch.report().stdin;
            assert.ok(first.includes(marker) && first.includes('dates.txt'));
            assert.equal(turn.link.includes('result'), false);
            assert.equal(turn.turnRow.credential, null);
            assert.deepEqual(turn.replyRows.map(row => row.provider), [engine]);
            checkPrivate([marker], [turn.finals, turn.traces, turn.shadows]);
          });
        }

        await t.test('Codex receives the original Slack upload and does not download it for an old daemon', async t => {
          await codexTurn(t);
          const checkPrivate = observePictures(t);
          const { seen } = standIn;
          const { raw, marker } = pictureFixture();
          const file = { id: 'F123PHOTO', name: 'sample.png', mimetype: 'image/png', size: raw.length };
          const url = 'https://files.slack.com/files-pri/TTEST-F123PHOTO/sample.png';
          let downloads = 0;
          const fetch = globalThis.fetch;
          t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            if (String(input) === 'https://slack.com/api/files.info') return Response.json({ ok: true, file: { ...file, url_private: url } });
            if (String(input) === url) {
              downloads++;
              return new Response(Uint8Array.from(raw));
            }
            return fetch(input, init);
          });
          seen.script = { calls: [{ name: 'read_slack_file', args: { file: 'file:1', view: true } }], reply: '' };
          const ask = () => say({ user: OWNER, text: 'Look at this.', files: [file], mode: 'picture-script' });
          const first = await ask();
          assert.deepEqual(first.finals, [[PUBLIC_CHANNEL, first.root, 'Purple.']]);
          assert.match(JSON.stringify(first.launches[0]!.frames()), /New uploads.*view: true/);
          assert.deepEqual(seen.viewed[0]?.[1], { type: 'image', mimeType: 'image/png', data: raw.toString('base64') });
          assert.equal(first.turnRow.credential, null);
          assert.deepEqual(first.replyRows.map(row => row.provider), ['codex', 'codex']);
          seen.oldDaemon = 'claude-only';
          await ask();
          assert.equal(downloads, 1);
          assert.equal(seen.viewed[1]?.length, 1);
          assert.match(seen.viewed[1]![0]!.text!, /I can’t view pictures right now. Please try again later./);
          checkPrivate([marker], [first.launches[0]!.frames(), first.finals]);
        });

        for (const engine of ['Claude', 'Codex']) await t.test('browser_look sends only the captured JPEG to the pending ' + engine + ' call', async t => {
          if (engine === 'Codex') await codexTurn(t);
          const checkPrivate = observePictures(t);
          const marker = 'private-viewport-' + randomUUID();
          let viewport = await phonePicture(2048, marker);
          const socket = openPicturePage(t, () => viewport);
          const { seen } = standIn;
          laneEnv!.BROWSERBASE_API_KEY = 'bb_offline';
          t.after(() => { delete laneEnv!.BROWSERBASE_API_KEY; });
          seen.script = { calls: [look], reply: '' };
          const ask = () => say({ user: OWNER, text: look.args.question, mode: 'picture-script' });
          const turn = await ask();
          assert.deepEqual(socket.sent.map(({ method, params }) => [method, params]),
            [['Page.captureScreenshot', { format: 'jpeg', quality: 70 }]]);
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'Purple.']]);
          const result = seen.viewed[0]!;
          assert.equal(result.length, 2);
          assert.match(result[0]!.text!, /Picture 1 .JPEG. is attached/);
          assert.deepEqual(result[1], { type: 'image', mimeType: 'image/jpeg', data: viewport.toString('base64') });
          const limitation = async (sentence: string) => {
            const failed = await ask();
            assert.deepEqual(failed.finals, [[PUBLIC_CHANNEL, failed.root, 'No picture.']]);
            const parts = seen.viewed.at(-1)!;
            assert.equal(parts.length, 1);
            assert.ok(parts[0]!.text!.includes(sentence));
          };
          seen.noMedia = true;
          await limitation('I can’t view pictures right now. Please try again later.');
          seen.noMedia = false;
          viewport = Buffer.from(marker);
          await limitation('I can’t view this picture format. Please send a PNG, JPEG, WebP or GIF.');
          const codex = engine === 'Codex';
          seen.oldDaemon = !codex;
          viewport = await phonePicture((codex ? 8 : 1) * 1024 * 1024 + 1, marker);
          await limitation('This picture is too large to view. Please send a smaller copy or a screenshot of the part that matters.');
          seen.oldDaemon = false;
          if (codex) viewport = await phonePicture(8 * 1024 * 1024, marker);
          seen.script.calls = Array(codex ? 2 : 9).fill(look);
          await limitation('I’ve viewed as many pictures as fit in one reply. Please ask about the rest in a new message.');
          if (codex) {
            assert.ok(seen.viewed.at(-2)?.[1]?.data === viewport.toString('base64'));
          } else assert.deepEqual(seen.viewed.slice(-9).map(parts => parts.length), [2, 2, 2, 2, 2, 2, 2, 2, 1]);
          checkPrivate([marker], [seen.viewed.map(parts => parts[0]), turn.traces, turn.finals, turn.engineEvents]);
        });

        for (const engine of ['Claude', 'Codex']) await t.test('generate_image shows ' + engine + ' the staged output of generation and editing without a vision call', async t => {
          if (engine === 'Codex') await codexTurn(t);
          const checkPrivate = observePictures(t);
          const { seen } = standIn;
          imageGrants = 0;
          t.after(() => { imageGrants = undefined; });
          const outputs = Array.from({ length: 4 }, pictureFixture);
          const requests: string[] = [];
          const uploads: Buffer[] = [];
          const retained = new Map<string, Buffer>();
          const fetch = globalThis.fetch;
          let editInput: Buffer | undefined;
          t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const url = String(input);
            if (url.startsWith('https://image.invalid/images/')) {
              const count = typeof init?.body === 'string' ? JSON.parse(init.body).n : 1;
              const data = outputs.slice(uploads.length, uploads.length + count).map(({ raw }) => ({ b64_json: raw.toString('base64') }));
              requests.push(url.slice(url.lastIndexOf('/') + 1));
              if (init?.body instanceof FormData) {
                const file = init.body.get('image[]') as Blob;
                editInput = Buffer.from(await file.arrayBuffer());
              }
              return Response.json({ data, output_format: 'png' });
            }
            if (url.endsWith('/files.getUploadURLExternal')) {
              return Response.json({ ok: true, file_id: 'FTESTIMG' + uploads.length, upload_url: 'https://upload.invalid/file' });
            }
            if (url === 'https://upload.invalid/file') {
              uploads.push(Buffer.from(await new Response(init?.body).arrayBuffer()));
              return new Response('OK');
            }
            if (url.endsWith('/files.completeUploadExternal')) {
              const id = 'FTESTIMG' + (uploads.length - 1);
              return Response.json({ ok: true, files: [{ id, permalink: 'https://example.slack.com/files/UTEST/' + id }] });
            }
            return fetch(input, init);
          });
          const generate = async (prompt: string, count: number, thread?: string, input?: string) => {
            seen.script = { calls: [{ name: 'generate_image', args: { prompt, count, ...(input ? { inputs: [input] } : {}) } }], reply: '' };
            const turn = await say({ user: OWNER, text: prompt, ...(thread ? { thread } : {}), mode: 'picture-script' });
            const parts = seen.viewed.at(-1)!;
            const receipt = parts[0]!.text!;
            assert.match(receipt, /"attached":true/);
            const saved = receipt.match(/saved:[a-f0-9-]{36}/g) ?? [];
            assert.equal(saved.length, count);
            const bytes = outputs[retained.size]!.raw;
            for (const id of saved) {
              const index = retained.size;
              assert.ok(uploads[index]?.equals(outputs[index]!.raw));
              retained.set(id, outputs[index]!.raw);
            }
            assert.equal(uploads.length, retained.size);
            assert.equal(turn.turnRow.credential, null);
            assert.equal(turn.reports.length, 2);
            assert.ok(JSON.stringify(lane.wire(turn.mark)).includes('https://example.slack.com/files/UTEST/FTESTIMG'));
            if (seen.noMedia) {
              assert.equal(parts.length, 1);
              assert.match(receipt, /I can’t view pictures right now. Please try again later./);
            } else {
              assert.equal(parts[1]?.type, 'image');
              assert.equal(parts[1]?.mimeType, 'image/png');
              assert.ok(parts[1]?.data === bytes.toString('base64'));
              assert.match(receipt, /Picture 1 .PNG. is attached/);
              assert.doesNotMatch(receipt, /unavailable|verdict/i);
              assert.match(JSON.stringify(turn.finals), /Purple/);
            }
            return { saved, root: turn.root };
          };
          if (engine === 'Codex') {
            seen.script = { calls: [{ name: 'generate_image', args: { prompt: 'Draw an apple.' } }], reply: '' };
            await say({ user: OWNER, text: 'Draw an apple.', mode: 'picture-script' });
            assert.deepEqual([imageGrants, requests, uploads], [0, [], []]);
            assert.doesNotMatch(seen.viewed.at(-1)![0]!.text!, /"attached":true/);
            return;
          }
          const first = await generate('Draw two variations and check their colors.', 2);
          seen.script = { calls: [{ name: 'read_slack_file', args: { file: first.saved[1]!, view: true } }], reply: '' };
          await say({ user: OWNER, text: 'Look at the second one.', thread: first.root, mode: 'picture-script' });
          assert.ok(seen.viewed.at(-1)?.[1]?.data === outputs[1]!.raw.toString('base64'));
          await say({ user: OWNER, text: 'Look at the same handle in another thread.', mode: 'picture-script' });
          assert.equal(seen.viewed.at(-1)?.length, 1);
          assert.match(seen.viewed.at(-1)![0]!.text!, /can’t view pictures right now/);
          await generate('Edit the first one and check the result.', 1, first.root, first.saved[0]);
          assert.ok(editInput?.equals(outputs[0]!.raw));
          seen.noMedia = true;
          await generate('Draw a triangle.', 1);
          assert.deepEqual(requests, ['generations', 'edits', 'generations']);
          assert.equal(imageGrants, 3);
          assert.equal(uploads.length, 4);
          checkPrivate(outputs.map(x => x.marker), [seen.viewed.map(parts => parts[0]), traces, engineEvents], retained);
        });
      }

      async function runner() {
        await enrollEngine('revoked');

        for (const [engine, path] of [
          ['claude-code', 'cold'], ['claude-code', 'spare'], ['codex', 'cold'], ['codex', 'spare'],
          ['claude-code', 'workspace'], ['codex', 'workspace'],
          ['codex', 'pair'], ['claude-code', 'stop'], ['codex', 'no_tool'],
          ['claude-code', 'repair'], ['claude-code', 'unconfirmed'], ['codex', 'no_offer'],
          ['codex', 'old_agent'], ['claude-code', 'old_runner'], ['codex', 'invalid'],
        ] as const) {
          await t.test(engine + ' checks steering on a busy runner · ' + path, async t => {
            const early = path === 'spare';
            const coding = path === 'workspace' ? codingSandbox(() => {}) : undefined;
            const decision = decisions.length;
            const accepted = ['cold', 'spare', 'workspace', 'pair', 'old_runner'].includes(path);
            const stopped = path === 'stop';
            const unknown = ['old_agent', 'old_runner', 'invalid'].includes(path);
            const offered = stopped || accepted || path === 'repair' || path === 'unconfirmed';
            const firstRecord = steering.length;
            const firstHandoff = handoffs.length;
            if (engine === 'codex') await codexTurn(t);
            const { seen } = standIn;
            const runner = openStateDb(':memory:');
            const jobs = new ThreadRunnerJobStore(runner);
            const turns = state.turnJobs;
            const local = lane.stores.slackState as Required<Pick<typeof lane.stores.slackState, 'listPendingTurns' | 'foldTurn'>>;
            // The runner owns this queue. Slack still enters through the signed events route.
            t.mock.method(local, 'listPendingTurns', async () => []);
            const claims: string[] = [];
            const rpc = new CfSlackStateStore({
              async slackTurnFold(request) {
                assert.equal(turns.runnerView(request.headId).job?.executor, 'runner');
                const claim = turns.fold(structuredClone(request));
                claims.push(request.phase + ':' + claim.messages.length);
                return { ok: true, value: structuredClone(claim) };
              },
            } as TagStateRpc);
            t.mock.method(local, 'foldTurn', rpc.foldTurn.bind(rpc));
            const mark = lane.slack.wireLog.length;
            const root = timestamp();
            const late = timestamp();
            const extra = path === 'pair' ? timestamp() : undefined;
            const waiting = extra ? [late, extra] : [late];
            const id = (ts: string) => `msg:${PUBLIC_CHANNEL}:${ts}`;
            if (coding) workspace = coding.session(AGENT, id(root));
            const correction = 'Use the violet label.';
            const executed: string[] = [];
            const tools: string[] = [];
            async function admit(ts: string, text: string) {
              await deliver({ type: 'message', channel: PUBLIC_CHANNEL, channel_type: 'channel', user: OWNER, ts,
                ...(ts === root ? {} : { thread_ts: root }), text });
              const job = turns.runnerView(id(ts)).job!;
              const threadKey = slackAgentThreadKey(job.turn, job.assignment);
              assert.ok(turns.assignRunner(job.id));
              if (early || coding || ts !== root) await prepareAtHandoff(laneEnv!, job, true, false,
                deriveSlackTurnInstanceId(job.turn, job.assignment, undefined), turns);
              assert.ok(jobs.admit({ id: job.id, threadKey, payload: {} }, Date.now()).admitted);
              turns.confirmRunner(job.id);
            }
            const stop = instrument({
              async interceptor(op, _ctx, next) {
                if (op.type !== 'tool') return next();
                tools.push(op.toolName);
                if (op.toolName === (coding ? 'workspace_exec' : 'bash')) {
                  assert.equal(jobs.get(id(root))?.state, 'running');
                  await admit(late, correction);
                  // Cross the pull interval since workspace_open without delaying the CLI.
                  if (coding) {
                    const now = performance.now.bind(performance);
                    t.mock.method(performance, 'now', () => now() + TOOL_BOUNDARY_PULL_INTERVAL_MS);
                  }
                  if (extra) await admit(extra, 'Send it before noon.');
                  if (stopped) {
                    await deliver({ type: 'message', channel: PUBLIC_CHANNEL, channel_type: 'channel',
                      user: MEMBER, ts: timestamp(), thread_ts: root, text: 'stop' });
                    expireAbortWindow(t);
                  }
                  assert.equal(jobs.get(id(late))?.state, 'admitted');
                }
                return next();
              }, observe() {}, dispose() {},
            });
            const before = seen.launches.length;
            const piBefore = pi.requests.length;
            seen.mode = 'script';
            const complete = { name: 'complete_file_delivery', args: { files: [] } };
            seen.oldDaemon = !offered && path !== 'no_tool';
            if (path === 'no_tool') {
              seen.mode = 'plain-text';
              seen.interrupt = async point => {
                if (point !== 'authority' || !seen.spends) return;
                seen.interrupt = undefined;
                await admit(late, correction);
              };
            }
            if (path === 'repair') seen.repair = [complete];
            seen.script = { calls: coding ? [
              { name: 'workspace_open', args: {} },
              { name: 'workspace_exec', args: { command: clone } },
              { name: 'workspace_read', args: { path: checkout + '/main.txt' } },
            ] : [
              { name: 'bash', args: { command: 'printf checked' } },
              ...(seen.repair ? [] : [complete]),
            ], reply: 'OK', ...(path === 'unconfirmed' ? { receipt: 'unnamed' } : {}) };
            seen.worker = true;
            seen.early = early ? 'runner' : 'miss';
            seen.requested = seen.stage = seen.starts = seen.spends = 0;
            seen.consumers.clear();
            let sent: unknown;
            try {
              await admit(root, coding ? '<!subteam^SSPROUT> Read the file from the checkout.' :
                '<!subteam^SSPROUT> Run printf checked in your shell.');
              const view = async (key: string) => structuredClone(turns.runnerView(key));
              const result = await runThreadRunnerAlarm({
                jobs, carried: new Map(), failures: { count: 0 },
                turns: { view, begin: async key => ({ view: await view(key), settings: {}, nativeTurns: true }),
                  markDelivered: async key => turns.markDelivered(key), markError: async key => turns.markError(key) },
                armBackstop: async () => {}, clearActiveWork: async () => {},
                execute(job, control, onRetry, runnerKey) {
                  const timeline = new TurnTimeline();
                  if (executed.length) {
                    seen.mode = 'plain-text';
                    seen.repair = undefined;
                  } else if (unknown) {
                    const read = timeline.fromAgent.bind(timeline);
                    timeline.fromAgent = value => {
                      const { steering, ...clocks } = value as Record<string, unknown>;
                      sent = steering;
                      // The older reader picks only its known clocks. An older Agent sends only those.
                      read(path === 'invalid' ? { ...clocks, steering: { reason: correction, offered: correction } } : clocks);
                    };
                  }
                  executed.push(job.id);
                  const rows = runnerTurnJobsPort(turns, jobs);
                  if (coding) rows.freezeRuntimePlan = async (key, candidate) => (await freezeRuntimePlanForTurn({
                    turn: job.turn, assignment: job.assignment, platformEnv: laneEnv,
                    settingsStore: lane.stores.settings, configStore: lane.stores.config,
                    memoryEpoch: Promise.resolve(candidate.memoryEpoch),
                    resolveRunPlan: request => resolveAgentRunPlan({ ...request,
                      decideCodingWorkspace: async () => ({ capability: 'available', unavailableFallback: false }) }),
                    persist: plan => turns.freezeRuntimePlan(key, plan),
                  })).decision;
                  return executeTurnJob(job, {
                    env: laneEnv!, appStores: lane.stores, config: lane.stores.config,
                    slack: state.slack, turnJobs: rows,
                    presentationState: localSlackPresentationStatePort({ presentations: state.presentations,
                      matchFlueObservation: turns.matchFlueObservation.bind(turns) }),
                    resolveInstallation: workspace => resolveSlackInstallationExecutionContext(workspace),
                    runTurn: relay.executeTurn, sandboxes: () => [], telemetry: { capture() {} },
                  }, { latency: { lane: 'cloudflare', executor: 'runner', timeline }, observationRoute: { executor: 'runner', runnerKey },
                    control, onRetry });
                },
              });
              assert.equal(result.record.outcome, 'drained');
              if (coding) {
                assert.deepEqual(tools, ['workspace_open', 'workspace_exec', 'workspace_read']);
                assert.deepEqual(coding.commands, [clone]);
                assert.equal(decisions[decision], 'unsupported_delivery');
                assert.deepEqual(claims.slice(0, 3), ['turn:0', 'turn:1', 'turn:0']);
                assert.deepEqual(executed, [id(root)]);
                assert.equal(seen.launches.length - before, 1);
                assert.equal(lane.slack.finals().filter(f => f.index >= mark).length, 1);
              } else if (path === 'no_tool') assert.deepEqual(tools, []);
              else assert.deepEqual(tools, stopped ? ['bash'] : ['bash', 'complete_file_delivery']);
              const refs = waiting.map(ts => opaqueTurnRef(id(ts)));
              assert.deepEqual(handoffs.slice(firstHandoff).slice(-refs.length), refs.map(turnRef => ({
                event: 'chickpea.native_engine.handoff', turnRef, outcome: 'not_head',
              })));
              if (path === 'old_runner') {
                assert.deepEqual((sent as { accepted?: string[] } | undefined)?.accepted, refs);
              }
              const confirmed = accepted || (!unknown && !stopped);
              const headRef = opaqueTurnRef(id(root));
              const flueSubmissionRef = traces.findLast(trace => trace.turnRef === headRef)?.flueSubmissionRef;
              assert.ok(flueSubmissionRef);
              assert.deepEqual(steering.slice(firstRecord), refs.map(turnRef => ({
                event: 'chickpea.native_engine.steering', headRef, turnRef, flueSubmissionRef,
                offered: confirmed ? offered : 'unknown', attempted: confirmed ? accepted || path === 'unconfirmed' : 'unknown',
                accepted: confirmed ? accepted : 'unknown', outcome: accepted ? 'joined' : stopped ? 'stopped' : 'fallback',
                reason: accepted ? 'received' : unknown ? 'unknown' : path,
              })));
              if (stopped) {
                assert.deepEqual(executed, [id(root)]);
                assert.equal(seen.spends, 1);
                assert.equal(lane.slack.finals().filter(f => f.index >= mark).length, 1);
                return;
              }
              if (!accepted) {
                assert.deepEqual(executed, [id(root), id(late)]);
                assert.equal(turns.runnerView(id(late)).status, 'done');
                assert.equal(lane.slack.finals().filter(f => f.index >= mark).length, 2);
                return;
              }
              if (!coding) assert.deepEqual(claims.slice(0, 2), ['turn:' + waiting.length, 'turn:0']);
              assert.deepEqual(executed, [id(root)]);
              assert.equal(jobs.get(id(late))?.state, 'done');
              assert.equal(turns.runnerView(id(late)).status, 'done');
              assert.deepEqual([seen.starts, seen.consumers.size], [early ? 2 : 0, Number(early)]);
              assert.deepEqual([seen.launches.length - before, seen.spends, pi.requests.length - piBefore], [1, coding ? 4 : 3, 0]);
              const launch = seen.launches[before]!;
              const inputs = engine === 'codex' ? launch.frames().filter(f => f.method === 'turn/steer').map(f => f.params.input[0]!.text)
                : launch.report().followUps;
              assert.equal(inputs?.length, 1);
              assert.ok(inputs?.[0]?.includes(correction));
              if (extra) assert.ok(inputs?.[0]?.includes('Send it before noon.'));
              assert.deepEqual(lane.slack.finals().filter(f => f.index >= mark).map(f => f.text), ['OK']);
            } finally {
              seen.interrupt = undefined;
              workspace = undefined;
              if (coding) await coding.end();
              stop();
              runner.close();
              seen.early = '';
              seen.worker = false;
              seen.repair = undefined;
              seen.oldDaemon = false;
              seen.script = undefined;
            }
          });
        }

        for (const engine of ['claude-code', 'codex'] as const) {
          await t.test(engine + ' starts only proven fresh turns before dispatch with matching builds and a bound spare', async () => {
            if (engine === 'codex') {
              await enroll(lane.stores.config, AGENT, 'openai/gpt-6.1-terra', 'codex');
              selectEngine('codex');
            }
            const seen = standIn.seen;
            try {
              const config = lane.stores.config;
              const agent = await config.getAgent(AGENT);
              await config.updateAgent(AGENT, { model: engine === 'codex' ? 'openai/gpt-6.1-terra' : AGENT_MODEL,
                modelEffort: 'high' }, agent.revision);
              seen.worker = true;
              let thread: string | undefined;
              let instance: string | undefined;
              const reasons = {
                baseline: 'deployment', runner: 'eligible', held: 'thread_history', flue: 'thread_history',
                expired: 'thread_history', miss: 'miss', older: 'different_build', missing: 'missing_build',
                retry: 'recovery', dynamic: 'remote_mcp',
              };
              for (const order of Object.keys(reasons) as (keyof typeof reasons)[]) {
                seen.early = order;
                seen.requested = seen.stage = seen.starts = seen.spends = seen.released = 0;
                seen.events.length = 0;
                seen.consumers.clear();
                const decision = decisions.length;
                const early = reasons[order] === 'eligible';
                const followUp = order === 'held' || order === 'flue' || order === 'expired';
                if (order === 'expired') {
                  assert.ok(instance);
                  lane.db.run('UPDATE slack_agent_bindings SET updated_at = 0 WHERE instance_id = ?', instance);
                }
                const { config } = lane.stores;
                const account = async () => (await config.listConnectionAccounts(TEAM)).find(a => a.id === MCP_ACCOUNT)!;
                if (order === 'dynamic') {
                  const revoked = await account();
                  await config.putConnectionAccount({ ...revoked, lifecycle: 'ready' }, revoked.revision);
                }
                const turn = await say({ user: OWNER, text: followUp ? 'And Thursday?' : 'When do you open?',
                  ...(followUp ? { thread: thread! } : {}), mode: engine === 'codex' ? 'answer' : 'plain-text' });
                if (order === 'dynamic') {
                  const active = await account();
                  await config.putConnectionAccount({ ...active, lifecycle: 'revoked' }, active.revision);
                }
                if (order === 'runner') {
                  assert.equal(typeof turn.instance, 'string');
                  instance = String(turn.instance);
                }
                if (followUp) assert.equal(turn.instance, instance);
                assert.deepEqual(decisions.slice(decision), [reasons[order]], order);
                assert.deepEqual(seen.events, order === 'runner'
                  ? ['stage', 'request', 'dispatch'] : ['stage', 'dispatch', 'request'], order);
                assert.ok(seen.requested > 0 && seen.stage > 0);
                info('offline-gap', engine, order, seen.requested - seen.stage);
                assert.deepEqual([seen.spends, seen.released], [1, 1]);
                const cold = order === 'retry' || order === 'dynamic';
                assert.deepEqual(turn.link, early ? ['prepare', 'claim', 'claim', 'erase'] :
                  cold ? ['claim', 'permit', 'erase'] :
                  order === 'miss' ? ['prepare', 'claim', 'permit', 'erase'] : ['prepare', 'claim', 'erase']);
                assert.equal(turn.shadows[0]?.reason, followUp || order === 'dynamic'
                  ? reasons[order] : 'static_if_same_build');
                if (order !== 'dynamic') assert.equal(turn.shadows[0]?.mismatch, followUp ? 'user' : 'none');
                assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'OK']]);
                assert.equal(turn.reports.length, 1);
                assert.equal(turn.reads.length, 0);
                assert.equal(turn.launches.length, 1);
                const launch = turn.launches[0]!;
                assert.equal(engine === 'codex' ? launch.frames().find(frame => frame.method === 'turn/start')!.params.effort
                  : launch.report().effort, 'high');
                assert.equal(seen.starts, order === 'older' || order === 'missing' || early ? 2 : 0);
                assert.equal(seen.consumers.size, Number(early));
                assert.equal(turn.link.filter(k => k === 'erase').length, 1);
                assert.equal(standIn.grant(), undefined);
                assert.equal(resolutions, 0);
                if (order === 'runner') thread = turn.root;
              }
              seen.early = 'runner';
              seen.requested = seen.stage = seen.starts = seen.spends = seen.released = 0;
              seen.consumers.clear();
              seen.script = { calls: [{ name: 'inspect_memory', args: { agentId: AGENT } }], reply: 'OK' };
              const correction = 'Use Thursday instead.';
              let late: Promise<void> | undefined;
              const steered = await say({ user: OWNER, text: 'Inspect my memory.', mode: 'script', async during(root) {
                seen.interrupt = async point => {
                  if (point !== 'authority' || !seen.consumers.size) return;
                  seen.interrupt = undefined;
                  const ts = timestamp();
                  late = deliver({ type: 'message', channel: PUBLIC_CHANNEL, channel_type: 'channel', user: OWNER, ts,
                    thread_ts: root, text: correction });
                  const until = Date.now() + 5_000;
                  while (!lane.db.get('SELECT id FROM turn_jobs WHERE id = ?', `msg:${PUBLIC_CHANNEL}:${ts}`)) {
                    assert.ok(Date.now() < until);
                    await new Promise(resolve => setTimeout(resolve, 10));
                  }
                };
              } });
              await late;
              assert.ok(late);
              assert.equal(steered.shadows[0]?.mismatch, 'none');
              assert.deepEqual([seen.starts, seen.consumers.size, steered.launches.length, seen.spends], [2, 1, 1, 2]);
              const launch = steered.launches[0]!;
              const input = engine === 'codex' ? launch.frames().find(f => f.method === 'turn/steer')?.params.input[0]?.text
                : launch.report().followUps?.[0];
              assert.ok(input?.includes(correction));
              assert.deepEqual(steered.finals, [[PUBLIC_CHANNEL, steered.root, 'OK']]);
            } finally {
              seen.script = seen.interrupt = undefined;
              seen.early = '';
              seen.worker = false;
              const agent = await lane.stores.config.getAgent(AGENT);
              await lane.stores.config.updateAgent(AGENT, { model: AGENT_MODEL, modelEffort: null }, agent.revision);
              setVariable(true);
              await enroll(lane.stores.config, AGENT, AGENT_MODEL);
            }
          });
        }

        await t.test('early host release checks fresh and held prefixes and retires a prefix before a tool', async () => {
          const seen = standIn.seen;
          laneEnv!.CHICKPEA_SLACK_ANSWER_RELEASE = 'host';
          seen.worker = true;
          let thread: string | undefined;
          try {
            for (const mode of ['host', 'host-activate'] as const) {
              seen.early = thread ? 'held' : 'runner';
              seen.requested = seen.starts = seen.spends = seen.released = 0;
              seen.consumers.clear();
              const turn = await streamedTurn(mode, thread);
              thread = turn.root;
              assert.equal(seen.consumers.size, mode === 'host' ? 1 : 0);
              assert.equal(turn.shadows[0]?.mismatch, mode === 'host' ? 'none' : 'user');
              assert.ok(turn.traces.some(t => t.spans.some(s => s.phase === 'authorize_prefix')));
              assert.deepEqual([seen.spends, seen.released], [mode === 'host' ? 1 : 2, 1]);
              if (mode === 'host') {
                assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, PARAGRAPH + '\n\n' + ENDING]]);
              } else {
                const wire = lane.wire(turn.mark);
                const start = wire.find(w => w.method === 'chat.startStream')!;
                assert.deepEqual(wire.filter(w => w.method === 'chat.delete' && w.ok).map(w => w.body.ts), [start.responseTs]);
                assert.equal(turn.launches[0]!.report().calls.length, 1);
                assert.deepEqual(turn.finals.at(-1), [PUBLIC_CHANNEL, turn.root, 'The parcel was delivered.']);
              }
            }
          } finally {
            delete laneEnv!.CHICKPEA_SLACK_ANSWER_RELEASE;
            seen.early = '';
            seen.worker = false;
          }
        });
      }

      async function failures() {
        await enrollEngine('revoked');

        await t.test('an early subscription limit reaches the attaching Slack turn without another spend', async () => {
          const seen = standIn.seen;
          seen.early = 'runner';
          seen.worker = seen.limit = true;
          seen.requested = seen.starts = seen.spends = 0;
          try {
            const turn = await say({ user: OWNER, text: 'Hello!', mode: 'plain-text' });
            assert.equal(seen.spends, 1);
            assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root,
              "This workspace's Claude subscription has reached its usage limit, so I can't answer right now. It works again when the limit resets."]]);
          } finally {
            seen.early = '';
            seen.worker = seen.limit = false;
          }
        });

        for (const phase of ['poll', 'prefix', 'result', 'before attach', 'after answer']) {
          await t.test('early Stop during ' + phase + ' seals once and accounts for the request', async () => {
            const seen = standIn.seen;
            seen.early = 'runner';
            seen.worker = true;
            seen.requested = seen.starts = seen.spends = seen.destroyed = seen.returned = 0;
            seen.stopped = seen.erased = 0;
            const sink = console.error;
            const errors: unknown[] = [];
            console.error = line => { errors.push(line); };
            const finish = Promise.withResolvers<void>();
            if (phase === 'prefix' || phase === 'poll') {
              laneEnv!.CHICKPEA_SLACK_ANSWER_RELEASE = 'host';
              seen.continueAnswer = finish.promise;
            }
            let cancel: Promise<void> | undefined;
            let atPress = -1;
            let checks = 0;
            try {
              const turn = await say({ user: OWNER, text: 'Where is order 43?',
                mode: seen.continueAnswer ? 'host' : phase === 'result' ? 'activate' : 'plain-text',
                async during(root) {
                  seen.interrupt = async point => {
                    if (point === 'authority') checks++;
                    if (point !== phase && !(point === 'authority' &&
                        (phase === 'prefix' && checks === 2 || phase === 'after answer' && checks === 3 || phase === 'before attach' && checks === 1))) return;
                    seen.interrupt = undefined;
                    atPress = seen.spends;
                    assert.equal(state.turnJobs.steer({
                      kind: 'stop', threadKey: `${TEAM}:${PUBLIC_CHANNEL}:${root}`, source: 'typed',
                      stopperUserId: OWNER, cutoffTs: timestamp(),
                    }).outcome, 'stopped');
                    const id = `msg:${PUBLIC_CHANNEL}:${root}`;
                    const target = state.turnJobs.runnerView(id).job!.dispatchEnvelope!;
                    cancel = Promise.all([
                      releaseStoredAdmission(laneEnv!, state.turnJobs, id, true),
                      new Promise<void>(resolve => setTimeout(resolve, 30)).then(() => abortSlackThreadAgent(target)),
                    ]).then(() => {});
                    await new Promise(resolve => setImmediate(resolve));
                  };
                },
              });
              await cancel;
              assert.equal(atPress, 1);
              assert.equal(seen.spends, atPress);
              assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, `Stopped by <@${OWNER}>.`]]);
              assert.deepEqual(errors, []);
              assert.equal(turn.turnRow.status, 'interrupted');
              const usage = lane.db.get('SELECT total_tokens, usage_completeness FROM usage_measurements WHERE operation_id = ?', turn.turnJobId);
              assert.equal(usage?.usage_completeness, 'partial');
              assert.equal(usage?.total_tokens, turn.reports.reduce((n, r) => n + Object.values(r.usage).reduce((a, b) => a + b, 0), 0));
              assert.ok(turn.replyRows.some(row => row.outcome === 'stopped' || row.outcome === 'completed'), JSON.stringify(turn.replyRows));
              assert.equal(standIn.grant(), undefined);
              assert.deepEqual([seen.stopped, seen.erased, seen.destroyed, seen.returned], [1, 1, 1, 1]);
              const spans = turn.traces.flatMap(t => t.spans);
              assert.equal(spans.filter(s => s.phase === 'revoke' && s.outcome === 'ok').length, 1);
              if (phase === 'prefix') assert.ok(spans.some(s => s.phase === 'authorize_prefix'));
              if (phase === 'after answer') assert.ok(spans.some(s => s.phase === 'authorize_answer' && s.outcome === 'ok'));
              assert.ok(!turn.engineEvents.some(e => e.event === 'chickpea.native_engine.link_refused' && e.command === 'stop'));
              assert.ok(!turn.engineEvents.some(e => e.event === 'chickpea.native_engine.cleanup_unconfirmed'));
            } finally {
              console.error = sink;
              finish.resolve();
              seen.continueAnswer = seen.interrupt = undefined;
              delete laneEnv!.CHICKPEA_SLACK_ANSWER_RELEASE;
              seen.early = '';
              seen.worker = false;
            }
          });
        }

        for (const phase of ['stop-authority', 'stop-attached']) {
          await t.test('early Stop ends with exactly one stopped note — ' + phase, async t => {
            const seen = standIn.seen;
            seen.early = 'runner';
            seen.worker = true;
            seen.lose = phase;
            seen.requested = seen.starts = seen.spends = 0;
            seen.consumers.clear();
            try {
              const turn = await say({ user: OWNER, text: 'When will the warehouse open?', mode: 'plain-text',
                async during(root) {
                  seen.pressStop = () => {
                    if (phase === 'stop-attached') expireAbortWindow(t);
                    assert.equal(state.turnJobs.steer({
                      kind: 'stop', threadKey: `${TEAM}:${PUBLIC_CHANNEL}:${root}`, source: 'typed',
                      stopperUserId: OWNER, cutoffTs: timestamp(),
                    }).outcome, 'stopped');
                  };
                },
              });
              assert.equal(seen.starts, phase === 'stop-attached' ? 2 : 1);
              assert.equal(seen.consumers.size, Number(phase === 'stop-attached'));
              assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, `Stopped by <@${OWNER}>.`]]);
            } finally {
              seen.pressStop = undefined;
              seen.early = seen.lose = '';
              seen.worker = false;
            }
          });
        }

        for (const fault of ['refused', 'dispatch', 'lost-spare', 'vendor-error', 'armed', 'old-state', 'missing-method']) {
          await t.test('early failure or fallback — ' + fault, async () => {
            const seen = standIn.seen;
            seen.early = fault === 'old-state' || fault === 'missing-method' ? 'flue' : 'runner';
            seen.worker = true;
            seen.lose = fault;
            seen.events.length = 0;
            seen.requested = seen.starts = seen.spends = seen.released = 0;
            seen.consumers.clear();
            try {
              const turn = await say({ user: OWNER, text: 'When will the warehouse open?',
                mode: fault === 'vendor-error' ? fault : 'plain-text' });
              if (fault === 'old-state' || fault === 'missing-method') {
                assert.deepEqual(seen.events, ['stage', 'dispatch', 'request']);
                assert.equal(seen.starts, 0);
                assert.equal(turn.link.includes('prepare'), fault === 'missing-method');
                assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'OK']]);
                return;
              }
              if (fault === 'armed') assert.deepEqual(seen.events, []);
              if (fault === 'refused') {
                assert.equal(seen.starts, 1);
                assert.ok(!turn.link.includes('claim'));
              }
              if (fault === 'lost-spare') assert.ok(seen.events.includes('released'));
              assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, AGENT_FAILURE_TEXT]]);
              assert.equal(turn.footer, REPLY_FOOTER);
              assert.equal(seen.consumers.size, Number(fault === 'vendor-error'));
              assert.equal(seen.spends, fault === 'armed' || fault === 'refused' ? 0 : fault === 'vendor-error' ? 2 : 1);
              if (fault === 'dispatch' || fault === 'lost-spare') {
                assert.deepEqual(turn.replyRows.map(r => [r.provider, r.model, r.outcome]), [['claude-code', MODEL_ID, 'error']]);
                assert.equal(turn.reports.length, 1);
                const usage = lane.db.get('SELECT usage_completeness, total_tokens FROM usage_measurements WHERE operation_id = ?', turn.turnJobId);
                assert.deepEqual([usage?.usage_completeness, usage?.total_tokens],
                  ['partial', Object.values(turn.reports[0]!.usage).reduce((a, b) => a + b, 0)]);
                assert.equal(turn.replyRows[0]!.input, turn.reports[0]!.usage.input);
              }
              assert.equal(standIn.grant(), undefined);
              assert.equal(resolutions, 0);
            } finally {
              seen.early = seen.lose = '';
              seen.worker = false;
            }
          });
        }

        for (const fault of ['authority', 'start', 'receipt', 'attach', 'stage',
          'instructions', 'tools', 'roster', 'schemas', 'order', 'user', 'signals'] as const) {
          await t.test('early turn with a lost reply or divergent render — ' + fault, async () => {
            const seen = standIn.seen;
            seen.early = 'runner';
            seen.requested = seen.starts = seen.spends = seen.released = 0;
            seen.consumers.clear();
            switch (fault) {
              case 'authority': case 'start': case 'receipt': case 'attach': case 'stage': seen.lose = fault; break;
              default: seen.drift = fault;
            }
            try {
              const turn = await say({ user: OWNER, text: 'When will the warehouse open?', mode: 'plain-text' });
              assert.deepEqual([seen.spends, seen.released], [fault === 'stage' ? 0 : 1, 1]);
              const refused = !!seen.drift || fault === 'stage';
              assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, refused ? AGENT_FAILURE_TEXT : 'OK']]);
              if (refused) assert.equal(turn.footer, REPLY_FOOTER);
              if (seen.drift) assert.deepEqual(turn.replyRows.map(r => [r.provider, r.outcome]), [['claude-code', 'error']]);
              assert.equal(turn.reports.length, fault === 'stage' ? 0 : 1);
              assert.equal(turn.launches.length, 1);
              assert.equal(turn.reads.length, 0);
              assert.equal(seen.starts, fault === 'authority' ? 3 : fault === 'stage' ? 1 : 2);
              assert.equal(seen.consumers.size, refused ? 0 : 1);
              assert.equal(turn.link.filter(k => k === 'erase').length, fault === 'stage' ? 0 : 1);
              if (refused) assert.ok(turn.link.includes('release'));
              assert.equal(standIn.grant(), undefined);
              assert.equal(resolutions, 0);
            } finally {
              seen.early = seen.lose = '';
              seen.drift = undefined;
            }
          });
        }
      }

      async function management() {
        await enrollEngine('revoked');

        // A stale Admin edit needs a previous memory revision.
        await lane.stores.memory.putAgentMemory({ agentId: AGENT, body: 'The warehouse opens at nine.', expectedRevision: 0 });
        const authoring = { name: 'activate_skill', args: { name: 'agent-authoring' } };
        const useLabel = { name: 'activate_skill', args: { name: 'parcel-label' } };
        const instructions = 'Help the team. Prefer metric units.';
        const { config } = lane.stores;
        const currentAgent = () => config.getAgent(AGENT);
        const cards = (mark: number) => lane.wire(mark).filter(({ method, body }) =>
          method === 'chat.postMessage' && JSON.stringify(body.blocks ?? []).includes('"Approve"')).length;

        // Run the same tool script on both providers. Only the live revision and
        // idempotency keys vary. The Slack delivery and every write are real.
        async function scripted(engine: boolean, text: string, calls: ScriptCall[], reply: string, upload = false, thread?: string) {
          resolutions = pi.requests.length = 0;
          const before = pi.replies.length;
          if (engine) standIn.seen.script = { calls, reply };
          else {
            for (const [i, { name, args }] of calls.entries()) {
              pi.script.push(() => [{ type: 'toolCall', id: 'call_edit_' + i, name, arguments: args }]);
            }
            pi.script.push(() => [{ type: 'text', text: reply }]);
          }
          const turn = await say({
            user: OWNER, text, mode: 'script',
            ...(upload ? { files: [skillFile] } : {}),
            ...(thread ? { thread } : {}),
          });
          if (engine) {
            assert.deepEqual([resolutions, pi.requests], [0, []]);
            assert.equal(turn.turnRow.credential, null);
          }
          assert.deepEqual(turn.finals[0], [PUBLIC_CHANNEL, turn.root, reply], JSON.stringify(turn.engineEvents));
          const outputs = engine
            ? turn.launches[0]!.report().calls.map(({ result }) => result.content[0]!.text)
            : pi.replies.slice(before + 1).map(messages => JSON.stringify(messages.findLast(m => m.role === 'toolResult')?.content));
          assert.equal(turn.finals.length, 1 + cards(turn.mark));
          assert.equal(outputs.length, calls.length);
          return { ...turn, outputs };
        }

        const skill = { name: 'parcel-label', description: 'Format a label.', instructions: 'Print the zone first.', enabled: true };
        const manageLabel = () => ({
          name: 'manage_agent_skill', args: { action: 'remove', skillName: skill.name, idempotencyKey: randomUUID() },
        });
        const apply = (expectedRevision: number, patch: Record<string, string>) => ({
          name: 'apply_workspace_changes', args: { idempotencyKey: randomUUID(), operations: [
            { itemId: 'edit', kind: 'update_agent', agentId: AGENT, expectedRevision, patch },
          ] },
        });

        for (const start of ['runner', 'baseline'] as const) for (const action of ['schedule', 'edit', 'activate'] as const) {
          await t.test('Codex management catalog on ' + start + ' start, ' + action, async t => {
            await codexTurn(t);
            const { seen } = standIn;
            const before = await currentAgent();
            const schedule = action === 'schedule';
            const refresh = action === 'activate';
            const name = 'Dispatch ' + start;
            const clef = fakeClefEnv('reply', { manage: refresh ? 0 : 1 });
            Object.assign(laneEnv!, clef.env);
            setNodeRoutineSchedulerAvailable(true);
            t.after(async () => {
              delete laneEnv!.AI;
              setNodeRoutineSchedulerAvailable(false);
              seen.script = undefined;
              seen.worker = false;
              seen.early = '';
              if (!schedule) await config.updateAgent(AGENT, { instructions: before.instructions }, undefined);
            });
            seen.worker = true;
            seen.early = start;
            seen.requested = seen.stage = seen.starts = seen.spends = seen.released = 0;
            seen.script = { wholeTurn: true, calls: schedule ? [{ name: 'manage_scheduled_work', args: {
              action: 'create', name, taskText: 'Post "Dispatch ready".', requiredConnectionAccountIds: [],
              scheduleKind: 'cron', cronExpression: '*/5 * * * *', timezone: 'UTC',
            } }] : [authoring, apply(before.revision, { instructions })], reply: 'OK' };
            const turn = await say({ user: OWNER, mode: 'script', text: schedule
              ? 'Post "Dispatch ready" here every five minutes UTC. Name the schedule ' + name + '.'
              : 'Add a preference for metric units to your instructions.' });
            assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'OK']]);
            assert.equal(clef.managementCalls.length, 1);
            assert.equal(seen.starts, start === 'runner' ? 2 : 0);
            assert.equal(turn.launches.length, refresh ? 2 : 1);
            assert.equal(turn.shadows[0]?.mismatch, 'none');
            assert.equal(turn.turnRow.credential, null);
            if (schedule) assert.equal(lane.db.get('SELECT state FROM routines WHERE name = ?', name)?.state, 'active');
            else assert.equal((await currentAgent()).instructions, instructions);
            const last = turn.launches.at(-1)!;
            if (refresh) {
              assert.equal(last.previousAllowed, false);
              assert.ok(last.frames().some(frame => frame.method === 'thread/inject_items'));
              assert.notEqual(turn.launches[0]!.digest, last.digest);
            }
            const tools = last.frames().find(frame => frame.method === 'thread/start')!.params.dynamicTools;
            assert.ok(tools.some(tool => tool.name === 'apply_workspace_changes'));
            assert.equal(last.digest, catalogDigest(tools.map(tool => {
              if (!['apply_workspace_changes', 'propose_workspace_changes'].includes(tool.name)) return tool;
              // 0.179.0 emits empty alternatives in both oversized operations unions.
              const schema = structuredClone(tool.inputSchema) as { properties: { operations: { items: { oneOf: object[] } } } };
              const { items } = schema.properties.operations;
              items.oneOf = items.oneOf.map(() => ({}));
              return { ...tool, inputSchema: schema };
            })));
          });
        }

        const parity = (name: string, run: (engine: boolean) => Promise<void>) =>
          t.test('ordinary and subscription Slack self changes agree on ' + name, async () => {
            setVariable(true);
            const original = await currentAgent();
            try {
              for (const engine of [false, true]) {
                if (engine) await enroll(config, AGENT, AGENT_MODEL);
                else await clearFunding(config, AGENT);
                try {
                  await run(engine);
                } finally {
                  // Description changes also reconcile the fixture's Slack group.
                  await config.updateAgent(AGENT, {
                    instructions: original.instructions, description: original.description ?? '', skills: original.skills,
                    lifecycle: original.lifecycle ?? 'active', slackPresence: original.slackPresence!,
                  }, undefined);
                }
              }
            } finally {
              pi.script.length = pi.requests.length = resolutions = 0;
              standIn.seen.early = '';
              await enroll(config, AGENT, AGENT_MODEL);
            }
          });

        await parity('install and activation', async engine => {
          const result = await scripted(engine, 'Install the attached skill and try it.', [
            { name: 'upload_skills', args: {} }, useLabel,
          ], 'Installed. It activates on the next message.', true);
          assert.equal(cards(result.mark), 0);
          assert.match(result.outputs[0]!, /updated/);
          assert.match(result.outputs[1]!, /not available/);
          assert.equal((await currentAgent()).skills[0]?.name, skill.name);
          const followup = await scripted(engine, 'Use parcel-label.', [useLabel], 'Zone 7');
          assert.match(followup.outputs[0]!, /Print the zone first/);
        });

        await parity('remove', async engine => {
          await config.updateAgent(AGENT, { skills: [skill] }, undefined);
          const result = await scripted(engine, 'Remove the parcel-label skill.', [manageLabel()], 'Removed the label skill.');
          assert.equal(cards(result.mark), 0);
          assert.match(result.outputs[0]!, /updated/);
          assert.deepEqual((await currentAgent()).skills, []);
        });

        await parity('an unrecognized skill command', async engine => {
          const agent = await config.updateAgent(AGENT, { skills: [skill] }, undefined);
          const result = await scripted(engine, 'Uninstall just your parcel-label skill.', [manageLabel()], 'The skill is still installed.');
          assert.equal(cards(result.mark), 0);
          assert.match(result.outputs[0]!, /must explicitly remove/);
          assert.equal((await currentAgent()).revision, agent.revision);
        });

        await parity('instructions', async engine => {
          const seen = standIn.seen;
          if (engine) {
            seen.early = 'runner';
            seen.requested = seen.starts = seen.spends = seen.released = 0;
          }
          const result = await scripted(engine, 'Add a preference for metric units to your instructions.',
            [authoring, apply((await currentAgent()).revision, { instructions })], 'Added the preference.');
          if (engine) assert.equal(seen.starts, 2);
          assert.equal(cards(result.mark), 0);
          assert.match(result.outputs[1]!, /applied/);
          assert.equal((await currentAgent()).instructions, instructions);
        });

        await parity('a description edit that also reconciles Slack presence', async engine => {
          const agent = await currentAgent();
          const result = await scripted(engine, 'Change your description to Parcel desk.',
            [authoring, apply(agent.revision, { description: 'Parcel desk' })], 'Updated the description.');
          assert.equal(cards(result.mark), 0);
          assert.match(result.outputs[1]!, /applied/);
          const updated = await currentAgent();
          assert.equal(updated.description, 'Parcel desk');
          assert.equal(updated.lifecycle, 'active');
          assert.ok(updated.revision > agent.revision + 1);
        });

        await parity('review and addressed approval', async engine => {
          const agent = await currentAgent();
          const result = await scripted(engine, 'Propose a Parcel desk description and a preference for metric units.',
            [authoring, apply(agent.revision, { instructions, description: 'Parcel desk' })], 'Please review both changes.');
          assert.equal(cards(result.mark), 1);
          assert.equal((await currentAgent()).revision, agent.revision);
          const reply = await say({ user: OWNER, thread: result.root, text: '<!subteam^SSPROUT|@sprout> approve', mode: 'plain-text' });
          assert.equal(reply.launches.length, 0);
          assert.equal(reply.replyRows.length, 0);
          assert.equal(reply.finals.length, 1);
          assert.equal((await currentAgent()).description, 'Parcel desk');
          assert.equal((await currentAgent()).instructions, instructions);
          if (engine) assert.deepEqual([resolutions, pi.requests], [0, []]);
        });

        await parity('a tentative reply to a pending change', async engine => {
          const agent = await currentAgent();
          const result = await scripted(engine, 'Change the description and the unit preference together.',
            [authoring, apply(agent.revision, { instructions, description: 'Parcel desk' })], 'Please review both changes.');
          assert.equal(cards(result.mark), 1);
          pi.pending.react = true;
          try {
            const reply = await scripted(engine, 'Seems plausible.', [], 'The changes are still pending.', false, result.root);
            assert.equal(cards(reply.mark), 1);
            assert.equal((await currentAgent()).revision, agent.revision);
          } finally {
            delete pi.pending.react;
          }
        });

        await parity('an immediate reply consenting to a change', async engine => {
          const agent = await currentAgent();
          const result = await scripted(engine, 'Propose a change to the desk name and preferred units.',
            [authoring, apply(agent.revision, { instructions, description: 'Parcel desk' })], 'Please review both changes.');
          assert.equal(cards(result.mark), 1);
          assert.equal((await currentAgent()).revision, agent.revision);
          pi.pending.approval = 'approve';
          try {
            const reply = await say({ user: OWNER, thread: result.root, text: 'Yes, go ahead.', mode: 'plain-text' });
            assert.equal(reply.launches.length, 0);
            assert.equal(reply.replyRows.length, 0);
            assert.equal(reply.finals.length, 1);
            assert.equal((await currentAgent()).instructions, instructions);
            if (engine) assert.deepEqual([resolutions, pi.requests], [0, []]);
          } finally {
            delete pi.pending.approval;
          }
        });

        await t.test('another member editing during a successful self change leaves the reply intact', async () => {
          const before = await currentAgent();
          const seen = standIn.seen;
          let edited = false;
          seen.interrupt = async point => {
            if (point !== 'authority' || edited || (await currentAgent()).revision === before.revision) return;
            edited = true;
            await config.updateAgent(AGENT, { instructions: 'Different instructions.' }, undefined);
          };
          try {
            seen.script = { calls: [authoring, apply(before.revision, { instructions })], reply: 'Updated.' };
            const turn = await say({ user: OWNER, text: 'Prefer metric units in your instructions.', mode: 'script' });
            assert.ok(edited);
            assert.ok(savedSubscription(config));
            assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'Updated.']]);
            assert.deepEqual(turn.engineEvents, []);
            assert.equal(turn.reports.length, 3);
            assert.deepEqual([resolutions, pi.requests], [0, []]);
          } finally {
            seen.interrupt = undefined;
            await config.updateAgent(AGENT, { instructions: before.instructions }, undefined);
          }
        });

        for (const [engine, pin] of fundedEngines) {
          await t.test(engine + ' answers both members after each teammate edit', async () => {
            selectEngine(engine);
            await enroll(config, AGENT, pin, engine);
            const before = await currentAgent();
            const account = await ordersAccount();
            const memory = await lane.stores.memory.getAgentMemory(AGENT);
            const funding = () => savedSubscription(config, engine);
            const original = funding();
            assert.ok(original);
            const memberReply = async () => {
              const other = await say({ user: MEMBER, text: 'Check the latest instructions.', mode: engine === 'codex' ? 'answer' : 'plain-text' });
              assert.deepEqual(other.finals, [[PUBLIC_CHANNEL, other.root, 'OK']]);
              assert.deepEqual(other.replyRows.map(row => row.provider), [engine]);
            };
            const check = async (name: string) => {
              await memberReply();
              const result = await say({ user: OWNER, text: 'Say OK.', mode: engine === 'codex' ? 'answer' : 'plain-text' });
              assert.deepEqual(result.finals, [[PUBLIC_CHANNEL, result.root, 'OK']], name);
              assert.deepEqual(result.replyRows.map(row => row.provider), [engine], name);
              assert.equal(result.turnRow.credential, null);
              assert.deepEqual(funding(), original, name);
              assert.deepEqual([resolutions, pi.requests], [0, []]);
            };
            pi.requests.length = resolutions = 0;
            forbidCredential = true;
            try {
              await memberReply();
              await remember('Stale', true);
              await check('failed memory edit');
              await config.updateAgent(AGENT, { instructions }, undefined);
              await check('instructions');
              await config.updateAgent(AGENT, { skills: [...before.skills, skill] }, undefined);
              await check('skills');
              await remember('Prefer purple labels.');
              await check('memory');
              await config.putConnectionAccount({ ...account, lifecycle: 'ready' }, account.revision);
              await check('connection');
              const binding = (await config.listAgentConnectionBindings(AGENT)).find(b => b.connectionAccountId === MCP_ACCOUNT)!;
              await config.putAgentConnectionBinding({ ...binding, enabled: false });
              await check('tools');
              await config.putAgentConnectionBinding(binding);
              await config.archiveAgent(AGENT, undefined);
              const archived = await say({ user: OWNER, text: 'Say OK.' });
              assert.deepEqual([archived.launches, archived.replyRows], [[], []]);
              await config.restoreAgent(AGENT, undefined, undefined);
              await check('restore');
              const { exportWorkspaceRecipe, previewWorkspaceRecipe } = await import('../src/management/recipes.ts');
              const source = { listUserAgents: async () => [await currentAgent()] };
              const recipe = await exportWorkspaceRecipe(source, { agentIds: [AGENT] });
              const preview = await previewWorkspaceRecipe(source, async () => undefined, { recipe, agentStrategy: 'clone' });
              const create = preview.operations.find(op => op.kind === 'create_agent');
              assert.ok(create && create.agent.id);
              const copy = await config.createAgent({ ...create.agent, id: create.agent.id,
                creatorMembershipId: teammate.membershipId, apiConnections: [], mcpServers: [], repositories: [] });
              assert.ok(savedSubscription(config, engine));
              await check('duplicate');
              await config.deleteAgent(copy.id);
            } finally {
              forbidCredential = false;
              if ((await currentAgent()).lifecycle === 'archived') await config.restoreAgent(AGENT, undefined, undefined);
              await config.updateAgent(AGENT, { instructions: before.instructions, skills: before.skills,
                lifecycle: 'active', slackPresence: before.slackPresence! }, undefined);
              await remember(memory.body);
              await config.putConnectionAccount(account, (await ordersAccount()).revision);
              setVariable(true);
              await enroll(config, AGENT, AGENT_MODEL);
            }
          });
        }

        await t.test('the hosted-only pin that answers the creator also permits a cold schedule', async () => {
          const { settings, config } = lane.stores;
          const { ENGINE_MODEL_SETTING_KEYS } = await import('../src/model-catalog/store.ts');
          const { resetEngineModelsForTests } = await import('../src/model-catalog/engines.ts');
          await installHostedPin(settings);
          try {
            await enroll(config, AGENT, hostedPin);
            resetEngineModelsForTests();
            standIn.seen.script = { calls: [], reply: 'The total is 42.' };
            const turn = await say({ user: OWNER, text: 'What is six times seven?', mode: 'script' });
            assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'The total is 42.']], JSON.stringify(turn.engineEvents));
            assert.equal(turn.turnRow.credential, null);
            assert.equal(turn.replyRows[0]?.model, 'claude-zeta-9');
            resetEngineModelsForTests();
            assert.equal((await state.config.getModelConnection('anthropic', laneEnv)).method, 'subscription');
          } finally {
            await settings.deleteSetting(ENGINE_MODEL_SETTING_KEYS.lkg);
            resetEngineModelsForTests();
            await enroll(config, AGENT, AGENT_MODEL);
          }
        });

        await t.test('a creator mentioning a blocked Agent in another Agent’s thread gets one pinned Agent repair reply', async () => {
          setVariable(false);
          const thread = timestamp();
          const other = await lane.stores.config.getAgent('agent_chickpea');
          await lane.stores.config.putAgentThreadRoute({
            workspaceId: TEAM, channelId: PUBLIC_CHANNEL, threadTs: thread, agentId: other.id,
            agentGeneration: other.configurationGeneration ?? other.revision, ownerIncarnation: 1,
          });
          const result = await say({ user: OWNER, thread, text: '<!subteam^SSPROUT|@sprout> Check the parcel.' });
          assert.deepEqual(result.finals, [[PUBLIC_CHANNEL, thread, PINNED_MODEL_REPAIR_TEXT]]);
          assert.deepEqual([resolutions, pi.requests], [0, []]);
        });

        for (const condition of ['binding', 'variable', 'legacy', 'engine', 'model'] as const) {
          await t.test('a refused route gives repair guidance without resolving the decoy key: ' + condition, async () => {
            const config = lane.stores.config;
            setVariable(condition !== 'variable');
            if (condition === 'binding') delete laneEnv!.ENGINE;
            if (condition === 'legacy') laneEnv!.CHICKPEA_NATIVE_ENGINES = JSON.stringify([{ agentId: AGENT, engine: 'claude-code', ownerMembershipId: 'other' }]);
            if (condition === 'engine') laneEnv!.CHICKPEA_NATIVE_ENGINES = engines.replace('claude-code', 'unknown');
            if (condition === 'model') await enroll(config, AGENT, 'anthropic/claude-unknown-123');
            const replies = pi.replies.length;
            resolutions = 0;
            const text = 'Check the parcel.';
            const turn = await say({ user: OWNER, text });
            assert.equal(turn.finals.length, 1);
            assert.equal(turn.finals[0]![2], PINNED_MODEL_REPAIR_TEXT);
            assert.deepEqual([turn.replyRows, turn.launches], [[], []]);
            await deliver({ type: 'message', channel: PUBLIC_CHANNEL, channel_type: 'channel', user: OWNER,
              ts: turn.root, text: '<!subteam^SSPROUT|@sprout> ' + text });
            const other = await say({ user: MEMBER, text });
            assert.deepEqual(other.finals, [[PUBLIC_CHANNEL, other.root, turn.finals[0]![2]]]);
            assert.equal(lane.slack.finals().filter(entry => entry.index >= turn.mark).length, 2);
            assert.deepEqual([resolutions, pi.requests], [0, []]);
            assert.equal(pi.replies.length, replies);
            assert.deepEqual(await pendingTurns(), []);
          });
        }
        for (const [engine, pin] of fundedEngines) {
          await t.test(engine + ' applies a teammate’s connection approval and admits the setup wake', async () => {
            const { invokeSlackWorkspaceManagementTool } = await import('../src/management/slack-tools.ts');
            const { createLiveWorkspaceManagementService } = await import('../src/management/live-service.ts');
            const { identity, management } = lane.stores;
            setVariable(true);
            selectEngine(engine);
            await enroll(config, AGENT, pin, engine);
            const first = await say({ user: OWNER, text: 'Review this thread.', mode: engine === 'codex' ? 'answer' : 'plain-text' });
            const id = 'catalog-' + engine;
            const ts = timestamp();
            // Funding changes advance the Agent revision. Make the held proposal against the current revision.
            const proposal = await invokeSlackWorkspaceManagementTool({
              identity, service: createLiveWorkspaceManagementService(undefined, { identity, overrides: { config, management } }),
              signal: {
                agentId: AGENT, workspaceId: TEAM, channelId: PUBLIC_CHANNEL, threadTs: first.root, conversationKind: 'channel',
                slackUserId: MEMBER, eventId: 'Ev_' + ts, messageTs: ts, turnJobId: 'msg:' + PUBLIC_CHANNEL + ':' + ts,
                requesterText: 'Add the catalog connection.',
              },
              name: 'apply_workspace_changes', args: { idempotencyKey: randomUUID(), operations: [{
                itemId: 'connect', kind: 'update_agent', agentId: AGENT, expectedRevision: (await currentAgent()).revision,
                patch: { apiConnections: [{
                  id, displayName: 'Catalog ' + engine, allowedHosts: ['catalog.example.test'], pathPrefixes: ['/orders'],
                  authMode: 'credential', headerName: 'X-Api-Key', headerValuePrefix: '', allowedMethods: ['GET'], enabled: true,
                }] },
              }] },
            });
            assert.ok(proposal.ok, JSON.stringify(proposal));
            const proposalId = (proposal.result as import('../src/management/types.ts').ManagementApplyResult).outcomes[0]?.proposalId;
            assert.ok(proposalId, JSON.stringify(proposal));
            assert.equal((await management.getChangeSetProposal(proposalId))?.status, 'pending');
            const wakes: unknown[] = [];
            registerNodeSetupWakeAdmitter(async (request, env) => {
              const result = await admitSetupWake(request, env);
              wakes.push([request.setupOperationId, request.wake.slackUserId, result]);
              return result;
            });
            const start = standIn.seen.spends;
            const mark = Number(lane.db.get('SELECT MAX(rowid) AS last FROM turn_jobs')!.last);
            pi.requests.length = resolutions = 0;
            try {
              const reply = await say({ user: MEMBER, thread: first.root, text: 'approve' });
              const applied = await management.getChangeSetProposal(proposalId);
              assert.equal(applied?.result?.outcomes[0]?.disposition, 'applied', JSON.stringify(reply.finals));
              const account = (await config.listConnectionAccounts(TEAM)).find(a => a.providerId === id);
              assert.ok(account && (await config.listAgentConnectionBindings(AGENT)).some(b => b.connectionAccountId === account.id));
              assert.deepEqual(wakes, [[proposalId + '.approved', MEMBER, 'queued']]);
              assert.equal(reply.finals.length, 3);
              assert.match(reply.finals[0]![2]!, /^Applied the approved changes/);
              assert.ok(lane.wire(reply.mark).some(row => JSON.stringify(row.body.blocks ?? []).includes('"Add key"')));
              const jobs = lane.db.all('SELECT id FROM turn_jobs WHERE rowid > ?', mark);
              assert.equal(jobs[0]?.id, reply.turnJobId);
              assert.equal(jobs.length, 2);
              assert.deepEqual(await pendingTurns(), []);
              assert.deepEqual([reply.launches.length, standIn.seen.spends - start, resolutions, pi.requests], [1, 1, 0, []]);
            } finally {
              registerNodeSetupWakeAdmitter(admitSetupWake);
            }
          });
        }
      }

      try {
        await ({ routing, disconnect, members, tools, media, runner, failures, management })[name]();
        assert.deepEqual(await pendingTurns(), []);
      } finally {
        setNodeTurnRelayWakeDefaults(undefined);
        await runtime.stop();
        for (const dispose of disposers) dispose();
      }
    }, timestamp);
  } finally {
    useOfflineEngineLaneForTests(undefined);
    console.info = info;
    console.warn = warn;
    globalThis.fetch = originalFetch;
    mcp.restore();
    standIn.close();
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousKey;
  }
}
