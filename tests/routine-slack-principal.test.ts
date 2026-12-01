/**
 * A scheduled run acts as its runs-as member: it mounts what a live Slack
 * turn mounts, apart from the families the run table names, and every Slack
 * fact it uses comes from the host.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, type Context } from '@earendil-works/pi-ai';
import { init, instrument, type AgentInstanceHandle, type DeliveredMessage, type DispatchReceipt } from '@flue/runtime';
import { start } from '@flue/runtime/node';
import { WebClient } from '@slack/web-api';

import { ChickpeaRoutineExecution, ROUTINE_RESULT_DATA_NAME, ROUTINE_UNREAD_SOURCE_INSTRUCTION } from '../src/agents/routine-execution.ts';
import { parseRoutineExecutionInitialData } from '../src/agents/routine-execution-data.ts';
import { compileRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { SLACK_RUN_FAMILIES, type SlackRunFamily, type SlackRunFamilyName } from '../src/agents/slack-run-capabilities.ts';
import { ChickpeaSlack } from '../src/agents/slack-thread.ts';
import type { EffectiveSlackConfig } from '../src/config/effective-config.ts';
import { closeNodeStateStores, getConfigStore } from '../src/config/state-backend.ts';
import type { CustomAgentConfig } from '../src/config/types.ts';
import { startedWithoutPerson, slackManagementOrigin } from '../src/management/service.ts';
import { invokeSlackWorkspaceManagementTool } from '../src/management/slack-tools.ts';
import { serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import { executeRoutineOccurrence } from '../src/routines/execution.ts';
import { prepareRoutinePrompt } from '../src/routines/prompt.ts';
import { scheduleSignalMessageTs } from '../src/routines/schedule-signal.ts';
import { routineResultComponents } from '../src/routines/post-components.ts';
import { SqliteRoutineStore } from '../src/routines/store.ts';
import type { RoutineAgentDispatchEnvelopeV2, RoutineDefinition, RoutineRun } from '../src/routines/types.ts';
import { SLACK_CANVASES_INSTRUCTION } from '../src/slack/canvases/tools.ts';
import { createSlackListTools, assertSlackListsAccess, SLACK_LISTS_INSTRUCTION, SLACK_LISTS_NO_REFERENCE_CONTEXT } from '../src/slack/lists/tools.ts';
import { SlackListsService } from '../src/slack/lists/service.ts';
import { ListWriteLedger } from '../src/slack/lists/writes.ts';
import { authorizeSlackRead } from '../src/slack/reading/authority.ts';
import { SlackReadError } from '../src/slack/reading/errors.ts';
import { SlackReadingService } from '../src/slack/reading/service.ts';
import { SLACK_READING_INSTRUCTION, turnSlackReadAuthority } from '../src/slack/reading/tools.ts';
import {
  principalManagementSignal,
  resolveSlackRunPrincipal,
  type SlackSchedulePrincipal,
} from '../src/slack/run-principal.ts';
import { observePresentationToolPolicy, presentationToolPolicyInterceptor } from '../src/slack/presentation-tool-policy.ts';
import { SCHEDULED_ASK_USER_ACKNOWLEDGEMENT } from '../src/slack/ui/interactive-tools.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { withEnv } from './helpers/env.ts';
import { createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';
import { StrictListsFake } from './helpers/slack-lists.ts';

const MODEL = 'faux/schedule-parity';
const WORKSPACE = 'TPARITY';
const CHANNEL = 'CPARITY';
const MEMBER = 'UMEMBER';
const MEMBERSHIP = 'membership_parity';
const DUE_AT = Date.UTC(2026, 10, 30, 8, 0);
const STARTED_AT = DUE_AT + 4_321;
const SAVED_THREAD = '1795000000.000100';

const AGENT: CustomAgentConfig = {
  id: 'agent_parity', kind: 'user', revision: 1, name: 'Parity', instructions: 'Report on the work.',
  enabled: true, model: MODEL, skills: [], mcpServers: [], apiConnections: [], repositories: [],
};

/** One plan, with every capability a plan can carry that renders on Node. */
function plan(input: { channelId?: string; threadTs?: string; dm?: boolean; actor?: boolean } = {}): RuntimePlanV2 {
  const channelId = input.channelId ?? CHANNEL;
  const agent = { ...AGENT, skills: [{ name: 'weekly-report', description: 'Write the weekly report.', instructions: 'Write it.', enabled: true }] };
  return compileRuntimePlanV2({
    turn: {
      workspaceId: WORKSPACE, channelId, threadTs: input.threadTs ?? scheduleSignalMessageTs(DUE_AT), eventId: 'E_PARITY',
      text: 'Report on the work.', userId: MEMBER, ...(input.actor === false ? {} : { actorMembershipId: MEMBERSHIP }),
      messageTs: scheduleSignalMessageTs(DUE_AT), source: input.dm ? 'dm_message' : 'app_mention',
      ...(input.dm ? { channelType: 'im' } : {}), contextMode: 'thread',
    },
    assignment: {
      workspaceId: WORKSPACE, channelId, agentId: agent.id, agent, model: MODEL,
      modelAttribution: { source: 'workspace_default', providerId: 'faux', workspaceDefaultRevision: 1 },
    },
    instructions: AGENT.instructions, memoryEpoch: 1, effectiveConnections: [], artifactThreadTs: null,
    webSearch: true,
    imageCapability: { role: 'image', filled: true, acceptsImageInput: true },
    browserCapability: { provider: 'browserbase' },
    websiteLogins: [{
      id: `wl_${'b'.repeat(32)}`, host: 'app.example.com', label: 'Example', level: 'act', method: 'credentials', username: 'ops',
    }],
    connectionAuthorizations: [{
      providerId: 'google', templateAccountId: 'acct_template', allowedCapabilities: ['GET'],
      policy: { kind: 'api', authMode: 'credential', allowedHosts: ['api.example.com'], pathPrefixes: ['/'], headerName: 'Authorization', allowedMethods: ['GET'] },
      accounts: [{ id: 'acct_personal', label: 'Work Google', lifecycle: 'pending' }],
    }],
  } as unknown as Parameters<typeof compileRuntimePlanV2>[0]);
}

