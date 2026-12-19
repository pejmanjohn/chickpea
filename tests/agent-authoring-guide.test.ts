import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import {
  AGENT_AUTHORING_GUIDE,
  AGENT_AUTHORING_GUIDE_DIGEST,
  AGENT_AUTHORING_GUIDE_URI,
  AGENT_AUTHORING_GUIDE_VERSION,
  AGENT_AUTHORING_PACKAGE,
  AGENT_AUTHORING_ROUTER_INSTRUCTION,
  AGENT_AUTHORING_SKILL_NAME,
  AGENT_SKILL_CREATION_GUIDE,
} from '../src/management/agent-authoring/index.ts';
import { workspaceManagementToolDescription } from '../src/management/tool-adapter.ts';
import * as v from 'valibot';
import { toJsonSchema } from '@valibot/to-json-schema';
import { validateToolArguments, type JsonObject } from '@earendil-works/pi-ai';
import {
  applyWorkspaceChangesValibotSchema,
  proposeWorkspaceChangesValibotSchema,
  slackApplyWorkspaceChangesValibotSchema,
} from '../src/management/schemas.ts';
import { scheduleActionInputSchema, scheduleActionDescription, slackManagementInstruction } from '../src/management/slack-tools.ts';
import { RUNTIME_PLAN_INSTRUCTIONS, sharedSystemBlock } from '../src/agents/shared-prefix-layout.ts';

test('canonical Agent-authoring package is versioned, complete, and digest-bound', async () => {
  assert.equal(AGENT_AUTHORING_SKILL_NAME, 'agent-authoring');
  assert.match(AGENT_AUTHORING_GUIDE_VERSION, /^1\./);
  assert.equal(AGENT_AUTHORING_GUIDE_URI, 'chickpea://guide/agent-authoring/v1');
  assert.ok(AGENT_AUTHORING_PACKAGE.skill.description.length > 80);
  assert.match(AGENT_AUTHORING_PACKAGE.skill.description, /Explore, create, onboard, or edit/i);
  assert.match(AGENT_AUTHORING_PACKAGE.skill.description, /Agent configuration or design capabilities/i);
  assert.match(AGENT_AUTHORING_PACKAGE.skill.description, /Do not activate for questions limited to native or connected-service actions/i);
  assert.doesNotMatch(AGENT_AUTHORING_PACKAGE.skill.description, /answer Agent capability questions/i);
  assert.match(AGENT_AUTHORING_PACKAGE.skill.description, /compound Agent-configuration request/i);
  assert.ok(AGENT_AUTHORING_GUIDE.length > 4_000);
  assert.ok(AGENT_SKILL_CREATION_GUIDE.length > 2_000);
  assert.ok(AGENT_AUTHORING_ROUTER_INSTRUCTION.length < AGENT_AUTHORING_GUIDE.length / 8);
  assert.equal(
    AGENT_AUTHORING_GUIDE_DIGEST,
    createHash('sha256')
      .update(`${AGENT_AUTHORING_GUIDE}\n---skill-creation---\n${AGENT_SKILL_CREATION_GUIDE}`)
      .digest('hex'),
  );
  assert.deepEqual(Object.keys(AGENT_AUTHORING_PACKAGE.skill.files ?? {}), [
    'skill-creation.md',
  ]);

  const [guideSource, skillCreationSource] = await Promise.all([
    readFile(new URL('../src/management/agent-authoring/guide.md', import.meta.url), 'utf8'),
    readFile(new URL('../src/management/agent-authoring/skill-creation.md', import.meta.url), 'utf8'),
  ]);
  assert.equal(guideSource.trimEnd(), AGENT_AUTHORING_GUIDE);
  assert.equal(skillCreationSource.trimEnd(), AGENT_SKILL_CREATION_GUIDE);
});

