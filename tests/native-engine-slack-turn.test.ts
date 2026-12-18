import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createAssistantMessageEventStream, createProvider,
  type AssistantMessage, type AssistantMessageEventStream, type Message, type Model, type StreamFunction,
} from '@earendil-works/pi-ai';
import { instrument, type FlueExecutionInterceptor } from '@flue/runtime';
import { start } from '@flue/runtime/node';
import { Hono } from 'hono';

import { useOfflineEngineLaneForTests } from '../src/agents/engine-route.ts';
import { openEngineTurn } from '../src/agents/engine-turn.ts';
import { modelAccessInterceptor } from '../src/agents/model-access-lookup.ts';
import { createNativeEngineInterceptor } from '../src/agents/native-engine-provider.ts';
import { ChickpeaSlack } from '../src/agents/slack-thread.ts';
import { readStagedSlackTurnInput } from '../src/agents/turn-input.ts';
import { channel } from '../src/channels/slack.ts';
import { configureModelRequestRecorder, currentModelRequestPurpose, observeModelAccess } from '../src/config/model-access.ts';
import { registerPiProvider } from '../src/config/pi-provider-registry.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import { noteAgentAuthoringActivation } from '../src/management/workspace-change-tools.ts';
import { memoryToolPolicyInterceptor, observeMemoryToolPolicy } from '../src/memory/tool-policy.ts';
import { SandboxPolicyState, type SandboxPolicyStorage } from '../src/sandbox/cloudflare-policy.ts';
import { NATIVE_ENGINE_TOKEN_ENV, nativeEnginesConfigured } from '../src/sandbox/egress-outbound.ts';
import { claudeCodeExecution } from '../src/sandbox/native/claude-code.ts';
import { engineDaemon, type DaemonInput, type DaemonOutput } from '../src/sandbox/native/daemon.ts';
import { ENGINE_DAEMON_PORT, ENGINE_KEY_HEADER } from '../src/sandbox/native/daemon-protocol.ts';
import {
  EngineSandboxState, type EngineContainer, type EngineLinkCall, type EngineReport,
} from '../src/sandbox/native/engine-grant.ts';
import { engineHost, type EngineSandbox } from '../src/sandbox/native/engine-host.ts';
import { observeSlackAnswerStep, slackToolBoundaryFoldInterceptor } from '../src/slack/follow-up-fold.ts';
import { resolveSlackInstallationExecutionContext } from '../src/slack/installation-execution.ts';
import { setNodeTurnRelayWakeDefaults } from '../src/slack/node-turn-relay.ts';
import { observePresentationToolPolicy, presentationToolPolicyInterceptor } from '../src/slack/presentation-tool-policy.ts';
import { runTurn } from '../src/slack/run-turn.ts';
import { AGENT_FAILURE_TEXT } from '../src/slack/web-client-presenter.ts';
import { workModelInvocationInterceptor } from '../src/work/model-invocation.ts';
import { installStubMcpServer } from './helpers/stub-mcp-server.ts';
import { MCP_ACCOUNT, MCP_TOOLS, MCP_URL } from './helpers/test-run-lane.ts';
import { AGENT, MEMBER, OWNER, PUBLIC_CHANNEL, TEAM, withLane, type Lane } from './helpers/web-chat-lane.ts';

/**
 * One offline Slack lane on the Node target, with the Flue runtime and the
 * interceptors a Slack turn runs under. A signed Slack event goes in through
 * the events route, and the reply is read from the fake Slack backend.
 *
 * The engine Sandbox is a stand-in made of the real parts: EngineSandboxState
 * holds the grant, engineDaemon is the daemon, and claudeCodeExecution drives
 * the fake CLI as its binary. The fake CLI sends no model request, so the
 * stand-in spends each permit and stores its usage report where the model-host
 * handler would, through the state's `egress`.
 *
 * Three things here are the lane's and not the product's. The offline lane
 * seam lets the Node target hold an engine route. The interceptor is given the
 * lane's env, which a Cloudflare Agent object reads from its own context. And
 * a Pi turn of the Agent's Anthropic model is answered by a scripted provider.
 */

