import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { z } from 'zod';

import { FIVE_ZERO_TOOL_NAMES, FIVE_ZERO_TOOLS, type FiveZeroToolName } from '../src/management/mcp-v5/tools.ts';

/**
 * Reads return what writes take (the rule the first 5.0 tools were built
 * on): each field a write tool takes appears in the output of the read that
 * returns its object, so a later call can send it back unchanged. A schedule
 * whose read left out its connections and description is the defect this
 * holds: a task change needs its connections again, and a save without a
 * description cleared it.
 *
 * Every write tool is named here. Each field it takes, by dotted path into
 * nested objects and list items, is where its read returns it (`out`), a key
 * the read itself takes (`readKey`), or write-only with the reason nothing
 * returns it (`writeOnly`). Each field is classified by itself, never by a
 * path above it, so a new field inside a nested object fails too. `followUp`
 * marks a field a read should return and does not yet.
 */

type Where = { out: string } | { readKey: string } | { writeOnly: string };
type RoundTrip = { read: FiveZeroToolName; fields: Readonly<Record<string, Where>> } | { noRead: string };

const out = (path: string): Where => ({ out: path });
const readKey = (field: string): Where => ({ readKey: field });
const writeOnly = (reason: string): Where => ({ writeOnly: reason });
const followUp = (reason: string): Where => ({ writeOnly: `follow-up: ${reason}` });

const IDEMPOTENCY = writeOnly('A retry key for this one call; nothing keeps it.');
const CONTINUES = writeOnly('Tells the card to message the chat after the person\'s press; nothing keeps it.');
const REPLACE = writeOnly('A one-time choice to overwrite what has the same name; nothing keeps it.');
const CHECK_PATH = writeOnly('Where the setup page checks the key this once; Chickpea keeps no check path.');
const CLAIM_FILTER = writeOnly('Without taskId, picks which task to claim; nothing keeps it.');
const MCP_AUTH = followUp('get_agent doesn\'t say whether a custom MCP server takes a key, a sign-in or neither.');

/** A custom connection's settings, as get_agent lists them under connections[].custom. */
const customFields = (prefix: string): Record<string, Where> => Object.fromEntries([
  'hosts', 'pathPrefixes', 'methods', 'headerName', 'headerValuePrefix', 'url', 'allowedTools', 'guide', 'oauthScope', 'keyFormat',
  'oauthGrant', 'oauthIssuer', 'oauthAuthorizationUrl', 'oauthTokenUrl', 'oauthAudience', 'oauthResource', 'keyQueryParam',
  'keyParts.label', 'keyParts.header', 'keyParts.prefix', 'keyParts.queryParam', 'hostPaths.host', 'hostPaths.pathPrefixes', 'mcpTransport',
].map((field) => [`${prefix}${field}`, out(`connections.custom.${field}`)]).concat([
  [`${prefix}name`, out('connections.name')],
  // An MCP server's own key header is where get_agent puts any key header.
  [`${prefix}mcpKeyHeader`, out('connections.custom.headerName')],
  [`${prefix}mcpKeyPrefix`, out('connections.custom.headerValuePrefix')],
]));

/** A passage edit names the text the read returns whole; the edit itself is not kept. */
const PASSAGE_EDITS = {
  'edits.find': writeOnly('A passage of the current text, which the read returns whole; the edit itself is not kept.'),
  'edits.replace': writeOnly('The passage\'s new words, in the text the read returns whole; the edit itself is not kept.'),
};

const agentChange = {
  agentId: out('agentId'),
  version: out('version'),
  idempotencyKey: IDEMPOTENCY,
};