function scheduleSignal(attributes: Record<string, string | undefined> = {}, channelId = CHANNEL) {
  const base: Record<string, string | undefined> = {
    routineId: 'routine_parity', occurrenceId: 'rrun_parity', workspaceId: WORKSPACE, conversationId: channelId,
    destinationKind: 'channel', ownerAgentId: AGENT.id, ownerMembershipId: MEMBERSHIP, threadTs: '',
    triggerSource: 'schedule', scheduledFor: String(DUE_AT), actorSlackUserId: MEMBER, startedAt: String(STARTED_AT),
    requesterTimezone: 'Europe/London',
  };
  const merged = { ...base, ...attributes };
  return {
    kind: 'signal' as const, type: 'schedule', body: 'Report on the work.',
    attributes: Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined)) as Record<string, string>,
  };
}

function liveSignal(p: RuntimePlanV2, kind: 'channel' | 'im') {
  return {
    kind: 'signal' as const, type: 'slack.message', tagName: 'slack_message',
    body: serializeCurrentRequestEnvelope('Report on the work.', false, MEMBER, '1795000100.000200', {
      schemaVersion: 2, progressiveStreamingOffered: true,
    }),
    attributes: {
      workspaceId: WORKSPACE, channelId: p.conversation.channelId, threadTs: p.conversation.threadTs, slackUserId: MEMBER,
      eventId: 'E_LIVE', messageTs: '1795000100.000200', turnJobId: 'turn_live', conversationKind: kind,
      requesterText: 'Report on the work.',
    },
  };
}

let probes = 0;
/** What the model sees on the agent's first request: its tools and its system prompt. */
async function render(
  agent: Parameters<typeof init>[0],
  name: string,
  dispatch: { message: unknown; initialData?: unknown },
): Promise<{ tools: string[]; system: string }> {
  const faux = fauxProvider({ models: [{ id: 'schedule-parity' }] });
  const captures: Context[] = [];
  faux.setResponses([(context: Context) => {
    captures.push(context);
    return fauxAssistantMessage('Done.');
  }]);
  const flue = await start({ agents: [{ agent, name }], providers: [faux.provider] });
  try {
    const handle = init(agent, { id: `schedule-parity-${probes += 1}` });
    await handle.read(await handle.dispatch(dispatch as Parameters<typeof handle.dispatch>[0]));
  } finally {
    await flue.stop();
  }
  assert.equal(captures.length, 1, `${name} reached the model`);
  const system = captures[0]!.messages[0] as unknown as { content: string };
  return { tools: getCurrentTools(captures[0]!.messages).map(({ name: tool }) => tool), system: String(system.content) };
}