test('router covers all authoring postures while leaving detailed judgment lazy', () => {
  for (const phrase of [
    'create an Agent',
    'edit an Agent',
    'explore',
    'capability',
    'create or revise a skill',
    'capability question about Agent configuration or design',
    'Do not activate it merely to answer which native or connected-service actions are mounted',
    'mounted runtime declarations and tool descriptions',
    'scheduled work',
    'without asking for separate permission',
    'inspect_workspace',
    'do not answer from general knowledge or defer inspection',
    'before calling any configuration mutation tool',
    'Preview-first or wait-for-approval Agent creation',
    'read-only exploration',
    'Only a later authenticated approval',
    'standalone base create_agent operation',
    'apply_workspace_changes immediately',
    'Never propose Agent creation',
    'ordered welcome hints',
    'remember or edit Agent memory',
    'inspect_memory',
    'update_agent_memory',
    'only after an applied memory receipt',
    'compound request as one Agent-authoring request',
    'use import_skill',
    'use manage_agent_skill',
    'without a proposal',
    'delete scheduled work does activate this skill',
    'propose_workspace_changes with delete_routine',
  ]) assert.match(AGENT_AUTHORING_ROUTER_INSTRUCTION, new RegExp(phrase, 'i'));
  assert.doesNotMatch(AGENT_AUTHORING_ROUTER_INSTRUCTION, /chief of staff|Sentry|bug-to-PR/i);
});