const FAKE_CLI = fileURLToPath(new URL('./fixtures/claude-code/fake-cli.mjs', import.meta.url));
const MODEL_ID = 'claude-sonnet-5-5';
const AGENT_MODEL = `anthropic/${MODEL_ID}`;
const OWNER_TOKEN = 'sk-ant-oat01-the-owners-subscription-token';
const READ = `mcp__${MCP_ACCOUNT}__${MCP_TOOLS.read}`;
const PI_FOOTER = `Sprout | ${AGENT_MODEL} | <https://chickpea.example/admin/agents/agent_sprout|Configure>`;
const ENGINE_FOOTER = `Sprout | ${AGENT_MODEL} · via Claude Code | <https://chickpea.example/admin/agents/agent_sprout|Configure>`;
const ENGINE_RECORD = 'chickpea.sandbox.engine.v1';

const seconds = Math.floor(Date.now() / 1000) - 60;
let tick = 0;
const timestamp = () => `${seconds}.${String(++tick).padStart(6, '0')}`;

class MemoryStorage implements SandboxPolicyStorage {
  readonly values = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> { return structuredClone(this.values.get(key)) as T | undefined; }
  async put<T>(key: string, value: T): Promise<void> { this.values.set(key, structuredClone(value)); }
}

interface Launch {
  mode: string;
  placeholder: string;
  report(): { stdin: string; systemPrompt: string; allowed: string[]; listed: string[]; env: Record<string, string>; helper?: number };
}

/** The Agent's engine Sandbox and its container. */
function engineSandboxStandIn(enabled: () => boolean) {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-engine-stand-in-'));
  const storage = new MemoryStorage();
  const policy = new SandboxPolicyState(storage);
  const seen = {
    link: [] as string[], launches: [] as Launch[], reports: [] as EngineReport[],
    /** Called once a poll has answered after the report of a request that never finished was stored. */
    onWaiting: undefined as (() => void) | undefined,
    /** The next launch's fake CLI mode. */
    mode: 'answer',
  };
  let daemon: { handle(input: DaemonInput): Promise<DaemonOutput> } | undefined;
  let apiModel = '';

  const container: EngineContainer = {
    running: () => daemon !== undefined,
    async fetch(request, port) {
      assert.equal(port, ENGINE_DAEMON_PORT);
      if (!daemon) throw new TypeError('connection refused');
      const output = await daemon.handle({
        method: request.method, path: new URL(request.url).pathname,
        key: request.headers.get(ENGINE_KEY_HEADER) ?? undefined, body: await request.text(),
      });
      return output.body === undefined
        ? new Response(null, { status: output.status })
        : Response.json(output.body, { status: output.status });
    },
    async startProcess(_command, options) {
      daemon = { handle: engineDaemon({
        boot: randomUUID(), key: options.env.CHICKPEA_ENGINE_KEY!,
        execution(launch) {
          const home = mkdtempSync(join(directory, 'launch-'));
          const reportFile = join(home, 'report.json');
          const binary = join(home, 'claude');
          const { mode } = seen;
          writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_CLI}' '${mode}' '${reportFile}' '${READ}' "$@"\n`);
          chmodSync(binary, 0o755);
          seen.launches.push({
            mode, placeholder: launch.placeholder,
            report: () => JSON.parse(readFileSync(reportFile, 'utf8')),
          });
          return claudeCodeExecution({
            ...launch, binary, home: join(home, 'home'), uid: process.getuid!(), gid: process.getgid!(),
            caFile: '/etc/cloudflare/certs/cloudflare-containers-ca.crt',
          });
        },
      }) };
      return { async waitForPort() {} };
    },
    async killProcess() { daemon = undefined; },
  };
  const state = new EngineSandboxState({
    enabled, storage, claimHost: () => policy.claimEngineHost(), container, now: Date.now,
    randomBytes: (length) => crypto.getRandomValues(new Uint8Array(length)),
  });

  /** The model request a permit lets the CLI make, counted as the model-host handler counts it. */
  async function modelRequest(seq: number) {
    const { placeholder, mode } = seen.launches.at(-1)!;
    const spent = await state.egress({ op: 'spend', placeholder, model: apiModel });
    assert.deepEqual(spent, { allow: true, seq }, 'the permit covers one model request');
    const request = seen.reports.length + 1;
    // The stop-mid-read CLI never finishes its second message.
    const cut = mode === 'stop-mid-read' && seq > 1;
    const report: EngineReport = {
      seq, responseId: `msg_stand_in_${request}`, state: cut ? 'started' : 'final',
      usage: { input: 1_000 + request, output: cut ? 0 : 20 + request, cacheRead: 300, cacheWrite: 40 },
    };
    assert.deepEqual(await state.egress({ op: 'report', placeholder, report }), { allow: true, seq });
    seen.reports.push(report);
  }

  const sandbox: EngineSandbox = {
    async engineLink(call: EngineLinkCall) {
      const command = call.op === 'exchange' ? call.request.command : undefined;
      if (command?.kind !== 'poll') seen.link.push(command?.kind ?? call.op);
      if (call.op === 'start') apiModel = call.turn.apiModel;
      const result = await state.link(call);
      if (command?.kind === 'permit' && result.ok) await modelRequest(command.seq);
      if (command?.kind === 'poll' && result.ok && result.report?.state === 'started') seen.onWaiting?.();
      return result;
    },
  };
  return {
    sandbox, seen, state,
    grant: () => (storage.values.get(ENGINE_RECORD) as { grant?: unknown } | undefined)?.grant,
    hosted: () => storage.values.has(ENGINE_RECORD),
    close: () => rmSync(directory, { recursive: true, force: true }),
  };
}