async function withAgentStores<T>(run: () => Promise<T>): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-schedule-parity-'));
  try {
    return await withEnv({
      TAG_DB_PATH: join(directory, 'state.sqlite'),
      SLACK_STATE_DB_PATH: join(directory, 'state.sqlite'),
      CHICKPEA_CREDENTIAL_KEYRING_PATH: join(directory, 'credential-keyring.json'),
    }, async () => {
      closeNodeStateStores();
      await getConfigStore().createAgent(AGENT);
      return run();
    });
  } finally {
    closeNodeStateStores();
    rmSync(directory, { recursive: true, force: true });
  }
}

const routine = (p: RuntimePlanV2, message: unknown) => render(
  ChickpeaRoutineExecution, ChickpeaRoutineExecution.agentName!, { message, initialData: { runtimePlan: p, requestedModel: MODEL } },
);
const live = (p: RuntimePlanV2, kind: 'channel' | 'im') => render(
  ChickpeaSlack, ChickpeaSlack.agentName!, { message: liveSignal(p, kind), initialData: p },
);

const FAMILIES = Object.entries(SLACK_RUN_FAMILIES) as Array<[SlackRunFamilyName, SlackRunFamily]>;
const familyOf = (tool: string) => FAMILIES.find(([, family]) => (family.tools as readonly string[]).includes(tool));
const SLACK_FAMILY_TOOLS = new Set(FAMILIES.flatMap(([, family]) => family.tools as readonly string[]));

/**
 * How two renders of one plan differ beyond the run table: a live tool no
 * row names, a live tool whose row admits schedules but the run lacks, and
 * a run tool a live turn does not mount.
 */
function parityGaps(liveTools: readonly string[], scheduledTools: readonly string[]) {
  const scheduled = new Set(scheduledTools);
  const liveSet = new Set(liveTools);
  return {
    unclassified: liveTools.filter((tool) => !scheduled.has(tool) && familyOf(tool) === undefined),
    missing: liveTools.filter((tool) => !scheduled.has(tool) &&
      (familyOf(tool)?.[1].origins as readonly string[] | undefined)?.includes('schedule')),
    extra: scheduledTools.filter((tool) => !liveSet.has(tool) && tool !== 'submit_routine_result'),
  };
}

const NO_GAPS = { unclassified: [], missing: [], extra: [] };

test('a scheduled run mounts what a live turn mounts, apart from the run table exceptions', async () => {
  await withAgentStores(async () => {
    for (const [kind, savedThread] of [['channel', undefined], ['channel', SAVED_THREAD], ['im', SAVED_THREAD]] as const) {
      const channelId = kind === 'im' ? 'DPARITY' : CHANNEL;
      const p = plan({ channelId, ...(savedThread ? { threadTs: savedThread } : {}), dm: kind === 'im' });
      const liveRender = await live(p, kind);
      const scheduled = await routine(p, scheduleSignal({
        threadTs: savedThread ?? '', destinationKind: kind === 'im' ? 'direct_thread' : 'channel',
      }, channelId));
      assert.deepEqual(parityGaps(liveRender.tools, scheduled.tools), NO_GAPS, `${kind} ${savedThread ?? 'top level'}`);
      assert.ok(scheduled.tools.includes('submit_routine_result'));
      for (const [name, family] of FAMILIES) {
        if (!(family.origins as readonly string[]).includes('schedule')) {
          assert.ok(family.notScheduled, `${name} says why a scheduled run does not mount it`);
          for (const tool of family.tools) assert.ok(!scheduled.tools.includes(tool), `${tool} stays off a scheduled run`);
        }
      }
    }
  });
});

test('a live tool the run table does not classify fails the parity check', () => {
  const liveTools = ['read', 'read_slack_list', 'create_slack_list_item', 'brand_new_live_tool'];
  const scheduled = ['read', 'read_slack_list', 'submit_routine_result'];
  assert.deepEqual(parityGaps(liveTools, scheduled), { unclassified: ['brand_new_live_tool'], missing: [], extra: [] });
  assert.deepEqual(parityGaps(['read', 'read_slack_list_item'], ['read']).missing, ['read_slack_list_item'],
    'a family the table admits for schedules must mount');
  assert.ok(!SLACK_FAMILY_TOOLS.has('brand_new_live_tool'));
});