const ROUND_TRIPS: Readonly<Record<string, RoundTrip>> = {
  change_agent_setup: {
    read: 'get_agent_setup', fields: {
      agentId: readKey('agentId'), version: out('version'), key: out('schedules.key'), channelId: out('channel.id'),
      action: writeOnly('Which checklist step to take next.'), idempotencyKey: IDEMPOTENCY,
    },
  },
  change_sandbox_settings: {
    read: 'get_installation', fields: {
      version: out('sandbox.version'), action: writeOnly('One request to configure the sandbox.'),
      allowedHosts: out('sandbox.allowedHosts'), monthlySessionCap: out('sandbox.monthlySessionCap'),
      readinessConfirmed: writeOnly('The user attests readiness for this enable only.'), idempotencyKey: IDEMPOTENCY,
    },
  },
  set_slack_app_mode: {
    read: 'get_installation', fields: { version: out('slackApps.version'), mode: out('slackApps.mode'), idempotencyKey: IDEMPOTENCY },
  },
  update_onboarding: {
    read: 'get_onboarding', fields: { version: out('version'), action: writeOnly('Choose the next onboarding step.'), idempotencyKey: IDEMPOTENCY },
  },
  remove_unused_connection: {
    read: 'list_workspace_connections', fields: { version: out('connections.unusedVersion'), connectionId: out('connections.connectionId'), idempotencyKey: IDEMPOTENCY },
  },
  set_agent_dm_access: { read: 'get_agent', fields: { ...agentChange, dmAccess: out('dmAccess') } },
  set_website_login_access: {
    read: 'get_agent', fields: { ...agentChange, loginId: out('websiteLogins.loginId'), level: out('websiteLogins.level') },
  },
  retry_agent_slack: { read: 'get_agent', fields: agentChange },
  set_model_preferences: {
    read: 'get_model_preferences',
    fields: {
      provider: out('provider'), favorites: out('favorites'), enabled: out('enabled'),
      version: out('version'), idempotencyKey: IDEMPOTENCY,
    },
  },
  set_connection_access: {
    read: 'get_connection_access',
    fields: { ...agentChange, connectionId: out('connectionId'), choice: out('choices') },
  },
  create_agent: {
    read: 'get_agent',
    fields: {
      agentId: out('agentId'),
      name: out('name'),
      handle: out('handle'),
      description: out('description'),
      instructions: out('instructions'),
      model: out('model.model'),
      effort: out('model.effort'),
      whoCanEdit: out('whoCanEdit'),
      'skills.name': out('skills.name'),
      'skills.description': out('skills.description'),
      'skills.instructions': out('skills.text'),
      firstAsk: followUp('get_agent doesn\'t return it; get_creation_status and get_setup_status say only whether there is one (hasFirstAsk).'),
      channels: out('channels.channelId'),
      avatar: out('avatarUrl'),
      createEvenIfSimilar: writeOnly('A one-time choice past the similar-Agent check; nothing keeps it.'),
      idempotencyKey: IDEMPOTENCY,
    },
  },
  update_agent: {
    read: 'get_agent',
    fields: {
      ...agentChange,
      testedDraftId: writeOnly('Checks the tested edit against the current version. Only the resulting instructions are saved.'),
      name: out('name'),
      description: out('description'),
      handle: out('handle'),
      instructions: out('instructions'),
      ...PASSAGE_EDITS,
      on: out('status'),
      model: out('model.model'),
      effort: out('model.effort'),
      imageModel: out('model.imageModel'),
      whoCanEdit: out('whoCanEdit'),
    },
  },
  update_agent_memory: {
    read: 'get_agent_memory',
    fields: { agentId: readKey('agentId'), version: out('version'), body: out('body'), ...PASSAGE_EDITS, idempotencyKey: IDEMPOTENCY },
  },
  archive_agent: {
    read: 'get_agent',
    fields: { ...agentChange, newDefaultAgentId: followUp('No read says which Agent is the workspace default.') },
  },
  restore_agent: { read: 'get_agent', fields: agentChange },
  delete_agent: { read: 'get_agent', fields: agentChange },
  add_agent_to_channel: {
    read: 'get_agent',
    fields: { agentId: out('agentId'), channelId: out('channels.channelId'), idempotencyKey: IDEMPOTENCY },
  },
  remove_agent_from_channel: {
    read: 'get_agent',
    fields: { agentId: out('agentId'), channelId: out('channels.channelId'), idempotencyKey: IDEMPOTENCY },
  },
  save_channel_settings: {
    read: 'list_slack_channels',
    fields: {
      channelId: out('channels.channelId'),
      label: out('channels.settings.label'),
      on: out('channels.settings.on'),
      idempotencyKey: IDEMPOTENCY,
    },
  },
  import_skill_from_github: {
    read: 'get_agent',
    fields: {
      agentId: out('agentId'),
      source: followUp('get_agent says a skill came from GitHub (from: github), not where from, so there is no source to import it from again.'),
      skillName: out('skills.name'),
      version: out('version'),
      replaceExisting: REPLACE,
      idempotencyKey: IDEMPOTENCY,
    },
  },
  upload_skill_files: {
    read: 'get_agent',
    fields: {
      agentId: out('agentId'),
      'files.name': writeOnly('A file\'s name says how Chickpea reads it; the skills in it are in skills.'),
      'files.text': out('skills.text'),
      'files.base64': writeOnly('An archive\'s bytes; the skills in it are in skills, with their text.'),
      skill: out('skills.name'),
      ...PASSAGE_EDITS,
      version: out('version'),
      replaceExisting: REPLACE,
      idempotencyKey: IDEMPOTENCY,
    },
  },
  set_agent_skill: {
    read: 'get_agent',
    fields: { agentId: out('agentId'), version: out('version'), skill: out('skills.name'), action: out('skills.enabled'), idempotencyKey: IDEMPOTENCY },
  },
  connect_service: {
    read: 'get_agent',
    fields: {
      ...agentChange,
      service: followUp('get_agent names a connection and its kind, not the service it was connected from.'),
      owner: out('connections.owner'),
      'custom.kind': out('connections.kind'),
      ...customFields('custom.'),
      'custom.auth': MCP_AUTH,
      'custom.oauthClientId': followUp('get_agent doesn\'t return the client ID of the OAuth app a connection signs in with.'),
      checkPath: CHECK_PATH,
      continues: CONTINUES,
    },
  },
  reconnect_service: {
    read: 'get_agent',
    fields: {
      agentId: out('agentId'),
      connectionId: out('connections.connectionId'),
      checkPath: CHECK_PATH,
      continues: CONTINUES,
      addScopes: out('connections.custom.oauthScope'),
    },
  },
  update_connection: {
    read: 'get_agent',
    fields: {
      ...agentChange,
      connectionId: out('connections.connectionId'),
      ...customFields('changes.'),
      'changes.readTools': out('connections.custom.readTools'),
      'changes.writeTools': out('connections.custom.writeTools'),
      'changes.mcpAuth': MCP_AUTH,
      'changes.addTools': out('connections.custom.allowedTools'),
      'changes.managedTools.names': out('connections.managedTools.names'),
      'changes.managedTools.version': out('connections.managedTools.version'),
      'changes.refreshTools': writeOnly('Lists the server\'s tools again now; connectionHealth.toolsListedAt says when Chickpea last did.'),
      checkPath: CHECK_PATH,
    },
  },
  remove_connection: {
    read: 'get_agent',
    fields: { agentId: out('agentId'), connectionId: out('connections.connectionId'), idempotencyKey: IDEMPOTENCY },
  },
  remove_website_login: {
    read: 'get_agent',
    fields: { agentId: out('agentId'), loginId: out('websiteLogins.loginId'), idempotencyKey: IDEMPOTENCY },
  },
  set_agent_repositories: {
    read: 'get_agent',
    fields: {
      ...agentChange, 'repositories.repository': out('repositories.repository'),
      'repositories.accountVersion': writeOnly('Only to choose a new account in list_repository_accounts.'),
    },
  },
  save_event_trigger: {
    read: 'list_event_triggers',
    fields: {
      agentId: out('agentId'), triggerId: out('triggers.triggerId'), version: out('triggers.version'),
      sender: out('triggers.definition.sender'), channelId: out('triggers.definition.channelId'),
      timezone: out('triggers.definition.timezone'), name: out('triggers.definition.name'), task: out('triggers.definition.task'),
      'filter.types': out('triggers.definition.filter.types'),
      'filter.conditions.path': out('triggers.definition.filter.conditions.path'),
      'filter.conditions.op': out('triggers.definition.filter.conditions.op'),
      'filter.conditions.value': out('triggers.definition.filter.conditions.value'),
      groupBy: out('triggers.definition.groupBy'), connectionIds: out('triggers.definition.connectionIds'),
      idempotencyKey: IDEMPOTENCY,
    },
  },
  control_event_trigger: {
    read: 'list_event_triggers',
    fields: {
      agentId: out('agentId'), triggerId: out('triggers.triggerId'), version: out('triggers.version'),
      action: out('triggers.paused'), idempotencyKey: IDEMPOTENCY,
    },
  },
  save_schedule: {
    read: 'list_schedules',
    fields: {
      agentId: out('schedules.agent.agentId'),
      channelId: out('schedules.where.channelId'),
      dm: out('schedules.where.kind'),
      scheduleId: out('schedules.scheduleId'),
      version: out('schedules.version'),
      name: out('schedules.name'),
      description: out('schedules.description'),
      task: out('schedules.task'),
      'when.cron': out('schedules.cadence'),
      'when.once': out('schedules.cadence'),
      'when.inMinutes': out('schedules.cadence'),
      'when.keep': writeOnly('Keeps the timing for this save; cadence is that timing.'),
      timezone: out('schedules.timezone'),
      post: out('schedules.post'),
      requiredConnections: out('schedules.requiredConnections'),
      idempotencyKey: IDEMPOTENCY,
    },
  },
  pause_schedule: {
    read: 'list_schedules',
    fields: {
      scheduleId: out('schedules.scheduleId'),
      version: out('schedules.version'),
      turnOff: out('schedules.state'),
      idempotencyKey: IDEMPOTENCY,
    },
  },
  resume_schedule: {
    read: 'list_schedules',
    fields: { scheduleId: out('schedules.scheduleId'), version: out('schedules.version'), idempotencyKey: IDEMPOTENCY },
  },
  run_schedule_now: {
    read: 'list_schedules',
    fields: { scheduleId: out('schedules.scheduleId'), idempotencyKey: IDEMPOTENCY },
  },
  take_over_schedule: {
    read: 'list_schedules',
    fields: {
      scheduleId: out('schedules.scheduleId'),
      version: out('schedules.version'),
      requiredConnections: out('schedules.requiredConnections'),
      idempotencyKey: IDEMPOTENCY,
    },
  },
  delete_schedule: {
    read: 'list_schedules',
    fields: { scheduleId: out('schedules.scheduleId'), version: out('schedules.version'), idempotencyKey: IDEMPOTENCY },
  },
  preview_schedule: {
    read: 'list_schedules',
    fields: {
      scheduleId: out('schedules.scheduleId'),
      idempotencyKey: writeOnly('preview_schedule\'s own result returns it, and the same key reads that preview again.'),
    },
  },
  set_workspace_model: {
    read: 'list_models',
    fields: {
      role: out('workspaceDefaults'),
      model: out('workspaceDefaults.chat.model'),
      effort: out('workspaceDefaults.chat.effort'),
      version: out('workspaceDefaults.chat.version'),
      idempotencyKey: IDEMPOTENCY,
    },
  },
  connect_model_provider: {
    read: 'list_models',
    fields: {
      provider: out('providers.provider'),
      method: writeOnly('The person chooses how to connect. A setup link does not select the active method.'),
      replaceExisting: REPLACE,
    },
  },
  remove_model_provider_key: {
    read: 'list_models',
    fields: { provider: out('providers.provider'), idempotencyKey: IDEMPOTENCY },
  },
  update_member: {
    read: 'list_members',
    fields: {
      slackUserId: out('members.slackUserId'),
      role: out('members.role'),
      status: out('members.status'),
      idempotencyKey: IDEMPOTENCY,
    },
  },
  cancel_setup_link: {
    read: 'get_setup_status',
    fields: { setupToken: readKey('setupToken'), sendNewLink: writeOnly('Asks for a fresh link in this result; nothing keeps it.') },
  },
  disconnect_app: { read: 'list_connected_apps', fields: { appId: out('apps.appId') } },
  confirm_change: { read: 'get_confirmation', fields: { confirmToken: readKey('confirmToken') } },
  decline_change: { read: 'get_confirmation', fields: { confirmToken: readKey('confirmToken') } },
  undo_change: { noRead: 'An undoToken comes from a change\'s result and is spent once; the read of what the change touched shows it undone.' },
  practice_agent: {
    read: 'list_practice_runs',
    fields: {
      agentId: readKey('agentId'),
      question: out('runs.question'),
      'draft.version': writeOnly('An unsaved test has its base version in get_practice_run and no conversation listing.'),
      'draft.edits.find': writeOnly('A private draft carries only an identifier in get_practice_run.'),
      'draft.edits.replace': writeOnly('A private draft never saves the replacement to the Agent.'),
      practiceId: out('runs.practiceId'),
      'press.post': writeOnly('Targets a numbered schedule preview post.'),
      'press.card': writeOnly('Names the card pressed; the press shows on that card in get_practice_run\'s components, and what it told the Agent is the turn\'s question.'),
      'press.button': writeOnly('Names the button pressed; the press shows on its card in get_practice_run\'s components, and in the turn\'s question.'),
      'press.option': writeOnly('Names the option chosen; the answer shows on the question in get_practice_run\'s components, and in the turn\'s question.'),
      'press.nextStep': writeOnly('Names the next step pressed; the press shows on it in get_practice_run\'s components, and in the turn\'s question.'),
      'press.form': writeOnly('The form\'s values, which the turn\'s question quotes to the Agent as a submission would; the form reads submitted in components.'),
      idempotencyKey: IDEMPOTENCY,
    },
  },
  create_board_task: {
    read: 'get_board_task',
    fields: {
      title: out('task.title'),
      body: out('task.body'),
      channelId: out('task.where.channelId'),
      labels: out('task.labels'),
      dependsOn: out('task.dependsOn'),
      assignee: out('task.assignee'),
      postToSlack: out('task.slackUrl'),
      idempotencyKey: IDEMPOTENCY,
    },
  },
  claim_board_task: {
    read: 'get_board_task',
    fields: {
      taskId: out('task.taskId'),
      scope: CLAIM_FILTER,
      channelId: CLAIM_FILTER,
      assignee: CLAIM_FILTER,
      labels: CLAIM_FILTER,
      holderLabel: out('task.holder.holderLabel'),
      leaseSeconds: out('task.leaseExpiresAt'),
      idempotencyKey: IDEMPOTENCY,
    },
  },
  update_board_task: {
    read: 'get_board_task',
    fields: {
      taskId: out('task.taskId'),
      action: out('messages.kind'),
      text: out('messages.text'),
      percent: out('task.progress.percent'),
      reason: out('task.reason'),
      data: out('messages.data'),
      holderLabel: out('task.holder.holderLabel'),
      idempotencyKey: IDEMPOTENCY,
    },
  },
  ask_board_task: {
    read: 'get_board_task',
    fields: {
      taskId: out('task.taskId'),
      question: out('task.question.text'),
      holderLabel: out('task.holder.holderLabel'),
      idempotencyKey: IDEMPOTENCY,
    },
  },
  complete_board_task: {
    read: 'get_board_task',
    fields: {
      taskId: out('task.taskId'),
      outcome: out('task.outcome'),
      data: out('messages.data'),
      holderLabel: out('task.holder.holderLabel'),
      idempotencyKey: IDEMPOTENCY,
    },
  },
};