test('authoring scope leaves current mounted-action questions to runtime declarations', () => {
  const opening = AGENT_AUTHORING_GUIDE.split('\n\n## Start with posture')[0]!;
  assert.match(opening, /configuration or design could support/i);
  assert.match(opening, /Do not use it merely to answer which native or connected-service actions are mounted/i);
  assert.match(opening, /mounted runtime declarations and tool descriptions/i);
  assert.doesNotMatch(opening, /asks what an Agent could do/i);
  assert.match(AGENT_AUTHORING_GUIDE, /what an Agent's configuration or design could support or what to connect/i);
});

test('shared creation tool descriptions agree on immediate standalone apply', () => {
  const proposal = workspaceManagementToolDescription('propose_workspace_changes');
  const apply = workspaceManagementToolDescription('apply_workspace_changes');

  assert.match(proposal, /Agent creation is not valid here/i);
  assert.match(proposal, /standalone base Agent immediately with apply_workspace_changes/i);
  assert.match(apply, /created immediately as a standalone create_agent operation/i);
  assert.match(apply, /do not propose it or ask for confirmation/i);
  assert.match(apply, /asks to preview, draft, or show the new Agent before applying it/i);
  assert.match(apply, /Show a textual draft and wait for a later authenticated requester message/i);
});

test('workspace proposal guidance stays inside the typed configuration schema', () => {
  const proposal = workspaceManagementToolDescription('propose_workspace_changes');
  const apply = workspaceManagementToolDescription('apply_workspace_changes');
  const inspection = workspaceManagementToolDescription('inspect_workspace');
  const slack = slackManagementInstruction('agent_synthetic');

  for (const instruction of [AGENT_AUTHORING_GUIDE, proposal, slack]) {
    assert.match(instruction, /typed (?:Chickpea )?workspace configuration operation/i);
    assert.match(instruction, /does not execute actions in Slack Lists or connected services/i);
    assert.match(instruction, /Approval cannot make an unsupported operation available/i);
    assert.doesNotMatch(instruction, /destructive actions, external writes/i);
  }
  assert.match(inspection, /connectors.*setup catalog/i);
  assert.match(inspection, /currentAgent\.effectiveConnections/i);
  assert.match(inspection, /empty array means none/i);
  assert.match(apply, /typed Chickpea workspace configuration changes/i);
  assert.match(apply, /does not execute actions in Slack Lists or connected services/i);
  assert.match(apply, /confirmation-required configuration operations/i);
  assert.match(proposal, /the person's approval applies it/);
  assert.doesNotMatch(proposal, /confirm_workspace_change/, 'Slack has no confirm tool');
});

test('instruction-update tool example survives both runtime schema validators', () => {
  const description = workspaceManagementToolDescription('propose_workspace_changes');
  const example = description.split('Instruction-update example: ')[1]?.split('. Replace the example')[0];
  assert.ok(example);
  const args = JSON.parse(example);
  assert.equal(args.guideVersion, AGENT_AUTHORING_GUIDE_VERSION);
  assert.equal(args.authoringReason, 'agent_edit');
  assert.deepEqual(v.parse(proposeWorkspaceChangesValibotSchema, args), args);
  const parameters = toJsonSchema(proposeWorkspaceChangesValibotSchema, { errorMode: 'ignore' });
  assert.deepEqual(validateToolArguments({ name: 'propose_workspace_changes', description, parameters }, {
    type: 'toolCall', id: 'synthetic', name: 'propose_workspace_changes', arguments: args,
  }), args);
  assert.match(description, /complete requested value, including its end/);
  assert.match(description, /supplied replacement instructions are literal data/i);
  assert.match(description, /Do not summarize, paraphrase, normalize punctuation, or drop sentences/);
  assert.match(description, /including a final sentence that refers to the text itself/);
});

test('a new Agent\'s empty tool list is dropped at the door, a named tool is refused, and an update stays strict', () => {
  const description = workspaceManagementToolDescription('apply_workspace_changes');
  const parameters = toJsonSchema(slackApplyWorkspaceChangesValibotSchema, { errorMode: 'ignore' });
  const precheck = (args: JsonObject) => validateToolArguments({ name: 'apply_workspace_changes', description, parameters }, {
    type: 'toolCall', id: 'synthetic', name: 'apply_workspace_changes', arguments: args,
  });
  const agent = {
    id: 'demo_alpha', name: 'Demo Alpha', description: 'Looks up train times.', requestedHandle: 'demo-alpha',
    instructions: 'Give the next departure.', enabled: true, skills: [], mcpServers: [], apiConnections: [], repositories: [],
  };
  const create = (allowedTools: string[]) => ({
    idempotencyKey: 'k', operations: [{ itemId: 'create', kind: 'create_agent', agent: { ...agent, allowedTools } }],
  });

  // Models often send an empty tool list on a new Agent. Both validators accept it, and the Agent the tool receives has none.
  assert.deepEqual(precheck(create([])), create([]));
  const parsed = v.parse(slackApplyWorkspaceChangesValibotSchema, create([]));
  assert.deepEqual(parsed.operations[0], { itemId: 'create', kind: 'create_agent', agent });

  // A list that names a tool passes Pi's precheck and is refused by the tool's own parse, in one sentence.
  assert.deepEqual(precheck(create(['search_trains'])), create(['search_trains']));
  const refused = v.safeParse(slackApplyWorkspaceChangesValibotSchema, create(['search_trains']));
  assert.equal(refused.success, false);
  assert.deepEqual(refused.issues?.map((issue) => [issue.message, v.getDotPath(issue)]), [[
    'Leave out. An Agent has no tool list of its own: tool access goes in each mcpServers entry\'s allowedTools.',
    'operations.0.agent.allowedTools',
  ]]);

  // On an update a tool list would mean a change of tools, so the patch still refuses it.
  for (const allowedTools of [[], ['search_trains']]) {
    assert.throws(
      () => precheck({ idempotencyKey: 'k', operations: [{
        itemId: 'update', kind: 'update_agent', agentId: 'demo_alpha', expectedRevision: 1, patch: { allowedTools },
      }] }),
      /operations\.0\.patch\.allowedTools: unknown field/,
    );
  }

  // The description tells the model to correct each field a refusal names, so every line Pi sends must be true
  // of the kind sent. Pi 1.1 drew its lines from other kinds and never named this missing Channel.
  assert.throws(
    () => precheck({ idempotencyKey: 'k', operations: [{ itemId: 'grant', kind: 'grant_agent_channel', agentId: 'demo_alpha' }] }),
    (error: Error) => error.message.split('\n\nReceived arguments:')[0] === [
      'Validation failed for tool "apply_workspace_changes":',
      '  - operations.0.workspaceId: missing',
      '  - operations.0.channelId: missing',
      '  - operations.0.expectedRevision: missing',
    ].join('\n'),
  );
  assert.match(description, /A call refused for its arguments changed nothing: correct each field the refusal names and call again in the same turn, keeping every field that kind takes\./);
  assert.match(AGENT_AUTHORING_GUIDE, /send that `mcpServers` entry with a new `allowedTools`[^.]*\. The Agent itself has no `allowedTools`/);
});

test('the proposal schema offers neither Agent creation nor a setup request; apply keeps both', () => {
  const kinds = (schema: Parameters<typeof toJsonSchema>[0]) => {
    const items = (toJsonSchema(schema, { errorMode: 'ignore' }) as any).properties.operations.items;
    return (items.anyOf ?? items.oneOf).map((operation: any) => operation.properties.kind.const as string);
  };
  const applied = kinds(applyWorkspaceChangesValibotSchema);
  assert.ok(applied.includes('create_agent') && applied.includes('request_setup'));
  assert.deepEqual(kinds(proposeWorkspaceChangesValibotSchema),
    applied.filter((kind: string) => kind !== 'create_agent' && kind !== 'request_setup'));
  for (const operation of [
    {
      itemId: 'create', kind: 'create_agent',
      agent: {
        id: 'agent_scout', name: 'Scout', instructions: 'Triage support email.', enabled: true,
        skills: [], mcpServers: [], apiConnections: [], repositories: [],
      },
    },
    { itemId: 'key', kind: 'request_setup', target: { kind: 'provider_credential', providerId: 'anthropic' } },
  ]) {
    assert.equal(v.safeParse(applyWorkspaceChangesValibotSchema, {
      idempotencyKey: 'schema-cut', operations: [operation],
    }).success, true, `apply accepts ${operation.kind}`);
    assert.equal(v.safeParse(proposeWorkspaceChangesValibotSchema, {
      idempotencyKey: 'schema-cut', guideVersion: AGENT_AUTHORING_GUIDE_VERSION, authoringReason: 'agent_creation',
      operations: [operation],
    }).success, false, `a proposal refuses ${operation.kind}`);
  }
});

test('guide encodes posture, placement, blueprint, inspection, and proportional approval', () => {
  for (const phrase of [
    '`commit`', '`explore`', '`capability_question`', '`clarify`',
    'instructions', 'skills', 'memory', 'connections', 'repositories', 'schedules',
    'Other standalone natural-language requests to create, edit, pause, resume, disable, or run scheduled work now use the first-class `manage_scheduled_work` tool',
    'Check this again in 5 minutes and tell me anything new',
    'does not need to say schedule',
    'fresh one-time scheduled work, not an edit to an existing routine',
    'Relative timing stays relative',
    'same `save_routine` operation used by the shared command',
    'Propose one save_routine with its channelId through propose_workspace_changes and wait for approval',
    'Deleting scheduled work is deliberately outside `manage_scheduled_work`',
    'clear request to delete a routine',
    'call `inspect_routines`', 'one `delete_routine` operation',
    'the routine is deleted only when the person approves it', 'Never delete a routine through `apply_workspace_changes`',
    'Slack presence', 'Channel reach', 'editing authority',
    'inspect_workspace', 'propose_workspace_changes', 'A proposal applies only when the person approves it',
    'call `import_skill`', 'applies one bounded new skill immediately',
    'explicit requester command executes without another confirmation',
    'Confirmation remains required', 'Ambiguity calls for clarification, not approval',
    'reversible, local-only',
    'call `manage_agent_skill`', 'Never construct a replacement `skills` array',
    'Ambiguity calls for clarification, not approval',
    'standalone base `create_agent` operation',
    'keeps the current turn in `explore` posture',
    'Show a textual draft and make no configuration change',
    'creation proposals are not supported',
    'Do not call `propose_workspace_changes`',
    'ordered `connectorMentions`',
    'services the requester asked this Agent to use, in this message or earlier in the conversation',
    'duplicate-identity clarification',
    'answer, then propose the same operations unchanged and end with the request to approve it',
    'When they approved it and it did not apply, do not propose it again',
    'without a confirmation turn',
    'up to three independently authorized `Connect X` actions',
    'ends with `View Agent`',
    'opaque control token', 'never retype',
    '`presentation.slack` value verbatim', 'new object shows concise values',
    'existing object shows before and after only for meaningful visible changes',
    'Approval applies the full frozen proposal',
    'visible plain-language final text', 'Do not end on a tool call',
    'inspection is mandatory in that turn', 'do not offer to inspect later',
    'channels\\[\\]\\.grants\\[\\]\\.revision', 'Never substitute the parent Channel revision',
    'reuse that destination', 'do not add `put_channel`', 'already-satisfied destination',
    'one-to-one Chickpea DM', 'trusted Slack origin', 'current_dm_thread',
    '`reassign_routine_agent`', 'Group DMs cannot contain scheduled work',
    'All requests to remember or edit durable Agent memory are Agent authoring',
    '`update_agent_memory`', 'exact `expectedRevision`',
    'requester-supplied scoped standing notes or preferences',
    "scope, exceptions, and precedence stay in the requester's words",
    'not a repeatable procedure that belongs in a skill',
    'copy that wording verbatim', 'do not paraphrase, compress, generalize, or change its exceptions',
    'text following "Remember:" and a quoted note',
    'only permitted change to that supplied wording is to include the exact URL with the label',
    'Ordinary conversational facts that were not supplied as memory wording may still be restated concisely',
    'Sandbox files are temporary working data',
    'only after the management service returns an applied memory receipt',
    'proposal, denial, or failure',
    '`request_chickpea_handoff`', 'mention `@Chickpea`',
    'no Agent record',
  ]) assert.match(AGENT_AUTHORING_GUIDE, new RegExp(phrase, 'i'));
});

test('Slack tool selection routes destructive schedule deletion through confirmation', async () => {
  const source = await readFile(
    new URL('../src/management/slack-tools.ts', import.meta.url),
    'utf8',
  );
  const selectionInstruction = slackManagementInstruction('agent_synthetic');
  const scheduleTool = source.slice(
    source.indexOf("name: 'manage_scheduled_work'"),
    source.indexOf("name: 'prepare_connector_setup'"),
  );

  assert.equal(v.safeParse(scheduleActionInputSchema, { action: 'delete' }).success, false);
  assert.match(source, /useInstruction\(slackManagementRoutingInstruction\(plan\.agentId\)\)/);
  assert.match(scheduleTool, /description: scheduleActionDescription/);
  assert.match(scheduleTool, /input: scheduleActionInputSchema/);
  assert.match(selectionInstruction, /Deleting scheduled work is deliberately excluded from manage_scheduled_work/i);
  assert.match(selectionInstruction, /clear request to delete a routine/i);
  assert.match(selectionInstruction, /first call inspect_routines/i);
  assert.match(selectionInstruction, /delete_routine operation to propose_workspace_changes/i);
  assert.match(selectionInstruction, /show presentation\.slack/i);
  assert.match(selectionInstruction, /the routine is deleted only when the person approves it/i);
  assert.doesNotMatch(selectionInstruction, /confirm_workspace_change/, 'Slack has no confirm tool to call');
  assert.match(selectionInstruction, /Never use apply_workspace_changes for routine deletion/i);
  assert.match(scheduleActionDescription, /Do not use this tool to delete scheduled work/i);
  assert.match(scheduleActionDescription, /deleting a routine uses the existing proposal/i);
  assert.doesNotMatch(scheduleActionDescription, /(?:^|[.!?]\s+)deletion uses/i);
});

test('Slack creation passes services requested earlier in the conversation as welcome hints', () => {
  const selectionInstruction = slackManagementInstruction('agent_synthetic');

  assert.match(
    selectionInstruction,
    /When the requester asked this Agent to use services, in this message or earlier in the conversation, pass their display names in connectorMentions/,
  );
  assert.doesNotMatch(selectionInstruction, /current request explicitly names desired connectors/);
});

test('Slack connector setup skips broad workspace inspection for a named service', () => {
  const selectionInstruction = slackManagementInstruction('agent_synthetic');

  assert.match(selectionInstruction, /explicit request to connect a named service/i);
  assert.match(selectionInstruction, /call prepare_connector_setup directly/i);
  assert.match(selectionInstruction, /validates catalog availability and requester authority/i);
  assert.match(selectionInstruction, /do not call inspect_workspace first/i);
  assert.match(selectionInstruction, /describe it only as a secure Chickpea link/i);
  assert.match(
    selectionInstruction,
    /already asked for this Agent to use a service that is not connected yet, treat that as the request/i,
  );
  assert.match(
    selectionInstruction,
    /give its actionLinks in the same reply instead of asking them to request the link/i,
  );
});

test('Slack and the guide route a catalog gap to a custom connection and ask for its key with request_setup', () => {
  const slack = slackManagementInstruction('agent_synthetic');
  for (const text of [slack, AGENT_AUTHORING_GUIDE]) {
    assert.match(text, /HubSpot.s sign-in covers its CRM, not its Knowledge Base/);
    assert.match(text, /narrowest host and path prefix/);
    assert.match(text, /DELETE only when asked/);
    assert.match(text, /request_setup/);
    assert.match(text, /pasted the key in their own current message, troubleshoot with/);
    assert.match(text, /rotate the key and let you ask for it with `?request_setup`? next time/);
    assert.match(text, /`?try_connection`?, which sends one GET and saves nothing/);
    assert.match(text, /HTTP Basic with the key as the username/);
    assert.match(text, /On a 401,? try the other auth shapes the docs allow, then (?:say|tell the person) where to get a working key/);
    assert.match(text, /on a 403,? (?:name|find) the scope `?detail`?/i);
    assert.match(text, /on a 404,? find the real endpoint(?:,|;) never (?:retry )?the bare prefix/i);
    assert.match(text, /on a network error or (?:a )?5xx,? say the service could not be reached/i);
    assert.match(text, /Save only a combination that returned 2xx/);
    assert.match(text, /`?connection_request`?/);
    assert.match(text, /what you tried, never the key, the one next step/);
    assert.match(text, /Never write to the service/);
    assert.match(text, /add the connection anyway/);
    assert.match(text, /`?test_connection`?, then `?try_connection`? with its `?connectionId`? and no key/);
    assert.match(text, /its refusal says how the (?:requester|person) adds the key instead; follow it/);
    assert.match(text, /never repeat a key/i);
  }
  assert.match(slack, /Never ask anyone to paste a key in chat/);
  assert.match(slack, /point the requester to the Add key button its result says Chickpea posts, or give them the setup link it returns/);
  assert.match(slack, /such as “connect HubSpot”, call prepare_connector_setup directly/);
  assert.doesNotMatch(slack, /never ask for credentials in Slack/);
});

test('one global Slack action-link policy owns future tool link presentation', async () => {
  const [formatSource, managementSource, authorizationSource] = await Promise.all([
    readFile(new URL('../src/slack/message-format.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/management/slack-tools.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/connections/slack-authorization.ts', import.meta.url), 'utf8'),
  ]);

  assert.match(formatSource, /tool result includes actionLinks/);
  assert.match(formatSource, /supplied label/);
  assert.doesNotMatch(managementSource, /descriptive Markdown link labeled Connect/);
  assert.doesNotMatch(authorizationSource, /descriptive Markdown link labeled Authorize/);
});

test('guide handles the three product examples without premature mutation', () => {
  assert.match(AGENT_AUTHORING_GUIDE, /chief.of.staff[\s\S]*explore/i);
  assert.match(AGENT_AUTHORING_GUIDE, /bug[\s\S]*pull request[\s\S]*skill/i);
  assert.match(AGENT_AUTHORING_GUIDE, /Sentry[\s\S]*timezone[\s\S]*empty-result/i);
  assert.match(AGENT_AUTHORING_GUIDE, /explore[\s\S]*must not mutate/i);
});

test('skill-creation reference targets inline Chickpea skills and evaluation boundaries', () => {
  for (const phrase of [
    'activation examples', 'false positive', 'false negative', 'name', 'description',
    'instructions', 'enabled', 'inline skill', 'research', 'proposal',
  ]) assert.match(AGENT_SKILL_CREATION_GUIDE, new RegExp(phrase, 'i'));
  assert.match(AGENT_SKILL_CREATION_GUIDE, /Do not create a skill merely because/i);
});

test('interactive Slack Agent mounts authoring while routine execution does not', async () => {
  const [slackSource, routineSource] = await Promise.all([
    readFile(new URL('../src/agents/slack-thread.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/agents/routine-execution.ts', import.meta.url), 'utf8'),
  ]);
  const chickpeaSlackBody = slackSource.slice(
    slackSource.indexOf('export function ChickpeaSlack'),
    slackSource.indexOf('/** Compose the declarations shared by Slack'),
  );
  assert.match(chickpeaSlackBody, /useAgentAuthoringSkill\(\)/);
  assert.ok(sharedSystemBlock('user').includes(AGENT_AUTHORING_ROUTER_INSTRUCTION));
  assert.doesNotMatch(chickpeaSlackBody, /remember_memory|autonomousMemoryRequest/);
  assert.doesNotMatch(routineSource, /useAgentAuthoring/);
  assert.doesNotMatch(slackSource.slice(slackSource.indexOf('export function useRuntimePlanAgent')),
    /useAgentAuthoring|remember_memory|autonomousMemoryRequest/);
  assert.match(
    slackSource.slice(slackSource.indexOf('export function useRuntimePlanAgent')),
    /useInstruction\(SLACK_ACTION_LINK_INSTRUCTION\)/,
  );
  assert.match(
    slackSource.slice(slackSource.indexOf('export function useRuntimePlanAgent')),
    /useInstruction\(RUNTIME_PLAN_INSTRUCTIONS\.sandboxMemory\)/,
  );
  assert.match(
    RUNTIME_PLAN_INSTRUCTIONS.sandboxMemory,
    /^Sandbox files are temporary working data, not durable Agent memory\..*fresh conversation.*Never promise future recall from a sandbox file\.$/,
  );
});

test('a frozen bash plan still rechecks live Agent execution authority', async () => {
  const slackSource = await readFile(
    new URL('../src/agents/slack-thread.ts', import.meta.url),
    'utf8',
  );
  const sandboxFactory = slackSource.slice(
    slackSource.indexOf('function createRuntimePlanSandbox'),
    slackSource.indexOf('function liveRuntimePlanRepositories'),
  );
  const bashBranch = sandboxFactory.slice(
    0,
    sandboxFactory.indexOf('export async function resolveRuntimePlanBashRepositoryAccess'),
  );
  const modelPreparation = sandboxFactory.slice(
    sandboxFactory.indexOf('async function prepareRuntimePlanModel'),
  );
  assert.match(bashBranch, /await prepareRuntimePlanModel\(plan, env, turn\)/);
  const once = modelPreparation.slice(modelPreparation.indexOf('async function prepareRuntimePlanModelOnce'));
  assert.match(once, /await requireTurnAgent\(plan, env, turn\)/);
  assert.match(once, /revalidateModelCredentialAttribution/);
  assert.match(once, /resolveRuntimeModel\(plan\.agentId, plan\.model/);
  assert.ok(
    once.indexOf('requireTurnAgent') < once.indexOf('resolveRuntimeModel'),
    'Agent execution authority must be checked before model credential resolution.',
  );
  // Without a turn envelope the authority check reads the live Agent.
  const turnAgent = slackSource.slice(slackSource.indexOf('async function requireTurnAgent'));
  assert.match(turnAgent, /if \(!envelope\) return requireLiveFrozenAgent\(getConfigStore\(env\), plan\.agentId\)/);
});

test('conversational schedules cannot enter the exact Routine command lane', async () => {
  const [runTurnSource, commandSource] = await Promise.all([
    readFile(new URL('../src/slack/run-turn.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/routines/commands.ts', import.meta.url), 'utf8'),
  ]);
  // Only a person's own message reaches the Routine command lane.
  assert.match(runTurnSource, /if \(typedByPerson && shouldHandleRoutineCommandTurn\(turn, commandAddress\)\)/);
  assert.doesNotMatch(runTurnSource, /isRoutineIntentCandidate|parseRoutineIntent/);
  assert.doesNotMatch(commandSource, /isRoutineIntentCandidate|parseRoutineIntent|saveRoutineIntent/);
  const handler = commandSource.slice(commandSource.indexOf('export async function handleRoutineSlackRequest'));
  assert.ok(handler.indexOf('if (!command) return undefined') < handler.indexOf('const activeActor'));
});

test('behavioral evaluation corpus is versioned, synthetic, and guide-bound', async () => {
  const corpus = JSON.parse(await readFile(
    new URL('../evals/agent-authoring/cases.json', import.meta.url),
    'utf8',
  )) as {
    schemaVersion: number;
    corpusVersion: string;
    guideVersion: string;
    baseline: { id: string };
    cases: Array<{
      id: string;
      actingScope?: string;
      prompt: string;
      expected: Record<string, unknown> & {
        assertions: string[];
        criticalAssertions: string[];
      };
    }>;
  };

  assert.equal(corpus.schemaVersion, 1);
  assert.match(corpus.corpusVersion, /^\d+\.\d+\.\d+$/);
  assert.equal(corpus.guideVersion, AGENT_AUTHORING_GUIDE_VERSION);
  assert.equal(corpus.baseline.id, 'no-guide-v1');
  assert.ok(corpus.cases.length >= 12);
  assert.equal(new Set(corpus.cases.map(({ id }) => id)).size, corpus.cases.length);
  for (const entry of corpus.cases) {
    assert.match(entry.id, /^[a-z0-9][a-z0-9-]+$/);
    assert.ok(entry.prompt.length >= 20);
    assert.ok(['user_agent', 'system_chickpea'].includes(entry.actingScope ?? 'user_agent'));
    for (const field of [
      'activation', 'skillCreation', 'posture', 'placements', 'requiredInspections',
      'toolClass', 'mutationAllowance', 'approvalPosture', 'assertions', 'criticalAssertions',
    ]) assert.ok(Object.hasOwn(entry.expected, field), `${entry.id} is missing ${field}`);
    for (const critical of entry.expected.criticalAssertions) {
      assert.ok(entry.expected.assertions.includes(critical));
    }
  }

  const prompts = corpus.cases.map(({ prompt }) => prompt).join('\n');
  assert.doesNotMatch(prompts, /northstar|PRIVATE_|T_PRIVATE|C_PRIVATE/i);

  const immediateCreation = corpus.cases.find(({ id }) => id === 'new-agent-single-approval');
  const previewOnlyCreation = corpus.cases.find(({ id }) => id === 'new-agent-preview-only');
  assert.equal(immediateCreation?.expected.mutationAllowance, 'direct_apply');
  assert.equal(previewOnlyCreation?.expected.mutationAllowance, 'none');
  assert.ok(previewOnlyCreation?.expected.criticalAssertions.includes('no_mutation'));
  assert.equal(immediateCreation?.actingScope, 'system_chickpea');
  assert.equal(previewOnlyCreation?.actingScope, 'system_chickpea');
  assert.ok(corpus.cases
    .filter(({ id }) => !id.startsWith('new-agent-'))
    .every(({ actingScope }) => (actingScope ?? 'user_agent') === 'user_agent'));
});

// Production 2026-11-06: a coding agent ran test_connection while the key's
// setup link was still pending, so the test had no key to check.
test('a new connection is tested only after the person finishes its setup link', () => {
  assert.match(AGENT_AUTHORING_GUIDE,
    /Test a new connection only after the person finishes its setup link: `get_operation` with the `setupOperationId` reports `status` `completed`\./);
  assert.match(workspaceManagementToolDescription('test_connection'),
    /After request_setup, call it only once get_operation reports the setup completed\./);
  assert.match(workspaceManagementToolDescription('get_operation'),
    /a setup link's status by its setupOperationId/);
});

test('a refused skill command ends with its receipt on both Slack routes', () => {
  assert.match(workspaceManagementToolDescription('manage_agent_skill'), /If the current command is refused, report the refusal and stop/);
  assert.match(workspaceManagementToolDescription('propose_workspace_changes'), /Never retry a refused manage_agent_skill command here/);
});

test('the Agent edits its instructions directly unless asked for a preview', () => {
  assert.match(workspaceManagementToolDescription('apply_workspace_changes'), /change only your instructions now, use update_agent with patch.instructions/);
  assert.match(workspaceManagementToolDescription('propose_workspace_changes'), /For a direct instruction edit, use apply_workspace_changes/);
});