test('a scheduled run mounts the Slack read families, declares only the List reads, and gets their guidance', async () => {
  await withAgentStores(async () => {
    const { tools, system } = await routine(plan(), scheduleSignal());
    for (const tool of ['read_slack_list', 'read_slack_list_item', 'read_slack_thread', 'read_slack_channel',
      'lookup_slack_user', 'read_slack_canvas', 'discover_slack_channels']) {
      assert.ok(tools.includes(tool), tool);
    }
    for (const tool of ['create_slack_list_item', 'create_slack_canvas', 'start_slack_group_dm', 'manage_scheduled_work',
      'update_agent_memory', 'inspect_workspace']) {
      assert.ok(!tools.includes(tool), tool);
    }
    const declared = /Native Slack Lists action tools mounted for this turn \(closed set\): (\[[^\n]+?\])\./.exec(system);
    assert.deepEqual(JSON.parse(declared?.[1] ?? 'null'), ['read_slack_list', 'read_slack_list_item']);
    assert.match(system, /Workspace-management tools are not mounted for this turn\./);
    for (const guidance of [SLACK_LISTS_INSTRUCTION, SLACK_READING_INSTRUCTION, SLACK_CANVASES_INSTRUCTION]) {
      assert.ok(system.includes(guidance));
    }
    assert.ok(system.includes(ROUTINE_UNREAD_SOURCE_INSTRUCTION));
  });
});

test('a scheduled run mounts the display and button tools, with the presentation guide, in every destination', async () => {
  await withAgentStores(async () => {
    for (const [kind, savedThread] of [['channel', undefined], ['channel', SAVED_THREAD], ['im', SAVED_THREAD]] as const) {
      const channelId = kind === 'im' ? 'DPARITY' : CHANNEL;
      const p = plan({ channelId, ...(savedThread ? { threadTs: savedThread } : {}), dm: kind === 'im' });
      const { tools, system } = await routine(p, scheduleSignal({
        threadTs: savedThread ?? '', destinationKind: kind === 'im' ? 'direct_thread' : 'channel',
      }, channelId));
      for (const tool of ['present_table', 'present_cards', 'present_chart', 'present_details',
        'ask_user', 'offer_actions', 'request_form', 'update_card']) {
        assert.ok(tools.includes(tool), `${tool} mounts for a ${kind} ${savedThread ?? 'top-level'} schedule`);
      }
      assert.match(system, /Slack presentation\./);
      assert.match(system, /→ ask_user/);
    }
  });
});

test('a scheduled run that asks with buttons still submits its result, and is told to', async () => {
  await withAgentStores(async () => {
    const dispose = instrument({ interceptor: presentationToolPolicyInterceptor, observe: observePresentationToolPolicy, dispose() {} });
    const faux = fauxProvider({ models: [{ id: 'schedule-parity' }] });
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
      fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: 'toolUse' });
    faux.setResponses([
      call('present_cards', { cards: [{ title: 'Spring sale', body: '118% of pace', actions: [{ label: 'Pause it' }] }] }),
      call('ask_user', { question: 'Raise the daily budget to $120?', options: [{ label: 'Raise to $120' }, { label: 'Keep $100' }] }),
      call('submit_routine_result', { outcome: 'succeeded', message: 'Spend reached 92% of the daily budget.' }),
    ]);
    const flue = await start({
      agents: [{ agent: ChickpeaRoutineExecution, name: ChickpeaRoutineExecution.agentName! }], providers: [faux.provider],
    });
    try {
      const handle = init(ChickpeaRoutineExecution, { id: `schedule-parity-${probes += 1}` });
      const outputs = new Map<string, string>();
      const reply = await handle.read(await handle.dispatch({
        message: scheduleSignal(), initialData: { runtimePlan: plan(), requestedModel: MODEL },
      } as Parameters<typeof handle.dispatch>[0]), {
        onEvent: (event) => {
          if (event.type === 'tool-output') outputs.set(event.toolCallId, JSON.stringify(event.output));
          if (event.type === 'tool-output-error') outputs.set(event.toolCallId, `error: ${event.errorText}`);
        },
      });
      const results = [...outputs.values()];
      assert.ok(results.every((output) => !output.startsWith('error')), results.join('\n'));
      assert.ok(results.some((output) => output.includes(SCHEDULED_ASK_USER_ACKNOWLEDGEMENT)), 'ask_user tells the run to finish with its result');
      assert.ok(!results.some((output) => output.includes('End your reply now')));
      assert.equal((reply.data[ROUTINE_RESULT_DATA_NAME] as unknown[]).length, 1, 'the result was submitted after the question');
      const components = routineResultComponents(reply.data);
      assert.equal(components?.interactive?.kind, 'question');
      assert.equal(components?.interactive?.kind === 'question' && components.interactive.question.answerFrom, 'requester');
      assert.deepEqual(components?.display?.map(({ kind }) => kind), ['cards']);
    } finally {
      await flue.stop();
      await dispose();
    }
  });
});