type Def = {
  type: string;
  shape?: Record<string, z.ZodType>;
  innerType?: z.ZodType;
  element?: z.ZodType;
  in?: z.ZodType;
};
const def = (schema: z.ZodType): Def => (schema as unknown as { _zod: { def: Def } })._zod.def;

/** Past optional, nullable, default and pipe, and into a list's items: the schema that holds fields, if any. */
function unwrap(schema: z.ZodType): z.ZodType {
  const { type, innerType, element, in: input } = def(schema);
  if (type === 'optional' || type === 'nullable' || type === 'default' || type === 'readonly') return unwrap(innerType!);
  if (type === 'pipe') return unwrap(input!);
  if (type === 'array') return unwrap(element!);
  return schema;
}

/** Each field a schema takes, a nested object's or list item's by dotted path. */
function fieldPaths(schema: z.ZodType, prefix = ''): string[] {
  const { shape } = def(unwrap(schema));
  return Object.entries(shape ?? {}).flatMap(([key, field]) => {
    const path = `${prefix}${key}`;
    return def(unwrap(field)).type === 'object' ? fieldPaths(field, `${path}.`) : [path];
  });
}

function hasPath(schema: z.ZodType, path: string): boolean {
  let at = schema;
  for (const key of path.split('.')) {
    const { shape } = def(unwrap(at));
    if (!shape || !(key in shape)) return false;
    at = shape[key]!;
  }
  return true;
}