type PiReply = (model: Model<string>) => AssistantMessage['content'];

/** The Agent's Anthropic model on Pi: the judge's side call is answered as a reply, and each step by the next script entry. */
function piStandIn() {
  const model = {
    id: MODEL_ID, name: MODEL_ID, api: 'anthropic-messages', provider: 'anthropic', baseUrl: 'https://provider.invalid',
    reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000, maxTokens: 8_192,
  } as Model<'anthropic-messages'>;
  const script: PiReply[] = [];
  const replies: Message[][] = [];
  const answer = (sent: Model<string>, content: AssistantMessage['content']): AssistantMessageEventStream => {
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
  const stream: StreamFunction = (sent, context) => {
    if (currentModelRequestPurpose() === 'intent') {
      return answer(sent, [{ type: 'text', text: JSON.stringify({ disposition: 'reply', reason: 'substantive_request' }) }]);
    }
    replies.push(context.messages);
    const next = script.shift();
    assert.ok(next, 'a scripted Pi reply remains for every Pi step');
    return answer(sent, next(sent));
  };
  registerPiProvider(createProvider({
    id: 'anthropic', auth: { apiKey: { name: 'stand-in', resolve: async () => ({ auth: {} }) } },
    models: [model], api: { stream, streamSimple: stream },
  }));
  return { script, replies };
}

const ingress = new Hono().route('/channels/slack', channel.route());

async function deliver(event: Record<string, unknown>) {
  const ts = String(event.event_ts ?? event.ts);
  const body = JSON.stringify({
    type: 'event_callback', team_id: TEAM, api_app_id: 'A0WEBCHAT1',
    event_id: `Ev${ts.replace('.', '')}`, event_time: Math.floor(Number(ts)), event,
  });
  const time = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', 'offline-signing-secret').update(`v0:${time}:${body}`).digest('hex');
  const tasks: Promise<unknown>[] = [];
  const response = await ingress.request('/channels/slack/events', {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': String(time), 'x-slack-signature': `v0=${signature}` },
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

test('a Slack turn of an engine Agent runs through the production provider, interceptor, authorization and engine host', async (t) => {
  const previousKey = process.env.ANTHROPIC_API_KEY;
  // The Pi turns and the judge need the installation's Anthropic key to be present. The stand-in provider never sends it.
  process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-offline-not-a-key';
  const orders = {
    answers: [] as string[],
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
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    assert.equal(new URL(input instanceof Request ? input.url : String(input)).hostname, '127.0.0.1', 'the lane is offline');
    return originalFetch(input, init);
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
  const standIn = engineSandboxStandIn(() => nativeEnginesConfigured(laneEnv));
  try {
    await withLane(async (lane) => {
      await provision(lane);
      configureModelRequestRecorder((record) => lane.stores.usage.recordModelRequest(record));
      const pi = piStandIn();
      const engines = JSON.stringify([{ agentId: AGENT, engine: 'claude-code', ownerMembershipId: lane.owner.membership.id }]);
      const setVariable = (present: boolean) => {
        laneEnv = { SANDBOX: {}, ...(present ? { CHICKPEA_NATIVE_ENGINES: engines } : {}), [NATIVE_ENGINE_TOKEN_ENV]: OWNER_TOKEN };
        useOfflineEngineLaneForTests(laneEnv);
      };

      const stagedReads: string[] = [];
      const engineInterceptor = createNativeEngineInterceptor({
        env: () => laneEnv,
        staged(turnJobId) {
          stagedReads.push(turnJobId);
          return readStagedSlackTurnInput(turnJobId);
        },
        open: (input) => openEngineTurn({
          ...input, host: engineHost(input.env, input.plan.agentId, { sandbox: standIn.sandbox }),
        }),
      });
      const runtime = await start({ agents: [ChickpeaSlack], providers: [] });
      const passThrough: FlueExecutionInterceptor = (_operation, _context, next) => next();
      const instruments: Array<[FlueExecutionInterceptor, Parameters<typeof instrument>[0]['observe']?]> = [
        [memoryToolPolicyInterceptor, observeMemoryToolPolicy],
        [presentationToolPolicyInterceptor, observePresentationToolPolicy],
        [slackToolBoundaryFoldInterceptor, observeSlackAnswerStep],
        [passThrough, noteAgentAuthoringActivation],
        [workModelInvocationInterceptor], [modelAccessInterceptor, observeModelAccess], [engineInterceptor],
      ];
      const disposers = instruments.map(([interceptor, observe = () => {}]) => instrument({ interceptor, observe, dispose() {} }));
      const runs = new Map<string, string>();
      setNodeTurnRelayWakeDefaults({
        resolveInstallation: (workspaceId) => resolveSlackInstallationExecutionContext(workspaceId),
        executeTurn(turn, assignment, _platform, options) {
          if (options?.turnId && options.runId) runs.set(options.turnId, options.runId);
          return runTurn(turn, assignment, laneEnv, options);
        },
      });

      const pendingTurns = async () => {
        const list = lane.stores.slackState.listPendingTurns;
        assert.ok(list, 'the Node state store lists its pending turns');
        return list.call(lane.stores.slackState);
      };

      /** One Slack message to the Agent and everything its turn left behind. */
      async function say(input: {
        user: string; text: string; thread?: string; during?: (root: string) => Promise<void>;
      }) {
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
        const responding = deliver({
          type: 'message', channel: PUBLIC_CHANNEL, channel_type: 'channel', user: input.user, ts,
          text: input.thread ? input.text : `<!subteam^SSPROUT|@sprout> ${input.text}`,
          ...(input.thread ? { thread_ts: input.thread } : {}),
        });
        await input.during?.(root);
        await responding;
        const writes = lane.slack.wireLog.slice(mark)
          .filter(({ kind, method }) => kind === 'slack' && method.startsWith('chat.'));
        const footerBlock = (writes.at(-1)?.body.blocks as Array<{ elements?: Array<{ text?: string }> }> | undefined)?.at(-1);
        const turnJobId = `msg:${PUBLIC_CHANNEL}:${ts}`;
        const runId = runs.get(turnJobId);
        return {
          root, mark,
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
        };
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

      try {
        let mixedThread = '';
        let piInstance: unknown;
        const piRaw = 'pi-only-detail-7781';

        await t.test('variable absent: the event takes the Pi path, the interceptor reads no state, and the footer is unchanged', async () => {
          setVariable(false);
          orders.answers.push(piRaw);
          pi.script.push(
            () => [{ type: 'toolCall', id: 'call_pi_1', name: READ, arguments: { order: '42' } }],
            () => [{ type: 'text', text: 'Order 42 is packed.' }],
          );
          const turn = await say({ user: OWNER, text: 'Is order 42 packed?' });
          mixedThread = turn.root;
          piInstance = turn.instance;
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, 'Order 42 is packed.']]);
          assert.equal(turn.footer, PI_FOOTER);
          assert.deepEqual(turn.stagedReads, [], 'the interceptor made no state read');
          assert.deepEqual([turn.link, turn.launches.length, standIn.hosted()], [[], 0, false], 'the engine Sandbox was never addressed');
          assert.deepEqual(turn.reads, [MCP_TOOLS.read]);
          assert.deepEqual(turn.replyRows.map(({ provider, outcome }) => [provider, outcome]),
            [['anthropic', 'completed'], ['anthropic', 'completed']]);
          assert.notEqual(turn.routeEvidence?.source, null, 'a Pi run records its catalog route');
          assert.deepEqual(turn.turnRow, PI_TURN, 'a Pi turn\'s row names the provider and the credential it used');
          assert.equal(pi.replies.length, 2);
        });

        await t.test('a thread whose first turn ran on Pi: the native turn works and receives no Pi tool result', async () => {
          setVariable(true);
          orders.answers.push('due Thursday');
          const turn = await say({ user: OWNER, text: 'And when is order 43 due?', thread: mixedThread });
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, mixedThread, 'Order 43: due Thursday']]);
          assert.equal(turn.footer, ENGINE_FOOTER);
          assert.equal(pi.replies.length, 2, 'no Pi step answered this turn');
          assert.ok(piInstance && turn.instance === piInstance, 'both turns ran in the thread\'s one Flue instance');
          const { stdin } = turn.launches[0]!.report();
          for (const earlier of ['Is order 42 packed?', 'Order 42 is packed.', 'And when is order 43 due?']) {
            assert.ok(stdin.includes(earlier), `the engine's prompt holds "${earlier}"`);
          }
          assert.ok(!stdin.includes(piRaw), 'the Pi turn\'s tool result is in Flue\'s transcript and not in the engine\'s prompt');
          assert.ok(JSON.stringify(pi.replies[1]).includes(piRaw), 'which the Pi turn itself did read');
        });

        let nativeThread = '';
        const firstRaw = 'ships Tuesday from dock 7';

        await t.test('one read tool call then an answer: one reply in the thread, the engine footer, one tool call, engine usage rows', async () => {
          orders.answers.push(firstRaw);
          const turn = await say({ user: OWNER, text: 'Where is order 43?' });
          nativeThread = turn.root;
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, `Order 43: ${firstRaw}`]]);
          assert.equal(turn.footer, ENGINE_FOOTER);
          assert.deepEqual(turn.reads, [MCP_TOOLS.read], 'one tool call reached the connection, through Flue');
          assert.deepEqual(turn.link, ['prepare', 'start', 'permit', 'result', 'permit', 'erase', 'release']);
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
            'request_form', 'update_card', 'stream_answer', READ,
          ], 'the CLI received the full mounted roster under its Flue names');
          assert.equal(report.env.CLAUDE_CODE_OAUTH_TOKEN, launch!.placeholder);
          assert.match(launch!.placeholder, /^sk-ant-oat01-cpe-[0-9a-f]{32}$/);
          assert.ok(!JSON.stringify(report).includes(OWNER_TOKEN), 'the owner\'s token never reached the CLI');
          assert.ok(report.stdin.includes('Where is order 43?'));
          assert.ok(report.systemPrompt.includes('Help the team.'));
        });

        await t.test('a second native turn in the thread: the prompt holds the earlier bounded thread and no earlier tool result', async () => {
          orders.answers.push('signed for by R. Okafor');
          const turn = await say({ user: OWNER, text: 'Who signed for it?', thread: nativeThread });
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, nativeThread, 'Order 43: signed for by R. Okafor']]);
          const { stdin } = turn.launches[0]!.report();
          for (const earlier of ['Where is order 43?', `Order 43: ${firstRaw}`, 'Who signed for it?']) {
            assert.ok(stdin.includes(earlier), `the engine's prompt holds "${earlier}"`);
          }
          // The first turn's reply quotes its tool result, so the thread holds it once. Flue's transcript would add a second.
          assert.equal(stdin.split(firstRaw).length - 1, 1, 'the earlier tool result itself did not cross');
          assert.deepEqual(turn.replyRows, turn.reports.map(usageOf));
        });

        await t.test('the requester is not the owner: no engine start, no grant, and the failure notice', async () => {
          const turn = await say({ user: MEMBER, text: 'Where is order 43?' });
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, AGENT_FAILURE_TEXT]]);
          assert.deepEqual([turn.link, turn.launches.length, turn.reports.length, turn.reads], [[], 0, 0, []],
            'the engine Sandbox was not addressed at all');
          assert.equal(standIn.grant(), undefined);
          assert.deepEqual(turn.engineEvents, [{ event: 'chickpea.native_engine.launch_refused', refusal: 'not_owner' }]);
          assert.equal(turn.footer, ENGINE_FOOTER, 'the plan froze the engine, and the notice says so');
          assert.deepEqual(turn.replyRows.map(({ provider, outcome, id, input }) => [provider, outcome, id, input]),
            [['claude-code', 'error', null, 0]], 'the step failed before any request');
          assert.deepEqual(turn.turnRow, { status: 'failed', ...ENGINE_TURN });
          assert.equal(pi.replies.length, 2, 'and the turn did not fall back to Pi');
        });

        await t.test('a teammate\'s message during the owner\'s native turn waits for its own turn and starts no engine', async () => {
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
              };
            },
          });
          assert.ok(late, 'the teammate wrote while the owner\'s tool call ran');
          await deliver(late);
          const deadline = Date.now() + 10_000;
          while ((await pendingTurns()).length > 0) {
            assert.ok(Date.now() < deadline, 'the teammate\'s own turn ended');
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          const finals = lane.slack.finals().filter((entry) => entry.index >= turn.mark).map((entry) => [entry.threadTs, entry.text]);
          assert.deepEqual(finals, [[turn.root, 'Order 43: out for delivery'], [turn.root, AGENT_FAILURE_TEXT]],
            'the owner is answered, and the teammate\'s message gets its own, refused turn');
          assert.deepEqual(standIn.seen.link.slice(-7), ['prepare', 'start', 'permit', 'result', 'permit', 'erase', 'release']);
          assert.equal(turn.launches.length, 1);
          assert.equal(standIn.seen.launches.at(-1), turn.launches[0], 'no engine started for the teammate');
          assert.ok(!turn.launches[0]!.report().stdin.includes('Also check order 44'), 'whose words never reached the owner\'s engine');
          assert.deepEqual(engineEvents.at(-1), { event: 'chickpea.native_engine.launch_refused', refusal: 'not_owner' });
        });

        await t.test('Stop while the engine is waiting: the turn ends as a stopped turn, and the engine is stopped, erased and released', async () => {
          standIn.seen.mode = 'stop-mid-read';
          orders.answers.push('held at customs');
          const waiting = Promise.withResolvers<void>();
          standIn.seen.onWaiting = () => waiting.resolve();
          const turn = await say({
            user: OWNER, text: 'Where is order 43 now?',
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
          standIn.seen.mode = 'answer';
          standIn.seen.onWaiting = undefined;
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, `Stopped by <@${OWNER}>.`]]);
          assert.deepEqual(turn.link, ['prepare', 'start', 'permit', 'result', 'permit', 'stop', 'erase', 'release']);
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

        await t.test('the connection is withdrawn between the tool call and the next step: the turn fails closed with no further model step', async () => {
          orders.answers.push('never read by the engine');
          orders.during = async () => {
            const { config } = lane.stores;
            const account = (await config.listConnectionAccounts(TEAM)).find(({ id }) => id === MCP_ACCOUNT)!;
            await config.putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision);
          };
          const turn = await say({ user: OWNER, text: 'Recheck order 43.' });
          assert.deepEqual(turn.finals, [[PUBLIC_CHANNEL, turn.root, AGENT_FAILURE_TEXT]]);
          assert.deepEqual(turn.link, ['prepare', 'start', 'permit', 'stop', 'erase', 'release'],
            'the tool result never reached the engine and no second request was permitted');
          assert.equal(turn.reports.length, 1);
          assert.deepEqual(turn.engineEvents, [{ event: 'chickpea.native_engine.step_refused', refusal: 'connection_changed' }]);
          assert.deepEqual(turn.replyRows.map(({ outcome, id }) => [outcome, id]),
            [['completed', turn.reports[0]!.responseId], ['error', null]]);
          assert.equal(standIn.grant(), undefined);
          assert.ok(!existsSync(join(turn.launches[0]!.report().env.HOME!)), 'the launch home is erased');
        });

        assert.deepEqual(await pendingTurns(), []);
      } finally {
        setNodeTurnRelayWakeDefaults(undefined);
        await runtime.stop();
        for (const dispose of disposers) dispose();
      }
    }, timestamp);
  } finally {
    useOfflineEngineLaneForTests(undefined);
    console.warn = warn;
    globalThis.fetch = originalFetch;
    mcp.restore();
    standIn.close();
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousKey;
  }
});