test('a legacy routine, an old envelope and a file delivery check mount no Slack tool', async () => {
  await withAgentStores(async () => {
    const renders: Array<[string, RuntimePlanV2, unknown]> = [
      ['a legacy membership', plan(), scheduleSignal({ ownerMembershipId: 'legacy_membership' })],
      ['a creator fallback with no runs-as member', plan({ actor: false }), scheduleSignal()],
      ['an occurrence admitted before the host sent its start', plan(), scheduleSignal({ startedAt: undefined })],
      ['a schedule signal naming a turn job', plan(), scheduleSignal({ turnJobId: 'turn_forged' })],
      ['a live message delivered to the routine agent', plan(), liveSignal(plan(), 'channel')],
      ['a file delivery check', plan(), {
        ...scheduleSignal(), type: 'slack.file_delivery_check', tagName: 'slack_file_delivery_check',
        attributes: { ...scheduleSignal().attributes, originalType: 'schedule', channelId: CHANNEL, boundThreadTs: '' },
      }],
    ];
    for (const [name, p, message] of renders) {
      const { tools, system } = await routine(p, message);
      assert.deepEqual(tools.filter((tool) => SLACK_FAMILY_TOOLS.has(tool)), [], name);
      assert.doesNotMatch(system, /Native Slack Lists action tools mounted/, name);
      assert.ok(system.includes(ROUTINE_UNREAD_SOURCE_INSTRUCTION), name);
    }
  });
});

function schedulePrincipal(attributes: Record<string, string | undefined> = {}, p = plan()): SlackSchedulePrincipal {
  const principal = resolveSlackRunPrincipal(scheduleSignal(attributes) as DeliveredMessage, p);
  assert.equal(principal?.origin, 'schedule');
  return principal as SlackSchedulePrincipal;
}

test('a scheduled principal is the runs-as member at the saved destination, with no thread and no person', () => {
  const top = schedulePrincipal();
  assert.equal(top.thread, undefined, 'never the due-time stamp');
  assert.equal(top.watermark, scheduleSignalMessageTs(STARTED_AT), 'reads stop at the start, not the due time');
  assert.equal(top.dueTs, scheduleSignalMessageTs(DUE_AT));
  assert.equal(top.runKey, 'occurrence:rrun_parity');
  assert.equal(top.slackUserId, MEMBER);
  assert.equal(top.requesterTimezone, 'Europe/London');
  assert.deepEqual(top.speaker, { kind: 'chickpea_as_agent' });
  assert.equal(top.startedWithoutPerson, true);
  assert.ok(!('turnJobId' in top));
  assert.equal(schedulePrincipal({ threadTs: SAVED_THREAD }).thread, SAVED_THREAD);
  assert.deepEqual(schedulePrincipal({ speakerBotUserId: 'UAPPBOT' }).speaker, { kind: 'own_bot', botUserId: 'UAPPBOT' });
  assert.equal(resolveSlackRunPrincipal(scheduleSignal({ destinationKind: 'direct_thread' }) as DeliveredMessage, plan()), undefined,
    'a DM schedule always has its saved thread');
  // Management sees the member with no typed request, so a change can never apply as if they asked.
  const identity = principalManagementSignal(top);
  assert.deepEqual(identity, {
    origin: 'schedule', agentId: AGENT.id, workspaceId: WORKSPACE, channelId: CHANNEL, threadTs: '',
    conversationKind: 'channel', slackUserId: MEMBER,
  });
  assert.equal(startedWithoutPerson({ origin: slackManagementOrigin(identity) }), true);
});

test('a scheduled run cannot reach a management tool beyond channel discovery', async () => {
  let served = 0;
  const result = await invokeSlackWorkspaceManagementTool({
    signal: principalManagementSignal(schedulePrincipal()),
    identity: { resolveSlackIdentity: async () => { served += 1; return undefined; } },
    service: {} as never,
    name: 'inspect_workspace',
    args: {} as never,
  });
  assert.deepEqual(result, { ok: false, error: { code: 'forbidden', message: 'A scheduled run cannot use this tool.' } });
  assert.equal(served, 0);
});

test('a scheduled run discovers channels as its runs-as member, as a call nobody typed', async () => {
  const actors: Array<{ membershipId: string; origin: Parameters<typeof startedWithoutPerson>[0]['origin'] }> = [];
  const f = await createManagementAdapterFixture('schedule-discovery', {
    discoverSlackChannels: async (actor) => { actors.push(actor); return { channels: [] }; },
  });
  try {
    const workspaceId = f.admin.binding.slackTeamId;
    const principal = schedulePrincipal({ workspaceId, actorSlackUserId: f.admin.binding.slackUserId },
      { ...plan(), conversation: { ...plan().conversation, workspaceId } });
    const result = await invokeSlackWorkspaceManagementTool({
      signal: principalManagementSignal(principal), identity: f.identity, service: f.service,
      name: 'discover_slack_channels', args: {},
    });
    assert.deepEqual(result, { ok: true, result: { channels: [] } });
    assert.deepEqual(actors.map(({ membershipId }) => membershipId), [f.admin.membership.id]);
    assert.equal(startedWithoutPerson(actors[0]!), true);
  } finally {
    f.close();
  }
});