const WRITES = FIVE_ZERO_TOOL_NAMES.filter((name) => FIVE_ZERO_TOOLS[name].write !== undefined);

test('every write tool is in the round-trip table, and only write tools', () => {
  assert.deepEqual(Object.keys(ROUND_TRIPS).sort(), [...WRITES].sort());
});

test('each field a write takes is in its read\'s output, a key its read takes, or write-only with a reason', () => {
  const problems: string[] = [];
  for (const name of WRITES) {
    const trip = ROUND_TRIPS[name]!;
    if ('noRead' in trip) continue;
    const input = FIVE_ZERO_TOOLS[name].input;
    const read = FIVE_ZERO_TOOLS[trip.read];
    const taken = fieldPaths(input);
    for (const path of taken) {
      if (!(path in trip.fields)) problems.push(`${name}.${path}: not in the table; say where ${trip.read} returns it`);
    }
    for (const [path, where] of Object.entries(trip.fields)) {
      if (!taken.includes(path)) {
        problems.push(`${name}.${path}: ${name} takes no such field`);
      } else if ('out' in where && !hasPath(read.output, where.out)) {
        problems.push(`${name}.${path}: ${trip.read} returns no ${where.out}`);
      } else if ('readKey' in where && !hasPath(read.input, where.readKey)) {
        problems.push(`${name}.${path}: ${trip.read} takes no ${where.readKey}`);
      } else if ('writeOnly' in where && where.writeOnly.trim().length < 10) {
        problems.push(`${name}.${path}: say why nothing returns it`);
      }
    }
  }
  assert.deepEqual(problems, []);
});
