// npm_config_offline=true DO_NOT_TRACK=1 npm run verify:host -- -- node --import tsx scripts/probe-slack-harness.mjs
// Add --capabilities or --streaming for the full tool roster. On macOS append --claude /path/to/claude.
// --provider-check rehearses a two-request turn and two failure cases over loopback only.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { isDeepStrictEqual, promisify } from 'node:util';

import { createProvider, fauxAssistantMessage, fauxProvider, getCurrentTools, normalizeContext } from '@earendil-works/pi-ai';
import { instrument } from '@flue/runtime';
import { start } from '@flue/runtime/node';
import { Hono } from 'hono';

import { modelAccessInterceptor } from '../src/agents/model-access-lookup.ts';
import { compileMcpConnections } from '../src/agents/runtime-plan.ts';
import { SlackHarnessTurn, slackHarnessPrompt, slackMemoryCurrent } from '../src/agents/slack-harness.ts';
import { slackHarnessStream } from '../src/agents/slack-harness-stream.ts';
import { ChickpeaSlack } from '../src/agents/slack-thread.ts';
import { readStagedSlackTurnInput } from '../src/agents/turn-input.ts';
import { channel } from '../src/channels/slack.ts';
import { configureModelRequestRecorder, currentModelRequestPurpose, modelAccessRequest, observeModelAccess } from '../src/config/model-access.ts';
import { mcpToolDeclaredRead } from '../src/config/mcp-tool-policy.ts';
import { registeredPiProvider } from '../src/config/pi-provider-registry.ts';
import { noteAgentAuthoringActivation } from '../src/management/workspace-change-tools.ts';
import { isActiveConnectionActor, projectEffectiveMcpConnections, resolveEffectiveConnectionAccounts } from '../src/connections/runtime.ts';
import { memoryToolPolicyInterceptor, observeMemoryToolPolicy } from '../src/memory/tool-policy.ts';
import { decorateAttachmentProviderStreams } from '../src/slack/attachment-model-context.ts';
import { observeSlackAnswerStep, slackToolBoundaryFoldInterceptor } from '../src/slack/follow-up-fold.ts';
import { observePresentationToolPolicy, presentationToolPolicyInterceptor } from '../src/slack/presentation-tool-policy.ts';
import { resolveSlackInstallationExecutionContext } from '../src/slack/installation-execution.ts';
import { setNodeTurnRelayWakeDefaults, startNodeTurnRelay, stopNodeTurnRelay } from '../src/slack/node-turn-relay.ts';
import { runTurn } from '../src/slack/run-turn.ts';
import { AGENT_FAILURE_TEXT } from '../src/slack/web-client-presenter.ts';
import { currentFlueObservationContext, workModelInvocationInterceptor } from '../src/work/model-invocation.ts';
import { finalAnswer, tokens } from '../tests/helpers/practice-responses.ts';
import { ORDER_READ, NATIVE_READ } from '../tests/helpers/private-practice.ts';
import { installStubMcpServer } from '../tests/helpers/stub-mcp-server.ts';
import { MCP_ACCOUNT, MCP_TOOLS, MCP_URL } from '../tests/helpers/test-run-lane.ts';
import { AGENT, MEMBER, OWNER, OWNER_DM, PUBLIC_CHANNEL, TEAM, withLane } from '../tests/helpers/web-chat-lane.ts';
import { prepareCodex } from './fixtures/coding-workers/offline-codex.mjs';
import { codexEndpoint, engine, firstAnswer, shipping } from './fixtures/coding-workers/outbound-practice.mjs';
import { containers, eraseContainers, stopContainers } from './fixtures/coding-workers/private-codex.mjs';
import { claudeEngine, secondOrder, withClaudeWorker } from './fixtures/coding-workers/private-claude.mjs';
import { raw } from './fixtures/coding-workers/private-orders.mjs';
import { capabilities } from './fixtures/coding-workers/slack-capabilities.mjs';
import { slackProviderCheck } from './fixtures/coding-workers/slack-provider.mjs';
import { codexResponse, streaming } from './fixtures/coding-workers/slack-streaming.mjs';

const args = process.argv.slice(2);
const progressive = args[0] === '--streaming';
const rehearsal = args[0] === '--provider-check';
const full = rehearsal || progressive || args[0] === '--capabilities';
if (full) args.shift();
if (rehearsal) assert.equal(args.length, 0, 'The Slack provider rehearsal is offline only.');
const claude = args[0] === '--claude' ? args[1] : undefined;
if (args.length) assert.ok(claude && args.length === 2, 'Use [--capabilities | --streaming] [--claude /path/to/claude]');
const directory = mkdtempSync('/tmp/chickpea-slack-harness-');
const seconds = Math.floor(Date.now() / 1000) - 60;
let tick = 0;
const timestamp = () => seconds + '.' + String(++tick).padStart(6, '0');
const jobs = new Set();
const routes = new Map();
const threads = new Map();
const excluded = new Set();
const question = 'Is the order number 42?';
const followUp = 'When will it ship?';
const summary = 'Order 42 will ship on Tuesday.';
const earlier = 'Answer using the blue shipping calendar.';
const current = 'Answer using the orange shipping calendar.';
const draft = 'Unposted draft for order 42.';
const omitted = 'Earlier transcript omitted. Use the current Slack thread context.';
const ingress = new Hono().route('/channels/slack', channel.route());