/** A Slack client that answers like Slack: no thread at a ts no message has. */
function readClient() {
  const calls: Array<[string, Record<string, unknown>]> = [];
  return {
    calls,
    conversations: {
      async info(args: Record<string, unknown>) {
        calls.push(['info', args]);
        return { ok: true, channel: { id: args.channel, name: 'reports', is_member: true, context_team_id: WORKSPACE } };
      },
      async history(args: Record<string, unknown>) {
        calls.push(['history', args]);
        return { ok: true, messages: [{ user: MEMBER, ts: '1795000000.000100', text: 'Shipped the export.' }] };
      },
      async replies(args: Record<string, unknown>) {
        calls.push(['replies', args]);
        throw Object.assign(new Error('An API error occurred: thread_not_found'), {
          code: 'slack_webapi_platform_error', data: { ok: false, error: 'thread_not_found' },
        });
      },
      async members() { return { ok: true, members: [MEMBER] }; },
    },
    users: { async info() { return { ok: true, user: { id: MEMBER, team_id: WORKSPACE } }; } },
  };
}

function scheduledReader(principal: SlackSchedulePrincipal, client: ReturnType<typeof readClient>) {
  const authority = turnSlackReadAuthority(plan(), principal, {} as never, {} as never, client as never);
  return new SlackReadingService({
    client: client as never,
    gate: { gated: false, reserve: async () => ({ ok: true }), rateLimited: async () => {} },
    authority: { ...authority, assertActive: async () => {} },
    self: { botUserId: 'UCHICKPEA' },
  });
}

test('a top-level scheduled run has no current thread: reading it is refused before Slack is asked', async () => {
  const principal = schedulePrincipal();
  const client = readClient();
  const reader = scheduledReader(principal, client);
  for (const target of [{ channelId: CHANNEL, ts: principal.dueTs }, { channelId: CHANNEL, ts: '1795000000.000500', threadTs: principal.dueTs }]) {
    await assert.rejects(reader.readThread({ target }), (error: unknown) =>
      error instanceof SlackReadError && error.code === 'no_current_thread');
  }
  assert.equal(client.calls.length, 0, 'nothing was asked of Slack');
  // A real thread in the channel is still the current conversation's, and reads.
  await assert.rejects(reader.readThread({ target: { channelId: CHANNEL, ts: '1795000000.000100' } }), /not found/);
  assert.deepEqual(client.calls.map(([method]) => method), ['info', 'replies']);
});

test("a scheduled run's channel reads stop at the occurrence's start, not its due time", async () => {
  const principal = schedulePrincipal();
  const client = readClient();
  await scheduledReader(principal, client).readChannel({ target: { channelId: CHANNEL }, latest: '2026-12-31' });
  const history = client.calls.find(([method]) => method === 'history');
  assert.equal(history?.[1].latest, scheduleSignalMessageTs(STARTED_AT));
  assert.notEqual(history?.[1].latest, principal.dueTs);
});

