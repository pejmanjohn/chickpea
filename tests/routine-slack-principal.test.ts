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
import { init, instrument, type DeliveredMessage } from '@flue/runtime';
import { start } from '@flue/runtime/node';

import { ChickpeaRoutineExecution, ROUTINE_RESULT_DATA_NAME } from '../src/agents/routine-execution.ts';
import { ROUTINE_UNREAD_SOURCE_INSTRUCTION } from '../src/agents/routine-result.ts';
import { compileRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import {
  SCHEDULED_NAMED_PEOPLE_INSTRUCTION,
  SLACK_RUN_FAMILIES,
  type SlackRunFamily,
  type SlackRunFamilyName,
} from '../src/agents/slack-run-capabilities.ts';
import { ChickpeaSlack } from '../src/agents/slack-thread.ts';
import { closeNodeStateStores, getConfigStore } from '../src/config/state-backend.ts';
import { createChickpeaAgent } from '../src/config/seed.ts';
import type { CustomAgentConfig } from '../src/config/types.ts';
import { startedWithoutPerson, slackManagementOrigin } from '../src/management/service.ts';
import { invokeSlackWorkspaceManagementTool, slackManagementRoutingInstruction } from '../src/management/slack-tools.ts';
import { promptSlackThreadAgent } from '../src/slack/flue-dispatch.ts';
import { noteAgentAuthoringActivation } from '../src/management/workspace-change-tools.ts';
import { fileCheckRequests } from './helpers/file-check-requests.ts';
import { memoryToolPolicyInterceptor, observeMemoryToolPolicy, serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import { scheduleSignalMessageTs } from '../src/routines/schedule-signal.ts';
import { placeRoutineResultComponents, routineResultComponents } from '../src/routines/post-components.ts';
import { SLACK_CANVASES_INSTRUCTION } from '../src/slack/canvases/tools.ts';
import { SLACK_CREATE_CHANNEL_INSTRUCTION } from '../src/slack/channel-creation/tools.ts';
import { SLACK_GROUP_DM_INSTRUCTION } from '../src/slack/group-dm/tools.ts';
import {
  createSlackListTools,
  assertSlackListsAccess,
  SLACK_LIST_TOOL_NAMES,
  SLACK_LISTS_INSTRUCTION,
  SLACK_LISTS_NO_REFERENCE_CONTEXT,
} from '../src/slack/lists/tools.ts';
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
import { SLACK_TABLE_PRESENTATION_DATA_NAME } from '../src/slack/table-presentation.ts';
import { SLACK_SCHEDULED_SURFACE_DATA_NAME } from '../src/slack/ui/interactive-tools.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { withEnv } from './helpers/env.ts';
import { createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';
import { StrictListsFake, TASK_COLUMNS } from './helpers/slack-lists.ts';
import {
  runScheduledOccurrence,
  saveScheduledRoutine,
  SCHEDULED_DUE_AT,
  SCHEDULED_STARTED_AT,
  scheduledOccurrence,
  slackEdit,
  slackRequest,
} from './helpers/scheduled-occurrence.ts';
import { SqliteRoutineStore } from '../src/routines/store.ts';
import { uiResponseEventId } from '../src/slack/requester-text-source.ts';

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
function plan(input: { chickpea?: boolean; channelId?: string; threadTs?: string; dm?: boolean; actor?: boolean; without?: string[] } = {}): RuntimePlanV2 {
  const channelId = input.channelId ?? CHANNEL;
  const agent = { ...(input.chickpea ? createChickpeaAgent() : AGENT), ...(input.without && !input.without.includes('repositories')
    ? { repositories: [{ id: 'repo_1', fullName: 'acme/app', installationId: 1, accountLogin: 'acme', enabled: true }] } : {}), skills: [{ name: 'weekly-report', description: 'Write the weekly report.', instructions: 'Write it.', enabled: true }] };
  const parts = {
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
    ...(input.without ? { codingWorkspace: true } : {}),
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
  };
  return compileRuntimePlanV2(Object.fromEntries(Object.entries(parts)
    .filter(([name]) => !input.without?.includes(name))) as unknown as Parameters<typeof compileRuntimePlanV2>[0]);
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
    kind: 'signal' as const, type: 'schedule' as const, body: 'Report on the work.',
    attributes: Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined)) as Record<string, string>,
  };
}