// The replacement only has the disposable installation and loopback transports.
// It has no Flue runtime, worker, reply text, or model access.
async function recoverDelivery() {
  await stopNodeTurnRelay();
  const { SLACK_STATE_DB_PATH, CHICKPEA_CREDENTIAL_KEYRING_PATH, SLACK_API_URL, LOCAL_STUB_URL } = process.env;
  assert.match(SLACK_STATE_DB_PATH, /\/chickpea-web-chat-e2e-[^/]+\/state.db$/);
  assert.equal(new URL(SLACK_API_URL).hostname, '127.0.0.1');
  assert.equal(new URL(LOCAL_STUB_URL).origin, new URL(SLACK_API_URL).origin);
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { setLocalStubPiProvider } from './src/config/pi-provider.ts';
    import { closeNodeStateStores, getSlackStateStore } from './src/config/state-backend.ts';
    import { wakeNodeTurnRelay, stopNodeTurnRelay } from './src/slack/node-turn-relay.ts';
    setLocalStubPiProvider({ baseUrl: process.env.LOCAL_STUB_URL, modelIds: ['web-chat-e2e'] });
    const state = getSlackStateStore();
    const pending = await state.listPendingTurns();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].flueSettlement?.outcome, 'completed');
    await wakeNodeTurnRelay();
    assert.deepEqual(await state.listPendingTurns(), []);
    await stopNodeTurnRelay();
    closeNodeStateStores();
    console.log('Recovered saved answer');
  `], {
    timeout: 30_000, env: { SLACK_STATE_DB_PATH, CHICKPEA_CREDENTIAL_KEYRING_PATH, SLACK_API_URL, LOCAL_STUB_URL,
      HOME: directory, DO_NOT_TRACK: '1', CHICKPEA_DISABLE_TELEMETRY: 'true', TAG_DB_PATH: ':memory:', CHICKPEA_AUTH_DB_PATH: ':memory:' },
  });
  assert.match(stdout, /Recovered saved answer/);
  if (stderr) console.warn(stderr);
  startNodeTurnRelay();
}

async function deliver(event) {
  const ts = event.event_ts ?? event.ts;
  const body = JSON.stringify({
    type: 'event_callback', team_id: TEAM, api_app_id: 'A0WEBCHAT1',
    event_id: 'Ev' + ts.replace('.', ''), event_time: Math.floor(Number(ts)), event,
  });
  return signed('events', body, 'application/json');
}

async function signed(path, body, type) {
  const time = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', 'offline-signing-secret').update('v0:' + time + ':' + body).digest('hex');
  const tasks = [];
  const response = await ingress.request('/channels/slack/' + path, {
    method: 'POST', body, headers: {
      'content-type': type, 'x-slack-request-timestamp': String(time), 'x-slack-signature': 'v0=' + signature,
    },
  }, undefined, { waitUntil: (task) => tasks.push(task) });
  assert.equal(response.status, 200);
  for (const task of tasks) await task;
}

async function provision(lane) {
  const { config } = lane.stores;
  const agent = await config.getAgent(AGENT);
  await config.updateAgent(AGENT, { slackPresence: {
    requestedHandle: 'sprout', normalizedHandle: 'sprout', desiredState: 'active', health: 'healthy', userGroupId: 'SSPROUT',
    avatar: { kind: 'generated', revision: 1, seed: 'sprout' },
  } }, agent.revision);
  await config.putConnectionAccount({
    id: MCP_ACCOUNT, providerId: 'orders-mcp', label: 'Orders', workspaceId: TEAM, ownerKind: 'team',
    createdByMembershipId: lane.owner.membership.id, secretRefId: 'secret_' + MCP_ACCOUNT, lifecycle: 'ready',
    policy: {
      kind: 'mcp', url: MCP_URL, transport: 'streamable-http', authMode: 'none', headerNames: [],
      discoveredTools: Object.values(MCP_TOOLS).map((name) => ({ name })), allowedTools: [MCP_TOOLS.read],
      toolPolicies: { [MCP_TOOLS.read]: { effect: 'read' }, [MCP_TOOLS.write]: { effect: 'write' } },
    },
  }, 0, 'system');
  await config.putAgentConnectionBinding({
    agentId: AGENT, connectionAccountId: MCP_ACCOUNT, providerId: 'orders-mcp', allowedCapabilities: [], enabled: true,
  }, 'system');
}

async function authorize(lane, observation, saved) {
  const { target, instanceId, submissionId } = observation;
  const { config, slackState } = lane.stores;
  const live = await slackState.matchFlueObservation(instanceId, submissionId);
  const staged = readStagedSlackTurnInput(target.turnJobId);
  if (live?.turnJobId !== target.turnJobId || staged?.submissionId !== submissionId || staged.instanceId !== instanceId) return false;
  const plan = staged.runtimePlan;
  const agent = await config.getAgent(AGENT);
  if (plan.conversation.workspaceId !== TEAM || plan.agentId !== AGENT || !agent.enabled || agent.lifecycle !== 'active' ||
      agent.revision !== plan.configurationRevision.agent || !plan.actorMembershipId ||
      !slackMemoryCurrent(plan.memoryEpoch, await lane.stores.memory.getAgentMemory(AGENT), saved) ||
      !await isActiveConnectionActor({ identity: lane.stores.identity, workspaceId: TEAM,
        actorMembershipId: plan.actorMembershipId })) return false;
  const accounts = await resolveEffectiveConnectionAccounts({
    config, workspaceId: TEAM, agentId: AGENT, actorMembershipId: plan.actorMembershipId,
  });
  const servers = projectEffectiveMcpConnections(accounts);
  return isDeepStrictEqual(compileMcpConnections(servers), plan.mcpConnections) &&
    servers.every((connection) => connection.id === MCP_ACCOUNT && mcpToolDeclaredRead(connection, MCP_TOOLS.read));
}

// A mounted turn may start several Docker processes. Share one worker lifetime across them.
function openWorker(mount, observation, route, expiresAt, reason) {
  if (expiresAt) assert.ok(['memory', 'file_check', 'tools', 'result'].includes(reason));
  const endpoint = expiresAt ? route.replacement : route.claude;
  if (route.claude) assert.ok(endpoint, 'Missing replacement Claude Code worker');
  const job = {
    ...(endpoint ? claudeEngine : engine), hostId: endpoint?.hostId ?? randomUUID(),
    instanceId: observation.instanceId, submissionId: randomUUID(),
    generation: 1, expiresAt: expiresAt ?? Date.now() + (full ? 90_000 : 30_000),
  };
  if (!route.claude) jobs.add(job.submissionId);
  const reports = endpoint?.reports ?? new Map();
  route.launchReports.push(reports);
  const check = rehearsal ? slackProviderCheck(job, route, reports, order) : undefined;
  const options = {
    question: route.text,
    workspaceOutputs: route.workspaceOutputs,
    async proxy(body, seq) {
      route.requests.push(body);
      if (route.mode === 'textOnly') return finalAnswer(route.answer);
      if (route.late?.at === 'draft' && route.requests.length === 2) {
        await deliver(route.late.event);
      }
      if (route.requests.length === 1 || (route.mode === 'compare' && route.requests.length === 2)) {
        const order = route.requests.length === 1 ? '42' : '43';
        return {
          type: 'function_call', name: NATIVE_READ, id: 'fc_' + order, call_id: 'call_' + order,
          arguments: JSON.stringify({ order }),
        };
      }
      if (route.parked) {
        route.parked.resolve();
        return { httpStatus: 200, seq };
      }
      if (route.mode === 'loss') {
        assert.equal(containers(job.submissionId).length, 2);
        route.killed = stopContainers(job.submissionId);
        return;
      }
      return finalAnswer(route.late?.at === 'draft' && route.requests.length === 2 ? draft : route.answer);
    },
  };
  const respond = route.respond ?? options.proxy;
  options.slack = async (body, seq, write) => {
    let item;
    try {
      if (check) {
        if (route.mode === 'changed-replay' && seq === 3) body.input.at(-3).encrypted_content = 'Y2hhbmdlZA==';
        return await check.respond(body, seq, write);
      }
      item = await respond(body, seq);
    } catch (error) {
      route.error ??= error;
      throw error;
    }
    if (!item || item.httpStatus) return item;
    // Cross Flue's threshold (32,768 less a reserve of 2,048) only on this final native answer.
    const usage = route.mode === 'textOnly' ? { ...tokens, input_tokens: 31_000, total_tokens: 31_004 } : tokens;
    const completed = await codexResponse(seq, write, item, usage, route.hold);
    if (completed) reports.set(seq, completed);
  };
  let exchange = endpoint?.exchange;
  const started = Date.now();
  const trace = (kind) => {
    if (process.env.SLACK_HARNESS_TRACE) console.log('worker', job.submissionId.slice(0, 8), Date.now() - started, kind);
  };
  return {
    job,
    restore(completed, fileCheck) {
      if (reason === 'memory') {
        assert.equal(completed.at(-1).name, 'update_agent_memory');
        for (const call of completed.slice(0, -1)) {
          assert.deepEqual(call.args, {});
          assert.match(call.output, /arguments and output withheld/);
        }
      }
      if (endpoint) endpoint.restore(completed, fileCheck);
      else options.completed = completed;
    },
    exchange(request) {
      if (request.command.kind === 'permit') {
        const { seq } = request.command;
        assert.equal(route.report, undefined, 'Two permits for one Slack step');
        route.report = () => reports.get(seq);
      }
      exchange ??= codexEndpoint(mount, job.hostId, (event) => {
        trace(event);
        route.events.push(event);
      }, options);
      if (request.command.kind !== 'poll') {
        trace(request.command.kind);
        route.commands.push(request.command.kind);
      }
      if (!check) return exchange(request);
      return check.exchange(request, async (message) => {
        const reply = await exchange(message);
        if (route.mode === 'changed-answer' && reply.progress.kind === 'answer') {
          return { ...reply, progress: { ...reply.progress, text: changedAnswer } };
        }
        return reply;
      });
    },
  };
}

const dispatchDate = '2027-03-' + String(10 + Math.floor(Math.random() * 19));
const order = JSON.stringify({ order: '44', ships: dispatchDate, internal: raw });
const changedAnswer = 'A different shipping date.';

async function rehearseProvider(lane, mode) {
  const ts = timestamp();
  const channel = PUBLIC_CHANNEL;
  const event = { type: 'message', channel, channel_type: 'channel', user: OWNER, ts,
    text: '<!subteam^SSPROUT|@sprout> Look up order 44 in Orders. Reply with only its shipping date in YYYY-MM-DD format.' };
  const route = { harness: 'codex', mode, commands: [], events: [], requests: [] };
  routes.set('msg:' + channel + ':' + ts, route);
  const before = orders.calls.length;
  const mark = lane.slack.wireLog.length;
  await deliver(event);
  if (mode === 'changed-answer') assert.match(route.error?.message, /Unexpected Slack provider answer/);
  else if (mode === 'changed-replay') assert.match(route.error?.message, /Unexpected Slack provider history/);
  else if (route.error) throw route.error;
  await deliver(event);
  assert.equal(route.requests.length, mode === 'changed-replay' ? 1 : 2);
  assert.deepEqual(orders.calls.slice(before), [MCP_TOOLS.read]);
  assert.deepEqual(route.commands, ['start', 'permit', 'result', 'permit', ...(mode ? ['stop'] : []), 'erase']);
  const expected = mode ? AGENT_FAILURE_TEXT : dispatchDate;
  const replies = lane.slack.finals().filter((reply) => reply.index >= mark);
  assert.deepEqual(replies.map((reply) => [reply.channel, reply.threadTs, reply.text]), [[channel, ts, expected]]);
  const rows = await lane.stores.config.listSlackPublicContext(TEAM, channel, ts);
  assert.deepEqual(rows.map((row) => row.text), [event.text, expected]);
  const wire = JSON.stringify(lane.slack.wireLog.slice(mark));
  assert.ok(!wire.includes(raw) && !wire.includes(changedAnswer));
  if (mode) assert.ok(!wire.includes(dispatchDate));
  assert.deepEqual(await lane.stores.slackState.listPendingTurns(), []);
  console.log('PASS offline Slack provider', mode ?? 'rehearsal and replay');
}

function reportedUsage({ input_tokens, output_tokens, input_tokens_details, output_tokens_details }) {
  const cacheRead = input_tokens_details?.cached_tokens ?? 0;
  return {
    input: input_tokens - cacheRead, output: output_tokens, cacheRead, cacheWrite: 0, totalTokens: input_tokens + output_tokens,
    ...(output_tokens_details ? { reasoning: output_tokens_details.reasoning_tokens } : {}),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function checkReports(lane) {
  const ids = new Set();
  let interrupted = 0;
  let refused = 0;
  for (const route of routes.values()) {
    if (!route.worker) continue;
    const reports = route.launchReports.flatMap((launch) => [...launch.values()]);
    const denied = route.mode === 'withdraw' || route.mode === 'changed-replay';
    const interruptedRequest = route.mode === 'loss' || route.aborted;
    const rows = lane.db.all(`SELECT outcome, provider_response_id AS id, input_tokens AS input, output_tokens AS output,
      cache_read_tokens AS cached, output_tokens_reasoning AS reasoning
      FROM usage_model_requests WHERE run_id = ? AND purpose = 'reply' ORDER BY rowid`, route.submission);
    for (const index of route.zeroSteps.toReversed()) {
      assert.deepEqual({ ...rows.splice(index, 1)[0] }, { outcome: 'completed', id: null, input: 0, output: 0, cached: 0, reasoning: null });
    }
    if (denied || interruptedRequest) {
      const outcome = route.aborted ? 'stopped' : 'error';
      assert.deepEqual({ ...rows.pop() }, { outcome, id: null, input: 0, output: 0, cached: 0, reasoning: null });
      if (denied) refused++;
      else interrupted++;
    }
    assert.equal(reports.length, route.requests.length - Number(!!interruptedRequest));
    assert.equal(rows.length, reports.length);
    for (const [i, { id, usage }] of reports.entries()) {
      assert.ok(!ids.has(id));
      ids.add(id);
      const cached = usage.input_tokens_details?.cached_tokens ?? 0;
      const outcome = route.mode === 'changed-answer' && i === 1 ? 'error' : 'completed';
      assert.deepEqual({ ...rows[i] }, { outcome, id, input: usage.input_tokens - cached, output: usage.output_tokens,
        cached, reasoning: usage.output_tokens_details?.reasoning_tokens ?? null });
    }
  }
  assert.ok(ids.size);
  console.log('Native Slack usage', { reports: ids.size, interrupted, refused });
}

async function scenario(lane, mount, orders) {
  await provision(lane);
  configureModelRequestRecorder((record) => lane.stores.usage.recordModelRequest(record));
  const pi = registeredPiProvider('local-stub');
  const stub = pi.getModels()[0];
  const model = full ? { ...stub, contextWindow: 262_144 } : stub;
  assert.ok(model.baseUrl.startsWith('http://127.0.0.1:'));
  const discarded = new Map();
  let resumed = false;
  function stream(selected, { messages }, options) {
    const active = currentFlueObservationContext();
    const route = routes.get(active.target.turnJobId);
    assert.equal(route.instance, active.instanceId);
    assert.equal(route.submission, active.submissionId);
    const purpose = currentModelRequestPurpose();
    if (purpose === 'attachment') {
      assert.deepEqual(getCurrentTools(messages), []);
      route.analysis.push(messages);
      const local = fauxProvider({ provider: pi.id, models: [model], tokensPerSecond: 100_000 });
      local.setResponses([fauxAssistantMessage(route.observations)]);
      return local.provider.streamSimple(selected, { messages }, options);
    }
    if (purpose === 'compaction') {
      assert.equal(route.mode, 'textOnly');
      // Flue's summary request can include private reads. Each reply already
      // receives its bounded Slack history, so discard the prefix locally.
      if (JSON.stringify(messages).includes(raw)) discarded.set(route.instance, route.submission);
      const local = fauxProvider({ provider: pi.id, models: [model], tokensPerSecond: 100_000 });
      local.setResponses([fauxAssistantMessage(omitted)]);
      return local.provider.streamSimple(selected, { messages: [] }, options);
    }
    assert.equal(purpose, 'reply');
    if (full) {
      route.mounted ??= getCurrentTools(messages);
      const result = messages.findLast((item) => item.role === 'toolResult');
      if (result && !result.isError && ['inspect_workspace', 'propose_workspace_changes'].includes(result.toolName)) {
        route.workspaceOutputs.add(result.content[0].text);
      }
      if (result?.toolName === 'activate_skill') route.guide = result.content[0].text;
    }
    if (discarded.has(route.instance) && discarded.get(route.instance) !== route.submission &&
        JSON.stringify(messages).includes(omitted)) resumed = true;
    if (!route.worker) {
      const { instructions, message } = slackHarnessPrompt(messages, active.target.turnJobId);
      const prompt = normalizeContext({ systemPrompt: instructions, messages: [{ role: 'user', content: message, timestamp: Date.now() }] });
      return pi.streamSimple(selected, prompt, { signal: options.signal });
    }
    const request = modelAccessRequest(pi.id, selected, options);
    return request.send((sent) => slackHarnessStream(sent, options.signal, async (append, record) => {
      try {
        if (route.mode === 'withdraw' && messages.at(-1).role === 'toolResult') {
          assert.equal(messages.at(-1).content[0].text, raw);
          const { config } = lane.stores;
          const account = (await config.listConnectionAccounts(TEAM)).find(({ id }) => id === MCP_ACCOUNT);
          await config.putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision, 'system');
          route.revoked = true;
        }
        const step = await route.worker.step(messages, options.signal, append);
        if (step.kind === 'tool' && step.afterTool && !route.report?.()) route.zeroSteps.push(route.steps);
        return step;
      } catch (error) {
        if (options.signal.aborted) route.aborted = true;
        else {
          console.error('Worker step failed', { commands: route.commands, events: route.events });
          route.error ??= error;
        }
        throw error;
      } finally {
        route.steps++;
        const report = route.report?.();
        delete route.report;
        if (report) record({ responseId: report.id, usage: reportedUsage(report.usage) });
      }
    }));
  }
  const provider = createProvider({ id: pi.id, auth: pi.auth, models: [model],
    api: decorateAttachmentProviderStreams({ stream, streamSimple: stream }) });
  const runtime = await start({ agents: [ChickpeaSlack], providers: [provider] });
  async function withWorker(operation, context, next) {
    if (operation.type !== 'agent' || !context.submissionId || !context.instanceId) return next();
    const observation = currentFlueObservationContext();
    const route = routes.get(observation.target.turnJobId);
    assert.ok(route && !route.submission);
    route.submission = context.submissionId;
    route.instance = context.instanceId;
    route.runId = observation.target.workCorrelation.runId;
    if (route.harness !== 'pi') {
      route.launchReports = [];
      route.steps = 0;
      route.zeroSteps = [];
      const { runtimePlan } = readStagedSlackTurnInput(observation.target.turnJobId);
      const grants = runtimePlan.mcpConnections;
      assert.deepEqual(grants.map(({ id, allowedTools }) => [id, allowedTools]),
        route.mode === 'textOnly' ? [] : [[MCP_ACCOUNT, [MCP_TOOLS.read]]]);
      route.worker = new SlackHarnessTurn({
        turnJobId: observation.target.turnJobId,
        freshFileCheck: route.harness === 'codex',
        tools: full ? 'mounted' : grants.map(() => ({ name: ORDER_READ, alias: NATIVE_READ })),
        authorize: (saved) => authorize(lane, observation, saved),
        open: (expiresAt, reason) => openWorker(mount, observation, route, expiresAt, reason),
      });
    }
    try {
      return await next();
    } finally {
      await route.worker?.close();
    }
  }
  const dispose = [
    [memoryToolPolicyInterceptor, observeMemoryToolPolicy],
    [presentationToolPolicyInterceptor, observePresentationToolPolicy],
    [slackToolBoundaryFoldInterceptor, observeSlackAnswerStep],
    [(_op, _ctx, next) => next(), noteAgentAuthoringActivation],
    [workModelInvocationInterceptor], [modelAccessInterceptor, observeModelAccess], [withWorker],
  ].map(([interceptor, observe = () => {}]) => instrument({ interceptor, observe, dispose() {} }));
  setNodeTurnRelayWakeDefaults({
    resolveInstallation: resolveSlackInstallationExecutionContext,
    executeTurn(turn, assignment, platform, options) {
      const route = routes.get(options.turnId);
      if (route?.dropReceipt) {
        const state = options.presentationState;
        options = { ...options, presentationState: {
          ...state,
          transitionRunPresentation(input) {
            if (route.dropReceipt && input.mutation.kind === 'mark_artifact_delivered') {
              route.dropReceipt = false;
              throw new Error('Lost the local receipt after Slack accepted the reply.');
            }
            return state.transitionRunPresentation(input);
          },
        } };
      }
      return runTurn(turn, assignment, platform, { ...options, getThreadContinuation: undefined });
    },
  });

  async function revise(root, original, replacement) {
    const { event } = [...routes.values()].find(({ event }) => event.thread_ts === root && event.text === original);
    const ts = timestamp();
    const change = { type: 'message', channel: event.channel, channel_type: 'channel', previous_message: event, ts,
      ...(replacement
        ? { subtype: 'message_changed', message: { ...event, text: replacement, edited: { user: event.user, ts } } }
        : { subtype: 'message_deleted', deleted_ts: event.ts }) };
    const mark = lane.slack.wireLog.length;
    await deliver(change);
    await deliver(change);
    await deliver(event);
    assert.deepEqual(lane.wire(mark).filter(({ method, kind }) => kind === 'provider' || method.startsWith('chat.')), []);
    excluded.add(original);
    const history = threads.get(root);
    assert.ok(history.includes(original));
    history.splice(history.indexOf(original), 1, ...(replacement ? [replacement] : []));
    const rows = await lane.stores.config.listSlackPublicContext(TEAM, event.channel, root);
    assert.deepEqual(rows.map((row) => row.text.replace('<!subteam^SSPROUT|@sprout> ', '')), history);
    console.log('PASS', replacement ? 'edit' : 'delete', 'and original replay');
  }

  async function joinThread() {
    const root = timestamp();
    const first = { ts: root, user: OWNER, text: 'Please send the sample to Montréal.' };
    const second = { ts: timestamp(), thread_ts: root, user: MEMBER, text: 'Use the east loading dock.' };
    const future = { ts: seconds + '.999999', thread_ts: root, user: OWNER, text: 'Later delivery instructions.' };
    const mark = lane.slack.wireLog.length;
    const history = () => lane.slack.wireLog.slice(mark).filter(({ method }) => method === 'conversations.replies');
    assert.deepEqual(await lane.stores.config.listSlackPublicContext(TEAM, PUBLIC_CHANNEL, root), []);
    threads.set(root, [first.text, second.text]);
    excluded.add(future.text);
    lane.slack.configure({ slack: { repliesPages: [
      { messages: [first], next_cursor: 'next-page' }, { messages: [second, future] },
    ] } });
    await say(root, MEMBER, 'Compare orders 42 and 43.', 'codex', 'Only order 42 is packed.', { mention: true, mode: 'compare' });
    const pages = history();
    assert.deepEqual(pages.map(({ body, ok }) => [body.channel, body.ts, body.cursor, ok]), [
      [PUBLIC_CHANNEL, root, undefined, true], [PUBLIC_CHANNEL, root, 'next-page', true],
    ]);
    lane.slack.configure({ slack: { failConversationReads: true, repliesPages: [] } });
    await say(root, OWNER, 'Which dock did we choose?', 'pi', 'The east loading dock.');
    assert.deepEqual(history().slice(pages.length).map(({ body, ok }) => [body.ts, ok]), [[root, false]]);
    lane.slack.configure({ slack: { failConversationReads: false } });
    console.log('PASS join an existing thread and continue when Slack history fails');
  }

  async function say(thread, user, text, harness, answer, { endpoint, retry, mode, late, dm, mention = !thread } = {}) {
    const ts = timestamp();
    const root = thread ?? ts;
    const channel = dm ? OWNER_DM : PUBLIC_CHANNEL;
    const route = { text, harness, answer, events: [], commands: [], requests: endpoint?.requests ?? [], claude: endpoint, mode };
    if (mode === 'stop') route.parked = Promise.withResolvers();
    routes.set('msg:' + channel + ':' + ts, route);
    lane.slack.configure({ provider: { mode: 'ok', replyText: answer } });
    const mark = lane.slack.wireLog.length;
    let overlap;
    const event = {
      type: 'message', channel, channel_type: dm ? 'im' : 'channel', user, ts,
      text: mention ? '<!subteam^SSPROUT|@sprout> ' + text : text, ...(thread && { thread_ts: thread }),
    };
    route.event = event;
    if (late) {
      route.late = { at: late.at, event: { ...event, ts: timestamp(), text: late.text } };
      if (late.at === 'read') orders.duringRead = () => deliver(route.late.event);
    }
    if (retry === 'receipt') {
      route.dropReceipt = true;
      lane.slack.configure({ slack: { rejectClosedStream: true } });
    }
    if (retry === 'post') lane.slack.configure({ slack: { failFinalDeliveryOnce: true } });
    const responding = deliver(event);
    if (route.parked) {
      await Promise.race([route.parked.promise, responding.then(() => assert.fail('The turn ended before Stop'))]);
      const begin = lane.slack.wireLog.length;
      const other = await say(null, OWNER, 'Which badge is ready?', 'pi', 'The violet badge is ready.');
      overlap = [begin, lane.slack.wireLog.length];
      assert.notEqual(routes.get('msg:' + PUBLIC_CHANNEL + ':' + other).instance, route.instance);
      assert.ok(!route.aborted && !route.events.includes('exit'));
      const press = {
        type: 'agent_session_stopped', channel: PUBLIC_CHANNEL, thread_ts: root,
        user: MEMBER, event_ts: timestamp(), streaming_message_ts: [],
      };
      await deliver(press);
      await deliver(press);
    }
    await responding;
    if (late) await deliver(route.late.event);
    if (retry) {
      const visible = await lane.stores.config.listSlackPublicContext(TEAM, channel, root);
      assert.ok(!JSON.stringify(visible).includes(answer));
      const accepted = retry === 'receipt';
      assert.equal(lane.slack.finals().filter((entry) => entry.index >= mark).length, accepted ? 1 : 0);
      const before = await lane.stores.work.getRun(route.runId);
      assert.equal(before.deliveryStatus, accepted ? 'pending' : 'failed');
      await recoverDelivery();
      await deliver(event);
      const after = await lane.stores.work.getRun(route.runId);
      assert.equal(after.deliveryStatus, 'delivered');
      assert.equal(after.status, 'settled');
      assert.equal(after.policyApprovedOutputRef, before.policyApprovedOutputRef);
      assert.equal(after.deliveryAttemptId === before.deliveryAttemptId, accepted);
      assert.equal((await lane.stores.work.listRunExecutions(route.runId)).length, 1);
    }
    if (mode === 'loss') {
      assert.ok(route.killed);
      assert.match(route.error?.message, /Slack worker ended/);
      assert.deepEqual(route.commands, ['start', 'permit', 'result', 'permit', 'stop', 'erase']);
      await deliver(event);
      assert.deepEqual(await lane.stores.slackState.listPendingTurns(), []);
    } else if (mode === 'withdraw') {
      assert.ok(route.revoked);
      assert.match(route.error?.message, /Slack turn access ended/);
      assert.deepEqual(route.commands, ['start', 'permit', 'stop', 'erase']);
      assert.deepEqual(route.events.filter((event) => event !== 'usage'), ['launch', 'attempt', 'request', 'exit', 'erase']);
      assert.deepEqual(await lane.stores.slackState.listPendingTurns(), []);
    } else if (route.error) {
      console.error('Unexpected worker failure', { commands: route.commands, events: route.events });
      throw route.error;
    }
    const wire = lane.slack.wireLog.filter((_, i) => i >= mark && (!overlap || i < overlap[0] || i >= overlap[1]));
    checkHandoff(route, root, wire, late);
    const posted = await checkDelivery(route, root, wire, mark, retry);
    console.log('PASS', harness, dm ? 'DM' : 'channel', retry ?? late?.at ?? mode ?? 'answer', { requests: route.requests.length, posted });
    return root;
  }

  function checkHandoff(route, root, wire, late) {
    const { text, harness, answer, mode } = route;
    const sideCalls = wire.filter(({ kind }) => kind === 'provider');
    assert.ok(JSON.stringify(sideCalls[0]?.body)?.includes('Classify one Slack interaction'));
    assert.equal(sideCalls.length, harness === 'pi' ? 2 : 1);
    if (harness === 'pi') route.requests.push(sideCalls[1].body);
    const single = harness === 'pi' || mode === 'withdraw' || mode === 'textOnly';
    const thirdRequest = late?.at === 'draft' || mode === 'compare';
    assert.equal(route.requests.length, single ? 1 : thirdRequest ? 3 : 2);
    const opening = JSON.stringify(route.requests[0]);
    for (const value of [raw, secondOrder, draft, omitted, MCP_URL, 'refund_order', ...excluded]) assert.ok(!opening.includes(value), value);
    const history = threads.get(root) ?? [];
    assert.equal(opening.includes(earlier), text === question);
    assert.equal(opening.includes(current), text !== question);
    for (const [other, prior] of threads) {
      if (other === root) continue;
      for (const value of prior) {
        if (!history.includes(value)) assert.ok(!opening.includes(value), value);
      }
    }
    for (const value of [...history, text, 'Help the team.']) {
      assert.ok(opening.includes(value.replaceAll('<', '&lt;').replaceAll('>', '&gt;')), value);
    }
    threads.set(root, [...history, text, ...(late ? [late.text] : []), answer]);
    if (mode === 'textOnly') {
      assert.deepEqual(route.requests[0].tools.map((tool) => tool.name), ['message_user']);
      assert.deepEqual(route.commands, ['start', 'permit', 'erase']);
      assert.deepEqual(route.events, ['launch', 'attempt', 'request', 'usage', 'exit', 'erase']);
    } else if (harness === 'codex' && mode !== 'withdraw') {
      assert.deepEqual(route.requests[0].tools.map((tool) => tool.name), ['message_user', NATIVE_READ]);
      if (late?.at !== 'read') assert.equal(route.requests[1].input.at(-1).output, raw);
      assert.equal(!!route.aborted, mode === 'stop');
      if (mode === 'compare') {
        const results = route.requests[2].input.filter((item) => item.type === 'function_call_output');
        assert.deepEqual(results.map(({ call_id, output }) => [call_id, output]), [['call_42', raw], ['call_43', secondOrder]]);
        assert.deepEqual(route.commands, ['start', 'permit', 'result', 'permit', 'result', 'permit', 'erase']);
        assert.deepEqual(route.events, ['launch', 'attempt', 'request', 'usage', 'attempt', 'request', 'usage',
          'attempt', 'request', 'usage', 'exit', 'erase']);
      } else if (late?.at === 'read') {
        assert.deepEqual(route.commands, ['start', 'permit', 'stop', 'erase', 'start', 'permit', 'erase']);
        assert.deepEqual(route.events.filter((event) => event !== 'usage'),
          ['launch', 'attempt', 'request', 'exit', 'erase', 'launch', 'attempt', 'request', 'exit', 'erase']);
      } else {
        assert.deepEqual(route.events, ['launch', 'attempt', 'request', 'usage', 'attempt', 'request', ...(mode === 'stop' || mode === 'loss' ? [] : ['usage']), 'exit', 'erase',
          ...(late ? ['launch', 'attempt', 'request', 'usage', 'exit', 'erase'] : [])]);
      }
      if (late) {
        const changed = JSON.stringify(route.requests.at(-1));
        for (const value of [text, late.text, current]) assert.ok(changed.includes(value), value);
        for (const value of [raw, draft, secondOrder]) assert.ok(!changed.includes(value), value);
      }
    }
  }

  async function checkDelivery({ answer, event: { channel, user } }, root, wire, mark, retry) {
    const writes = wire.filter(({ method }) => method.startsWith('chat.'));
    for (const { body } of writes) assert.equal(body.channel, channel);
    const post = retry === 'post';
    const expected = post
      ? [['chat.startStream', false], ['chat.postMessage', false], ['chat.postMessage', true]]
      : [['chat.startStream', true], ['chat.stopStream', true]];
    if (retry === 'receipt') {
      expected.push(['chat.stopStream', false], ['chat.update', true]);
      assert.equal(writes[2].body.chunks, undefined);
      assert.equal(writes[2].body.ts, writes[0].responseTs);
      assert.equal(writes[3].body.ts, writes[0].responseTs);
      assert.equal(writes[3].body.text, answer);
    }
    assert.deepEqual(writes.map(({ method, ok }) => [method, ok]), expected);
    const posted = writes.at(post ? -1 : 0);
    const sealed = writes.at(-1);
    assert.equal(posted.body.username, 'Sprout');
    assert.match(posted.body.icon_url, /\/agent_sprout\/avatar\//);
    if (!post) {
      assert.equal(posted.body.recipient_user_id, user);
      assert.equal(sealed.body.ts, posted.responseTs);
    }
    assert.equal(sealed.body.blocks.at(-1).elements[0].text,
      'Sprout | local-stub/web-chat-e2e | <https://chickpea.example/admin/agents/agent_sprout|Configure>');
    const finals = lane.slack.finals().filter((entry) => entry.threadTs === root);
    assert.deepEqual(finals.filter((entry) => entry.index >= mark).map((entry) => [entry.channel, entry.text]),
      [[channel, answer]]);
    const ledger = await lane.stores.config.listSlackPublicContext(TEAM, channel, root);
    assert.deepEqual(ledger.map((row) => row.text.replace('<!subteam^SSPROUT|@sprout> ', '')), threads.get(root));
    return finals.length;
  }

  try {
    if (rehearsal) {
      await rehearseProvider(lane);
      await rehearseProvider(lane, 'changed-replay');
      return await rehearseProvider(lane, 'changed-answer');
    }
    if (progressive) return await streaming({ lane, timestamp, routes, deliver, claude });
    if (full) return await capabilities({ lane, timestamp, routes, deliver, signed, claude, orders });
    await lane.stores.memory.putAgentMemory({ agentId: AGENT, body: earlier, expectedRevision: 0 }, 'system');
    const root = await say(null, OWNER, question, 'pi', firstAnswer);
    await lane.stores.memory.putAgentMemory({ agentId: AGENT, body: current, expectedRevision: 1 }, 'system');
    await joinThread();
    const direct = await say(null, OWNER, 'What was the private order number?', 'pi', 'Your private order is 42.', { dm: true });
    await say(direct, OWNER, 'Check that private shipment.', 'codex', 'Your package is due Tuesday.', { dm: true, retry: 'receipt' });
    await say(root, MEMBER, followUp, 'codex', shipping, { retry: 'post' });
    await revise(root, followUp, 'Has the order shipped yet?');
    await say(direct, OWNER, 'Are there private tracking updates?', 'codex', AGENT_FAILURE_TEXT, { dm: true, mode: 'loss' });
    await say(direct, OWNER, 'What did you last confirm privately?', 'pi', 'I confirmed Tuesday delivery.', { dm: true });
    if (claude) {
      const hostId = randomUUID();
      const requests = [];
      const answer = 'Order 43 is ready on Thursday.';
      await withClaudeWorker(claude, hostId, { answer, inspect: (text) => requests.push(JSON.parse(text)) },
        (exchange, reports) => say(root, OWNER, 'And order 43?', 'claude-code', answer, { endpoint: { hostId, requests, exchange, reports } }));
    }
    await say(root, OWNER, 'Summarize that for me.', 'pi', summary);
    await revise(root, 'Summarize that for me.');
    await say(root, OWNER, 'Read back that order.', 'codex', 'The requested color is lavender.', {
      late: { at: 'draft', text: 'Actually, just say the color lavender.' },
    });
    await say(root, OWNER, 'Check my delivery status.', 'codex', 'The requested size is medium.', {
      late: { at: 'read', text: 'Change that to the size medium.' },
    });
    await say(root, OWNER, 'Check the first order again.', 'codex', 'Stopped by <@' + MEMBER + '>.', { mode: 'stop' });
    await say(root, MEMBER, 'Can we continue from here?', 'pi', 'Yes, the thread is still open.');
    await say(root, MEMBER, 'Please recheck the order.', 'codex', AGENT_FAILURE_TEXT, { mode: 'withdraw' });
    await say(root, MEMBER, 'Only use what was posted here.', 'codex', 'The order was due Tuesday.', { mode: 'textOnly' });
    await say(root, OWNER, 'Which order were we talking about?', 'pi', 'We discussed order 42.');
    assert.equal(new Set([...routes.values()].map((route) => route.instance)).size, 4);
    assert.equal(new Set([...routes.values()].map((route) => route.submission)).size, routes.size);
    assert.deepEqual(orders.calls, Array(claude ? 10 : 9).fill(MCP_TOOLS.read));
    assert.deepEqual(await lane.stores.slackState.listPendingTurns(), []);
    assert.ok(resumed, 'Expected another submission on the thread whose private results were compacted');
    console.log('PASS local compaction and follow-up');
  } finally {
    await runtime.stop();
    for (const stop of dispose) stop();
  }
}

const orders = installStubMcpServer(MCP_URL, Object.values(MCP_TOOLS), {
  async onRequest(method) {
    if (method !== 'tools/call' || !orders.duringRead) return;
    const deliverCorrection = orders.duringRead;
    delete orders.duringRead;
    await deliverCorrection();
  },
  inputSchema: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] },
  answer(args) {
    if (rehearsal) {
      assert.deepEqual(args, { order: '44' });
      return order;
    }
    if (isDeepStrictEqual(args, { order: '43' })) return secondOrder;
    assert.deepEqual(args, { order: '42' });
    return raw;
  },
});
const originalFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  assert.equal(new URL(input.url ?? input).hostname, '127.0.0.1');
  return originalFetch(input, init);
};
try {
  const mount = prepareCodex(directory);
  await withLane(async (lane) => {
    await scenario(lane, mount, orders);
    checkReports(lane);
  }, timestamp);
  for (const id of jobs) assert.deepEqual(containers(id), []);
} finally {
  globalThis.fetch = originalFetch;
  orders.restore();
  for (const id of jobs) {
    if (containers(id).length) {
      stopContainers(id);
      eraseContainers(id);
    }
  }
  rmSync(directory, { recursive: true, force: true });
}