test('each scheduled read and List call rechecks the runs-as member, the Agent and the channel grant', async () => {
  const f = await createManagementAdapterFixture('schedule-standing');
  try {
    const agent = await f.config.createAgent({ id: 'agent_standing', name: 'Standing', instructions: 'Help', enabled: true, kind: 'user', skills: [], mcpServers: [], apiConnections: [], repositories: [] });
    const p = { ...plan(), agentId: agent.id, actorMembershipId: f.admin.membership.id,
      conversation: { ...plan().conversation, workspaceId: f.admin.binding.slackTeamId } };
    const principal = resolveSlackRunPrincipal(scheduleSignal({
      ownerAgentId: agent.id, ownerMembershipId: f.admin.membership.id, workspaceId: f.admin.binding.slackTeamId,
      actorSlackUserId: f.admin.binding.slackUserId,
    }) as DeliveredMessage, p);
    assert.equal(principal?.origin, 'schedule');
    const grant = { workspaceId: f.admin.binding.slackTeamId, channelId: CHANNEL, agentId: agent.id, createdByMembershipId: f.admin.membership.id, channelLabel: 'reports', status: 'active' as const };
    await f.config.putAgentChannelGrant(grant, 0);
    const lists = () => assertSlackListsAccess(p, principalManagementSignal(principal!), f.config, f.identity);
    const ports = turnSlackReadAuthority(p, principal!, f.config, f.identity, readClient() as never);
    const read = () => authorizeSlackRead(ports, CHANNEL);
    await lists();
    await read();

    await f.config.deleteAgentChannelGrant(grant.workspaceId, CHANNEL, agent.id);
    await assert.rejects(lists(), /access to this channel/);
    await assert.rejects(read(), (error: unknown) => error instanceof SlackReadError && error.code === 'agent_unavailable');
    await f.config.putAgentChannelGrant(grant, 0);
    await read();

    await f.config.updateAgent(agent.id, { enabled: false }, (await f.config.getAgent(agent.id)).revision);
    await assert.rejects(lists(), /no longer available/);
    await assert.rejects(read(), (error: unknown) => error instanceof SlackReadError && error.code === 'agent_unavailable');
    await f.config.updateAgent(agent.id, { enabled: true }, (await f.config.getAgent(agent.id)).revision);
    await read();

    await f.identity.setMembershipAccessOverlay({ membershipId: f.admin.membership.id, organizationId: f.admin.membership.organizationId, accessStatus: 'suspended' });
    await assert.rejects(lists(), /active Chickpea access/);
    await assert.rejects(read(), (error: unknown) => error instanceof SlackReadError && error.code === 'requester_unavailable');
  } finally {
    f.close();
  }
});

const LIST_IN_REQUEST = `https://acme.slack.com/lists/${WORKSPACE}/FREVIEWS`;
const UNNAMED_LIST = `https://acme.slack.com/lists/${WORKSPACE}/FELSEWHERE`;

/** One occurrence through the real executor, its saved task written without the List link the person typed. */
async function dispatchedOccurrence(): Promise<{ message: RoutineAgentDispatchEnvelopeV2['message']; initialData: unknown }> {
  const store = new SqliteRoutineStore(':memory:', () => DUE_AT);
  try {
    await store.save({
      actorId: MEMBER, actorClass: 'member', workspaceId: WORKSPACE, channelId: CHANNEL,
      draft: {
        action: 'create', routineId: 'routine_reviews', nextRunAt: DUE_AT, projectedDailyStarts: 1,
        reservations: [{ windowStart: DUE_AT, count: 1 }],
        definition: {
          name: 'Reviews due', description: '', taskText: 'Every morning, report which reviews in the review List are due.',
          triggerKind: 'schedule', scheduleInput: '0 8 * * *',
          scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 8 * * *' }),
          timezone: 'Europe/London', outputPolicy: 'post', authorityMode: 'live_channel_v1',
        },
      },
      provenance: {
        sourceKind: 'slack_request', requestText: `Every morning tell me which reviews are due in ${LIST_IN_REQUEST}`,
        eventId: 'Ev_reviews', messageTs: '1794990000.000100', threadTs: '1794990000.000100', authoritySource: 'current_request',
      },
      idempotencyKey: 'create:reviews',
    });
    const run = await store.createOccurrence({
      runId: 'rrun_reviews', idempotencyKey: 'run:reviews', routineId: 'routine_reviews', routineVersion: 1,
      scheduledFor: DUE_AT, triggerSource: 'schedule', queuedAt: DUE_AT, deadlineAt: DUE_AT + 60_000,
    });
    const attempt = await store.startAdmissionAttempt({ occurrenceId: run.id, owner: 'heartbeat', invokeStartedAt: DUE_AT, leaseUntil: DUE_AT + 30_000 });
    const client = new WebClient('xoxb-test', {
      slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 },
      fetch: async () => Response.json({ ok: true, messages: [], channel: CHANNEL, ts: '1795000200.000100' }),
    });
    const dispatches: Array<{ message: RoutineAgentDispatchEnvelopeV2['message']; initialData: unknown }> = [];
    const receipt: DispatchReceipt = { submissionId: 'submission_reviews', acceptedAt: new Date(DUE_AT).toISOString(), uid: 'uid_reviews' };
    const handle: AgentInstanceHandle = {
      id: 'routineagent_reviews',
      async dispatch(request) {
        dispatches.push(request as (typeof dispatches)[number]);
        return receipt;
      },
      async read() {
        return { submissionId: receipt.submissionId, uid: receipt.uid, text: '',
          data: { [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'no_op', message: '' }] } };
      },
      async abort() {},
    };
    const config = {
      workspaceId: WORKSPACE, channelId: CHANNEL, agentId: AGENT.id, agent: AGENT, model: 'anthropic/claude-sonnet-4-6',
      provider: 'anthropic', instructions: AGENT.instructions, modelAttribution: { source: 'pinned', providerId: 'anthropic' },
    } as unknown as EffectiveSlackConfig;
    const outcome = await executeRoutineOccurrence(
      { env: {}, store, occurrenceId: run.id, attempt: attempt.attempt },
      {
        now: () => STARTED_AT,
        usageRecordingEnabled: false,
        resolveCredential: async () => null,
        resolveAccess: async (_run: RoutineRun, saved: RoutineDefinition) => ({
          config: { ...config, workspaceId: saved.workspaceId, channelId: saved.channelId },
          accessHash: 'a'.repeat(64), botToken: 'xoxb-test', botUserId: 'UBOT', client,
          speaker: { kind: 'own_bot', botUserId: 'UAPPBOT' },
          actorMembershipId: MEMBERSHIP, actorSlackUserId: MEMBER,
        }),
        resolveModel: async () => ({ model: config.model }),
        codingWorkspaceConfigured: async () => false,
        preparePrompt: (occurrence, saved, access, env) => prepareRoutinePrompt(occurrence, saved, access, env, client, {
          contextStore: { listSlackPublicContext: () => [], listRecentSlackPublicContext: () => [] },
          prepareMemory: async () => ({
            conversationKey: 'routine-context', memoryEpoch: 1, selection: { entries: [] },
            footerItems: [], visibilityBarrierAt: null, ownerBound: true,
            validateLease: async () => true, confirmInjection: async () => true,
          }),
        }),
        handle,
      },
    );
    assert.equal(outcome, 'completed');
    assert.equal(dispatches.length, 1);
    return dispatches[0]!;
  } finally {
    store.close();
  }
}