function liveSignal(p: RuntimePlanV2, kind: 'channel' | 'im') {
  return {
    kind: 'signal' as const, type: 'slack.message' as const, tagName: 'slack_message' as const,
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

test('the work board tools mount only on a live Channel turn, and only with CHICKPEA_BOARD_ENABLED=1', async () => {
  const BOARD = ['create_board_task', 'list_board_tasks'];
  await withAgentStores(async () => {
    const channel = plan();
    const dm = plan({ channelId: 'DPARITY', threadTs: SAVED_THREAD, dm: true });
    const off = await live(channel, 'channel');
    assert.deepEqual(BOARD.filter((tool) => off.tools.includes(tool)), [], 'off by default: the tool list is unchanged');
    await withEnv({ CHICKPEA_BOARD_ENABLED: '1' }, async () => {
      const on = await live(channel, 'channel');
      assert.deepEqual(BOARD.filter((tool) => on.tools.includes(tool)), BOARD);
      assert.deepEqual(on.tools.filter((tool) => !off.tools.includes(tool)).sort(), [...BOARD].sort(), 'and nothing else changes');
      const inDm = await live(dm, 'im');
      assert.deepEqual(BOARD.filter((tool) => inDm.tools.includes(tool)), [], 'never in a DM');
      const scheduled = await routine(channel, scheduleSignal());
      assert.deepEqual(BOARD.filter((tool) => scheduled.tools.includes(tool)), [], 'never on a scheduled run');
      assert.deepEqual(parityGaps(on.tools, scheduled.tools), NO_GAPS, 'the run table names them');
    });
  });
});

test('a live tool the run table does not classify fails the parity check', () => {
  const liveTools = ['read', 'read_slack_list', 'manage_scheduled_work', 'brand_new_live_tool'];
  const scheduled = ['read', 'read_slack_list', 'submit_routine_result'];
  assert.deepEqual(parityGaps(liveTools, scheduled), { unclassified: ['brand_new_live_tool'], missing: [], extra: [] });
  assert.deepEqual(parityGaps(['read', 'read_slack_list_item'], ['read']).missing, ['read_slack_list_item'],
    'a family the table admits for schedules must mount');
  assert.ok(!SLACK_FAMILY_TOOLS.has('brand_new_live_tool'));
});

test('a scheduled run mounts the Slack read and write families, the inspect tools and memory saves, declares every Lists tool, and gets their guidance', async () => {
  await withAgentStores(async () => {
    const { tools, system } = await routine(plan(), scheduleSignal());
    for (const tool of ['read_slack_list', 'read_slack_list_item', 'read_slack_thread', 'read_slack_channel',
      'lookup_slack_user', 'read_slack_canvas', 'discover_slack_channels', 'create_slack_list_item', 'update_slack_list_item',
      'create_slack_task_list', 'share_slack_list', 'create_slack_canvas', 'update_slack_canvas', 'start_slack_group_dm',
      'create_slack_channel', 'inspect_workspace', 'inspect_memory', 'inspect_routines', 'update_agent_memory']) {
      assert.ok(tools.includes(tool), tool);
    }
    for (const tool of ['manage_scheduled_work', 'propose_workspace_changes', 'apply_workspace_changes', 'prepare_connector_setup',
      'save_connection_key', 'get_operation', 'inspect_connection', 'export_workspace_recipe', 'preview_workspace_recipe']) {
      assert.ok(!tools.includes(tool), tool);
    }
    const declared = /Native Slack Lists action tools mounted for this turn \(closed set\): (\[[^\n]+?\])\./.exec(system);
    assert.deepEqual(JSON.parse(declared?.[1] ?? 'null'), [...SLACK_LIST_TOOL_NAMES]);
    assert.match(system, /Workspace-management tools are also mounted/);
    assert.ok(system.includes(slackManagementRoutingInstruction(AGENT.id)), 'the inspect tools need its Agent ID');
    for (const guidance of [SLACK_LISTS_INSTRUCTION, SLACK_READING_INSTRUCTION, SLACK_CANVASES_INSTRUCTION,
      SLACK_GROUP_DM_INSTRUCTION, SLACK_CREATE_CHANNEL_INSTRUCTION, SCHEDULED_NAMED_PEOPLE_INSTRUCTION]) {
      assert.ok(system.includes(guidance), guidance);
    }
    assert.equal(system.split(SCHEDULED_NAMED_PEOPLE_INSTRUCTION).length, 2, 'the scheduled people rule is said once');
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

const eventRun = (p: RuntimePlanV2, message: unknown, event = true) => render(
  ChickpeaRoutineExecution, ChickpeaRoutineExecution.agentName!,
  { message, initialData: { runtimePlan: p, requestedModel: MODEL, ...(event ? { events: 1 } : {}) } },
);
const EVENT_SIGNAL = () => scheduleSignal({ triggerSource: 'event' });
/** A plan compiled with what an event run may have, and `grants` it may not. */
const eventPlan = (...grants: string[]) => plan({ without: ['imageCapability', 'browserCapability', 'websiteLogins', 'codingWorkspace', 'repositories']
  .filter((name) => !grants.includes(name)) });

test('an event run mounts the web, display components and its own shell, and nothing that reads Slack, remembers or attaches', async () => {
  await withAgentStores(async () => {
    const { tools, system } = await eventRun(eventPlan(), EVENT_SIGNAL());
    // The exact list: a tool that joins it reaches text strangers wrote.
    assert.deepEqual([...tools].sort(), ['activate_skill', 'bash', 'edit', 'glob', 'grep', 'present_cards', 'present_chart',
      'present_details', 'present_table', 'read', 'read_web_page', 'submit_routine_result', 'task', 'web_search', 'write'].sort());
    for (const guidance of [SLACK_LISTS_INSTRUCTION, SLACK_READING_INSTRUCTION, SLACK_CANVASES_INSTRUCTION]) {
      assert.ok(!system.includes(guidance), 'and is told of no Slack tool it lacks');
    }
  });
});

test('a plan that gives an event run a browser, logins, images, code or repositories never renders', async () => {
  const { parseRoutineExecutionInitialData } = await import('../src/agents/routine-execution-data.ts');
  const parse = (runtimePlan: RuntimePlanV2, event: boolean) =>
    parseRoutineExecutionInitialData({ runtimePlan, requestedModel: MODEL, ...(event ? { events: 1 } : {}) });
  assert.equal(parse(eventPlan(), true).events, 1);
  for (const grants of [['browserCapability'], ['codingWorkspace'], ['imageCapability'], ['repositories']]) {
    const granted = eventPlan(...grants);
    assert.throws(() => parse(granted, true), /cannot use what its plan grants/, grants.join());
    assert.equal(parse(granted, false).events, undefined, `a schedule keeps its ${grants.join()}`);
  }
});

test('a run whose data and signal disagree on what started it reaches no model', async () => {
  await withAgentStores(async () => {
    await assert.rejects(eventRun(eventPlan(), EVENT_SIGNAL(), false), 'an event signal without the narrowing');
    await assert.rejects(eventRun(eventPlan(), scheduleSignal(), true), 'a schedule signal with it');
  });
});

/** One model step that calls each tool, in one batch. */
const toolCalls = (...calls: Array<[string, Parameters<typeof fauxToolCall>[1]]>) =>
  fauxAssistantMessage(calls.map(([name, args]) => fauxToolCall(name, args)), { stopReason: 'toolUse' });

/** A scheduled run on the real runtime and presentation policy, its model scripted: its reply, and each tool's output. */
async function scheduledRun(responses: Parameters<ReturnType<typeof fauxProvider>['setResponses']>[0]) {
  const dispose = instrument({ interceptor: presentationToolPolicyInterceptor, observe: observePresentationToolPolicy, dispose() {} });
  const faux = fauxProvider({ models: [{ id: 'schedule-parity' }] });
  faux.setResponses(responses);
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
    return { reply, results };
  } finally {
    await flue.stop();
    await dispose();
  }
}

for (const kind of ['Chickpea DM', 'Agent in a Channel', 'attachment context', 'web chat', 'schedule'] as const) {
  test(`unchecked shell work keeps the model request stable for ${kind}`, async () => withAgentStores(async () => {
    if (kind === 'Chickpea DM') await getConfigStore().ensureWorkspaceInstallation({
      workspaceId: WORKSPACE, transportMode: 'direct', teamId: WORKSPACE, appId: 'APARITY', botUserId: 'UBOT',
    });
    const scheduled = kind === 'schedule';
    const dm = kind === 'Chickpea DM' || kind === 'web chat';
    const channelId = kind === 'web chat' ? 'Dweb_abcdefghijklmnop' : dm ? 'DPARITY' : CHANNEL;
    const p = plan({ dm, chickpea: kind === 'Chickpea DM', channelId });
    const live = liveSignal(p, dm ? 'im' : 'channel');
    if (kind === 'attachment context') Object.assign(live.attributes, {
      attachmentIntakeStatus: 'invalid_metadata', attachmentCount: '1',
    });
    const message = scheduled ? {
      ...scheduleSignal(),
      body: serializeCurrentRequestEnvelope('Report on the work.', false, MEMBER, scheduleSignalMessageTs(DUE_AT)),
    } : live;
    const agent = scheduled ? ChickpeaRoutineExecution : ChickpeaSlack;
    const requests = fileCheckRequests();
    const denied: string[] = [];
    const dispose = instrument({
      interceptor: (operation, context, next) => memoryToolPolicyInterceptor(operation, context,
        () => presentationToolPolicyInterceptor(operation, context, next)),
      observe(event, context) {
        observeMemoryToolPolicy(event, context);
        observePresentationToolPolicy(event, context);
        requests.observe(event);
        noteAgentAuthoringActivation(event);
        if (event.type === 'tool' && event.isError) denied.push(event.toolName);
      },
      dispose() {},
    });
    const faux = fauxProvider({ models: [{ id: 'schedule-parity' }] });
    const answer = 'The command printed finished.';
    const reply = (message: string) => scheduled
      ? toolCalls(['submit_routine_result', { outcome: 'succeeded', message }]) : fauxAssistantMessage(message);
    faux.setResponses([
      toolCalls(['bash', { command: 'printf finished' }]), reply('Draft.'),
      toolCalls(['complete_file_delivery', { files: [] }]),
      ...(kind === 'Chickpea DM' ? [toolCalls(
        ['inspect_workspace', {}], ['manage_scheduled_work', { action: 'run' }],
        ['activate_skill', { name: 'agent-authoring' }], ['task', { agent: 'other', prompt: 'Continue.' }],
      )] : []),
      reply(answer),
    ]);
    const flue = await start({ agents: [{ agent, name: agent.agentName! }], providers: [faux.provider] });
    try {
      const id = `file-check-${probes += 1}`;
      const handle = init(agent, { id });
      if (message.type === 'schedule') {
        const result = await handle.read(await handle.dispatch({
          message, initialData: { runtimePlan: p, requestedModel: MODEL },
        }));
        assert.deepEqual(result.data[ROUTINE_RESULT_DATA_NAME], [{ outcome: 'succeeded', message: answer }]);
      } else {
        const result = await promptSlackThreadAgent({
          handle, message: message.body, turnId: message.attributes.turnJobId, conversationKey: id, requestedModel: MODEL,
          state: {
            prepare: () => ({ schemaVersion: 2, agentName: 'chickpea-slack-v2', instanceId: id, uid: null,
              initialData: p, idempotencyKey: id, message }),
            recordReceipt: receipt => receipt,
            recordSettlement: settlement => settlement,
            reconcileExistingInstance: () => assert.fail('Unexpected existing instance'),
            markRecoveryRequired: () => assert.fail('Unexpected recovery'),
          },
        });
        assert.equal(result.text, answer);
      }
      requests.assertStable();
      assert.deepEqual(denied, kind === 'Chickpea DM'
        ? ['inspect_workspace', 'manage_scheduled_work', 'activate_skill', 'task'] : []);
    } finally {
      await flue.stop();
      await dispose();
    }
  }));
}

test('a scheduled run that asks with buttons still submits its result, and is told to', async () => {
  await withAgentStores(async () => {
    const { reply, results } = await scheduledRun([
      toolCalls(['present_cards', { cards: [{ title: 'Spring sale', body: '118% of pace', actions: [{ label: 'Pause it' }] }] }]),
      toolCalls(['ask_user', { question: 'Raise the daily budget to $120?', options: [{ label: 'Raise to $120' }, { label: 'Keep $100' }] }]),
      toolCalls(['submit_routine_result', { outcome: 'succeeded', message: 'Spend reached 92% of the daily budget.' }]),
    ]);
    const asked = results.find((output) => output.includes('Question recorded, as buttons under post 1.'));
    assert.ok(asked?.includes('Finish by calling submit_routine_result.'), 'ask_user tells the run to finish with its result');
    assert.ok(!asked?.includes('now'), 'and not to stop before another post has its own');
    assert.ok(!results.some((output) => output.includes('End your reply now')));
    assert.equal((reply.data[ROUTINE_RESULT_DATA_NAME] as unknown[]).length, 1, 'the result was submitted after the question');
    const components = routineResultComponents(reply.data);
    assert.equal(components?.interactive?.kind, 'question');
    assert.equal(components?.interactive?.kind === 'question' && components.interactive.question.answerFrom, 'requester');
    assert.deepEqual(components?.display?.map(({ kind }) => kind), ['cards']);
  });
});

const ignore = (post?: number) => ({ actions: [{ label: `Ignore ${post ?? 1}` }], ...(post ? { post } : {}) });
const errorsTable = (caption: string, post?: number) => ({
  caption, presentation: 'static', columns: [{ header: 'Page' }, { header: 'Errors', type: 'number' }],
  rows: [['Cart', 61], ['Search', 22], ['Home', 9], ['Login', 8], ['Help', 6], ['Blog', 4], ['Docs', 3]],
  ...(post ? { post } : {}),
});

test("a scheduled run's posts each keep their buttons and table, called in one batch or in later model turns", async () => {
  await withAgentStores(async () => {
    const { reply } = await scheduledRun([
      toolCalls(['offer_actions', ignore()], ['offer_actions', ignore(2)]),
      toolCalls(
        ['present_table', errorsTable('Errors for finding 1')],
        ['present_table', errorsTable('Errors for finding 3', 3)],
        ['offer_actions', ignore(3)],
      ),
      toolCalls(['submit_routine_result', { outcome: 'succeeded', message: 'Finding 1.', moreMessages: ['Finding 2.', 'Finding 3.'] }]),
    ]);
    const placed = placeRoutineResultComponents(reply.data, [1, 2, 3]);
    assert.deepEqual([placed.components, ...placed.moreComponents ?? []].map((components) => [
      components?.interactive?.kind === 'actions' ? components.interactive.actions.actions.map(({ label }) => label) : undefined,
      components?.table?.caption,
    ]), [
      [['Ignore 1'], 'Errors for finding 1'],
      [['Ignore 2'], undefined],
      [['Ignore 3'], 'Errors for finding 3'],
    ]);
  });
});

test('a one-post scheduled run writes its buttons and table as it did before posts were named', async () => {
  await withAgentStores(async () => {
    const { reply } = await scheduledRun([
      toolCalls(['offer_actions', ignore()]),
      toolCalls(['present_table', errorsTable('Errors by page')]),
      toolCalls(['submit_routine_result', { outcome: 'succeeded', message: 'Checkout errors doubled.' }]),
    ]);
    assert.equal(JSON.stringify(reply.data[SLACK_SCHEDULED_SURFACE_DATA_NAME]), '[{"kind":"actions","actions":{"actions":[{"label":"Ignore 1"}]}}]');
    assert.equal(JSON.stringify(reply.data[SLACK_TABLE_PRESENTATION_DATA_NAME]), '[{"caption":"Errors by page","presentation":"static",' +
      '"columns":[{"header":"Page"},{"header":"Errors","type":"number"}],' +
      '"rows":[["Cart",61],["Search",22],["Home",9],["Login",8],["Help",6],["Blog",4],["Docs",3]]}]');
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

test('a scheduled run cannot reach a management tool beyond its reads and memory saves', async () => {
  let served = 0;
  const result = await invokeSlackWorkspaceManagementTool({
    signal: principalManagementSignal(schedulePrincipal()),
    identity: { resolveSlackIdentity: async () => { served += 1; return undefined; } },
    service: {} as never,
    name: 'propose_workspace_changes',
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
const REVIEWS_TASK = 'Every morning, report which reviews in the review List are due.';
const REVIEWS_REQUEST = slackRequest(`Every morning tell me which reviews are due in ${LIST_IN_REQUEST}`);

type ListTool = { name: string; run(input: { data: object; toolCallId: string }): Promise<string> };

/** The Lists tools of a scheduled run, over a Slack fake that refuses what Slack refuses. */
function scheduledListTools(principal: SlackSchedulePrincipal, settings: SqliteSettingsStore, fake: StrictListsFake) {
  const tools = createSlackListTools(async () => new SlackListsService({
    workspaceId: principal.workspaceId, call: fake.call, ledger: new ListWriteLedger(settings, principal.workspaceId, principal.runKey),
    admittedListIds: principal.admittedListIds ?? [], timezone: principal.requesterTimezone,
  })) as unknown as ListTool[];
  return (name: string) => tools.find((tool) => tool.name === name)!;
}

function reviewsList(): StrictListsFake {
  const fake = new StrictListsFake(WORKSPACE);
  fake.lists.set('FREVIEWS', { name: 'Reviews', columns: structuredClone(TASK_COLUMNS), items: [] });
  return fake;
}

test('a List link only in the request the person typed is admitted; a write to a List no source names is refused', async (t) => {
  const { message, principal } = await scheduledOccurrence({
    taskText: REVIEWS_TASK, provenance: REVIEWS_REQUEST, speaker: { kind: 'own_bot', botUserId: 'UAPPBOT' },
  });
  assert.equal(message.attributes.admittedListIds, '["FREVIEWS"]');
  assert.equal(message.attributes.startedAt, String(SCHEDULED_STARTED_AT));
  assert.equal(message.attributes.speakerBotUserId, 'UAPPBOT');
  assert.equal(message.attributes.requesterTimezone, 'Europe/London');
  assert.ok(!('turnJobId' in message.attributes));
  assert.deepEqual(principal.admittedListIds, ['FREVIEWS']);
  assert.deepEqual(principal.speaker, { kind: 'own_bot', botUserId: 'UAPPBOT' });

  const settings = new SqliteSettingsStore(':memory:');
  t.after(() => settings.close());
  const fake = reviewsList();
  const refused = JSON.parse(await scheduledListTools(principal, settings, fake)('create_slack_list_item')
    .run({ data: { listUrl: UNNAMED_LIST, title: 'Review the export' }, toolCallId: 'call_unnamed' }));
  assert.equal(refused.code, 'list_reference_required', JSON.stringify(refused));
  assert.equal(fake.calls.length, 0, 'nothing was asked of Slack');
});

test("a List link only in a click's stored request, whose text the host wrote, is not admitted", async () => {
  const { message, principal } = await scheduledOccurrence({
    taskText: REVIEWS_TASK, provenance: slackRequest(`Pressed "Track the due reviews in ${LIST_IN_REQUEST}"`, uiResponseEventId('surface_reviews')),
  });
  assert.equal(message.attributes.admittedListIds, undefined);
  assert.equal(principal.admittedListIds, undefined);
});

test('a scheduled run writes a row to an admitted List, in a ledger of its occurrence', async (t) => {
  const { principal } = await scheduledOccurrence({ taskText: REVIEWS_TASK, provenance: REVIEWS_REQUEST });
  assert.equal(principal.runKey, 'occurrence:rrun_scheduled');
  const settings = new SqliteSettingsStore(':memory:');
  t.after(() => settings.close());
  const fake = reviewsList();
  const created = JSON.parse(await scheduledListTools(principal, settings, fake)('create_slack_list_item')
    .run({ data: { listUrl: LIST_IN_REQUEST, title: 'Review the export' }, toolCallId: 'call_review' }));
  assert.equal(created.status, 'confirmed', JSON.stringify(created));
  assert.equal(fake.lists.get('FREVIEWS')?.items.length, 1);
  const ledger = JSON.parse(String(await settings.getSetting('slack_lists.writes.v1:occurrence:rrun_scheduled')));
  assert.deepEqual(ledger.entries.map(({ status }: { status: string }) => status), ['confirmed']);
});

test("a crashed attempt's unresolved List write blocks the occurrence's retry, reworded or not", async (t) => {
  const { principal } = await scheduledOccurrence({ taskText: REVIEWS_TASK, provenance: REVIEWS_REQUEST });
  const settings = new SqliteSettingsStore(':memory:');
  t.after(() => settings.close());
  // The first attempt reserved its write and stopped before Slack answered.
  const crashed = new ListWriteLedger(settings, principal.workspaceId, principal.runKey);
  assert.equal((await crashed.reserve('call_first', 'slackLists.items.create', { list_id: 'FREVIEWS', title: 'Review the export' })).reserved, true);
  const fake = reviewsList();
  const retry = JSON.parse(await scheduledListTools(principal, settings, fake)('create_slack_list_item')
    .run({ data: { listUrl: LIST_IN_REQUEST, title: 'Please review the export' }, toolCallId: 'call_retry' }));
  assert.notEqual(retry.status, 'confirmed', JSON.stringify(retry));
  assert.deepEqual(fake.calls.filter(({ method }) => method === 'slackLists.items.create'), [], 'no second row was written');
});

test('after a take-over, the previous member\'s typed request admits no List and names nobody until the new member saves', async () => {
  const task = `${REVIEWS_TASK} Start a group DM with <@U0SAM> about any that are overdue.`;
  const request = slackRequest(`Every morning check ${LIST_IN_REQUEST} and loop in <@U0SAM> on overdue ones`);
  const own = await scheduledOccurrence({ taskText: task, provenance: request });
  assert.deepEqual(own.principal.admittedListIds, ['FREVIEWS']);
  assert.deepEqual(own.principal.namedPeople, ['U0SAM']);

  const newMember = { actorMembershipId: 'membership_new', actorSlackUserId: 'UNEWMEMBER', actorUserId: 'user_new' };
  const takenOver = await scheduledOccurrence({ taskText: task, provenance: request, runsAs: newMember });
  assert.equal(takenOver.principal.slackUserId, 'UNEWMEMBER');
  assert.equal(takenOver.message.attributes.admittedListIds, undefined, 'the old request admits no List');
  assert.equal(takenOver.principal.namedPeople, undefined, 'nobody is named');

  const savedByNewMember = await scheduledOccurrence({ taskText: task, provenance: request, runsAs: newMember, savedBy: 'user_new' });
  assert.deepEqual(savedByNewMember.principal.admittedListIds, ['FREVIEWS']);
  assert.deepEqual(savedByNewMember.principal.namedPeople, ['U0SAM']);
});

test('an edit that keeps the task keeps the List its earlier request linked, until another member takes it over', async (t) => {
  const newMember = { actorMembershipId: 'membership_new', actorSlackUserId: 'UNEWMEMBER', actorUserId: 'user_new' };
  const moved = async (editedBy?: string, runsAs?: typeof newMember) => {
    const store = new SqliteRoutineStore(':memory:', () => SCHEDULED_DUE_AT);
    t.after(() => store.close());
    await saveScheduledRoutine(store, { taskText: REVIEWS_TASK, provenance: REVIEWS_REQUEST });
    await saveScheduledRoutine(store, {
      taskText: REVIEWS_TASK, provenance: slackEdit('make it 10am instead', 'Ev_moved', 1),
      ...(editedBy ? { savedBy: editedBy } : {}),
      edit: { expectedVersion: 1, scheduleInput: '0 10 * * *', idempotencyKey: 'edit:moved' },
    });
    return (await runScheduledOccurrence(store, runsAs ? { runsAs } : {})).principal;
  };
  assert.deepEqual((await moved()).admittedListIds, ['FREVIEWS']);
  assert.equal((await moved('user_new', newMember)).admittedListIds, undefined);
});

test("after a take-over, the saved thread's history admits no List the previous member's messages there named", async () => {
  const savedThread = {
    ts: SAVED_THREAD,
    history: [{
      workspaceId: WORKSPACE, channelId: CHANNEL, rootTs: SAVED_THREAD, messageTs: SAVED_THREAD, role: 'human' as const,
      authorId: MEMBER, text: `Track the reviews in ${LIST_IN_REQUEST} here`, updatedAt: SCHEDULED_STARTED_AT - 60_000,
    }],
  };
  const own = await scheduledOccurrence({ taskText: REVIEWS_TASK, provenance: slackRequest('report the reviews every morning'), savedThread });
  assert.deepEqual(own.principal.admittedListIds, ['FREVIEWS'], 'the thread the member set it up in names the List');
  const takenOver = await scheduledOccurrence({
    taskText: REVIEWS_TASK, provenance: slackRequest('report the reviews every morning'), savedThread,
    runsAs: { actorMembershipId: 'membership_new', actorSlackUserId: 'UNEWMEMBER', actorUserId: 'user_new' },
  });
  assert.equal(takenOver.principal.admittedListIds, undefined);
});

test('a scheduled principal carries the people the host named, and none when the host named nobody', () => {
  assert.deepEqual(schedulePrincipal({ namedPeople: '["U0SAM","U0PRIYA"]' }).namedPeople, ['U0SAM', 'U0PRIYA']);
  assert.deepEqual(schedulePrincipal({ namedPeople: '[]' }).namedPeople, []);
  assert.equal(schedulePrincipal().namedPeople, undefined);
  for (const malformed of ['U0SAM', '["not a user"]', '["U0SAM","U0SAM"]', `[${'"U0SAMXXXXXX",'.repeat(30)}"U0LAST"]`]) {
    assert.equal(resolveSlackRunPrincipal(scheduleSignal({ namedPeople: malformed }) as DeliveredMessage, plan()), undefined, malformed);
  }
  const live = resolveSlackRunPrincipal(liveSignal(plan(), 'channel') as DeliveredMessage, plan());
  assert.deepEqual(live?.namedPeople, [], 'a live request names its own @-mentions');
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