test('a List link only in the request the person typed is admitted; a write to a List no source names is refused', async (t) => {
  const { message, initialData } = await dispatchedOccurrence();
  assert.equal(message.attributes.admittedListIds, '["FREVIEWS"]');
  assert.equal(message.attributes.startedAt, String(STARTED_AT));
  assert.equal(message.attributes.speakerBotUserId, 'UAPPBOT');
  assert.equal(message.attributes.requesterTimezone, 'Europe/London');
  assert.ok(!('turnJobId' in message.attributes));
  const runtimePlan = parseRoutineExecutionInitialData(initialData).runtimePlan;
  const principal = resolveSlackRunPrincipal(message as DeliveredMessage, runtimePlan);
  assert.equal(principal?.origin, 'schedule');
  assert.deepEqual(principal?.admittedListIds, ['FREVIEWS']);
  assert.deepEqual(principal?.origin === 'schedule' && principal.speaker, { kind: 'own_bot', botUserId: 'UAPPBOT' });

  // The admitted set gates List writes, which scheduled runs mount in a later change; Slack's access
  // decides reads. Over a Slack fake that refuses what Slack refuses, a write to a List no source
  // names is refused before Slack is asked.
  const settings = new SqliteSettingsStore(':memory:');
  t.after(() => settings.close());
  const fake = new StrictListsFake();
  const tools = createSlackListTools(async () => new SlackListsService({
    workspaceId: WORKSPACE, call: fake.call, ledger: new ListWriteLedger(settings, WORKSPACE, principal!.runKey),
    admittedListIds: principal!.admittedListIds ?? [], timezone: principal!.requesterTimezone,
  })) as unknown as Array<{ name: string; run(input: { data: object; toolCallId: string }): Promise<string> }>;
  const create = tools.find(({ name }) => name === 'create_slack_list_item')!;
  const refused = JSON.parse(await create.run({ data: { listUrl: UNNAMED_LIST, title: 'Review the export' }, toolCallId: 'call_unnamed' }));
  assert.equal(refused.code, 'list_reference_required', JSON.stringify(refused));
  assert.equal(fake.calls.length, 0, 'nothing was asked of Slack');
});

test('a scheduled run told no List was admitted asks for a link instead of guessing one', async () => {
  await withAgentStores(async () => {
    const none = await routine(plan(), scheduleSignal());
    assert.ok(none.system.includes(SLACK_LISTS_NO_REFERENCE_CONTEXT));
    const admitted = await routine(plan(), scheduleSignal({ admittedListIds: '["FREVIEWS"]' }));
    assert.ok(!admitted.system.includes(SLACK_LISTS_NO_REFERENCE_CONTEXT));
    assert.ok(admitted.tools.includes('read_slack_list'));
  });
});
