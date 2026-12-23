import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import {
  BROWSER_ACTION_INDEX_KEY,
  BROWSER_ACTION_THREAD_KEY_PREFIX,
  createBrowserAction,
} from '../src/browser/actions.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import type { AgentSnapshot, ResolvedAssignment } from '../src/config/types.ts';
import {
  authorizeOAuthContinuationFromProvider,
  createOAuthContinuation,
  linkOAuthProviderState,
  OAUTH_CONTINUATION_KEY_PREFIX,
  OAUTH_PROVIDER_STATE_KEY_PREFIX,
  OAUTH_RESUME_PENDING_KEY,
} from '../src/connections/oauth-continuation.ts';
import type { ManagementReceiptOutboxRecord } from '../src/management/types.ts';
import { acquireNodeStateOwnership } from '../src/routines/node-runtime.ts';
import { SlackRunPresentationStoreLogic } from '../src/slack/run-presentations.ts';
import { RUN_RECEIPT_KEY_PREFIXES } from '../src/slack/run-receipt-keys.ts';
import {
  memoryEpochThreadKey,
  slackAgentThreadKey,
  slackGuestThreadKey,
  slackThreadKey,
} from '../src/slack/thread-key.ts';
import { ThreadRunnerJobStore } from '../src/slack/thread-runner-jobs.ts';
import type { TurnJob, TurnStopNotice } from '../src/slack/turn-job-types.ts';
import { validatePresentCards } from '../src/slack/ui/presentation-tools.ts';
import { displaySurfaceId } from '../src/slack/ui/surface.ts';
import {
  purgeSettledConversation,
  purgeSettledConversationInTransaction,
  STATE_STORE_CONVERSATION_PURGES,
  THREAD_RUNNER_CONVERSATION_PURGES,
  type ConversationChannel,
  type ConversationPurge,
} from '../src/state/conversation-purge.ts';
import { DoSqlStateDb } from '../src/state/do-state-db.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { StateSchemaMarker } from '../src/state/schema-lifecycle.ts';
import type { SqlParam, StateDb } from '../src/state/state-db.ts';
import { buildTagStateStores, localSettingsPort, type TagStateStores } from '../src/state/tag-state-stores.ts';
import {
  EXEMPT_FAMILIES,
  familyDrift,
  PURGED_FAMILIES,
  SETTINGS_WRITERS,
  settingsWriters,
  sources,
  traced,
  unclassifiedFamilies,
  untracedSites,
  UNTRACED_SETTING_KEYS,
} from './helpers/app-settings-inventory.ts';
import { FakeObjectStorage, hostedInstallation } from './helpers/installation-objects.ts';
import { settingKeyWrites } from './helpers/setting-key-families.ts';

/**
 * Every table a conversation purge leaves, in the state store or a thread
 * runner's storage, with a reason true of each table it names. A table
 * belongs here only when it keeps no copy of a conversation's text, or keeps
 * it as it would for a Slack DM.
 */
const EXEMPT: ReadonlyArray<{ reason: string; tables: readonly string[] }> = [
  {
    reason: 'Schema bookkeeping and the Node process that owns the database; no conversation key or text.',
    tables: [
      'app_migrations', 'config_migrations', 'identity_migrations', 'identity_schema_metadata',
      'state_schema_installs', 'chickpea_node_runtime_owner',
    ],
  },
  {
    reason: 'Installation and Agent configuration, keyed by workspace, Agent, Slack Channel or credential, not by a ' +
      'conversation; a change made in a chat stays the Agent\'s, as for a DM.',
    tables: [
      'app_encrypted_credential_revisions', 'config_agent_archive_snapshots', 'config_agent_channel_grants',
      'config_agent_connection_bindings', 'config_agent_deletion_receipts',
      'config_agent_model_roles', 'config_agents',
      'config_channels', 'config_chickpea_cutovers', 'config_connection_accounts', 'config_meta',
      'config_workspace_installations', 'config_workspace_model_defaults', 'config_workspace_model_roles',
      'effective_config_revisions', 'installation_binding',
    ],
  },
  {
    reason: 'Sign-in, membership and Slack app identity, keyed by person, organization or installation; no ' +
      'conversation key or text.',
    tables: [
      'identity_auth_controls', 'identity_auth_operations', 'identity_auth_rate_limits', 'identity_browser_sessions',
      'identity_invitations', 'identity_membership_access_overlays', 'identity_memberships', 'identity_organizations',
      'identity_owner_claims', 'identity_personal_tokens', 'identity_slack_bindings',
      'identity_slack_credential_controls', 'identity_slack_credential_revisions', 'identity_slack_events_proofs',
      'identity_slack_oauth_attempts', 'identity_slack_oidc_attempts', 'identity_slack_recovery_sessions',
      'identity_slack_setup_transactions', 'identity_users',
    ],
  },
  {
    reason: "A recipe Create's replay record: workspace, member and request ids, a payload digest and the Agent's id, " +
      'no text; pruned a day after its review receipt expires.',
    tables: ['config_agent_recipe_creates'],
  },
  {
    reason: "The Agent's memory, keyed by Agent and kept as for a DM, and its write receipts: digests, no text.",
    tables: ['agent_memories', 'agent_memory_mutation_receipts'],
  },
  {
    reason: 'Audit events: ids, enums and counts that a pattern check bounds, never free text.',
    tables: ['audit_events'],
  },
  {
    reason: 'Work ledger records: refs, hashes and codes, the conversation only as a hash; no text, kept as for a DM.',
    tables: ['bindings', 'runs', 'run_executions', 'works'],
  },
  {
    reason: "Run bodies, the person's message and the reply among them; emptied after run retention (30 days by " +
      'default), as for a DM.',
    tables: ['ledger_content'],
  },
  {
    reason: 'Usage and pricing: ids, coordinates, counts and tool names, never conversation text; kept as for a DM.',
    tables: [
      'usage_connector_attempts', 'usage_connector_daily_rollups', 'usage_connector_quota_reservations',
      'usage_credentials', 'usage_daily_rollups', 'usage_measurements', 'usage_model_requests', 'usage_operations',
      'usage_price_rates', 'usage_price_versions', 'usage_retention_state', 'usage_run_steps',
    ],
  },
  {
    reason: 'A Work Board task and its messages, scoped to a Slack Channel or a person, never to a DM or web chat.',
    tables: ['board_events', 'board_messages', 'board_outbox', 'board_tasks'],
  },
  {
    reason: 'A schedule and its history; they outlive the chat that made them, as for a DM.',
    tables: ['routines', 'routine_revisions', 'routine_runs', 'config_agent_schedule_references'],
  },
  {
    reason: "Schedule provenance and drafts: the request's text and the draft belong to the schedule, kept as for a DM.",
    tables: ['routine_request_provenance', 'routine_confirmations', 'routine_schedule_actions'],
  },
  {
    reason: 'Schedule run bookkeeping: ids, times and codes, no text.',
    tables: [
      'routine_operator_incidents', 'routine_pending_authority', 'routine_recovery_deliveries',
      'routine_recovery_events', 'routine_run_admissions', 'routine_schedule_reservations',
    ],
  },
  {
    reason: "Events that other apps send to a trigger. No conversation makes one, and a run's are deleted a day after it ends (routines/event-store.ts).",
    tables: ['routine_events'],
  },
  {
    reason: 'Which app a trigger listens to, and its filter: part of the trigger, and deleted with it.',
    tables: ['routine_event_sources'],
  },
  {
    reason: "Management proposals and requests are the Agent's change history, kept as for a DM; the claim fence " +
      'refuses an open proposal from a retired web conversation.',
    tables: ['management_change_set_proposals', 'management_requests', 'management_undo'],
  },
  {
    reason: "A connection setup link: its origin's coordinates and connector names, never message text.",
    tables: ['management_setup_operations'],
  },
  {
    reason: 'An introduction per person, and private Channel setups from a Slack invitation; no conversation text.',
    tables: ['management_introduction_claims', 'management_private_channel_setups'],
  },
  {
    reason: 'Agent editor practice runs, not a conversation; their text is erased an hour after the run settles.',
    tables: ['management_test_runs', 'management_test_run_results', 'management_test_run_inputs'],
  },
  {
    reason: "Maps a conversation's continuity key to its Flue instance, no text; step 3's transcript erase reads " +
      'it, then deletes it.',
    tables: ['slack_agent_bindings'],
  },
  {
    reason: 'Slack deliveries through a shared gateway; web chat sends come through Admin, never through it.',
    tables: ['gateway_inbox'],
  },
  {
    reason: "Names of the installation's objects, a runner's thread key among them, no text; installation erasure " +
      'reads them to reach objects a purge leaves standing.',
    tables: ['installation_object_inventory'],
  },
  {
    reason: 'Dedupe and activity keys holding ids and times, no text; released when the turn settles, or pruned by age.',
    tables: ['slack_active_work', 'slack_claims', 'slack_threads'],
  },
  {
    reason: "A workspace's Slack rate budgets, and counts of expired presentations; no conversation key or text.",
    tables: [
      'slack_presentation_retention_tombstones', 'slack_workspace_activity_status_budgets',
      'slack_workspace_append_budgets', 'slack_workspace_append_slots', 'slack_workspace_history_read_budgets',
      'slack_workspace_replies_read_budgets',
    ],
  },
  {
    reason: "The first answer a person's press, Stop or New chat got in web chat, by person, Agent and Idempotency-Key: " +
      'an opaque handle and a revision, no channel id or text. A row past its day is deleted by the next press, Stop or ' +
      'New chat in the installation, and with its person or Agent.',
    tables: ['web_chat_answers'],
  },
];
const EXEMPT_TABLES = EXEMPT.flatMap(({ tables }) => tables);

const familyHint = 'Register a purge for the family in src/state/conversation-purge.ts, or exempt it with its reason ' +
  'in tests/helpers/app-settings-inventory.ts.';

/** The stores a thread runner builds over its own storage, by class (src/slack/thread-runner.ts). */
const THREAD_RUNNER_STORES: Readonly<Record<string, (db: StateDb) => unknown>> = {
  ThreadRunnerJobStore: (db) => new ThreadRunnerJobStore(db),
  SlackRunPresentationStoreLogic: (db) => new SlackRunPresentationStoreLogic(db),
};

function tables(db: StateDb): string[] {
  return db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'")
    .map((row) => String(row.name));
}

function registered(purges: readonly ConversationPurge[]): string[] {
  return purges.flatMap((store) => store.tables);
}

function unaccounted(present: readonly string[], purges: readonly ConversationPurge[]): string[] {
  const accounted = new Set([...registered(purges), ...EXEMPT_TABLES]);
  return present.filter((table) => !accounted.has(table)).sort();
}

const accountingHint = 'Register a purge in src/state/conversation-purge.ts, or exempt the table here with its reason.';

function standaloneStateStore(db: StateDb = new DoSqlStateDb(new FakeObjectStorage().asDurableObjectStorage())) {
  const stores = buildTagStateStores(db, {} as PlatformEnv, { gatewayLeaseOwner: 'conversation-purge' });
  stores.config.createAgent({
    id: AGENT_ID, name: 'Planner', instructions: 'Plan the week.', enabled: true, lifecycle: 'active',
    creatorMembershipId: 'mem_purge', editPolicy: 'creator_and_admins', skills: [], mcpServers: [],
    apiConnections: [], repositories: [],
  });
  return { db, stores };
}

/** A Node state database as the Node host opens it: its owner first, then the stores. */
function nodeStateStoreTables(): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-purge-inventory-'));
  const statePath = join(dir, 'state.db');
  const owner = acquireNodeStateOwnership({ statePath, processAlive: () => false });
  const db = openStateDb(statePath);
  try {
    buildTagStateStores(db, {} as PlatformEnv, { gatewayLeaseOwner: 'conversation-purge' });
    return tables(db);
  } finally {
    db.close();
    owner.release();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every table a state store creates: on a deployed Durable Object (its install marker included), hosted, and on Node. */
function stateStoreTables(): string[] {
  const deployed = standaloneStateStore().db;
  new StateSchemaMarker(deployed, 'worker:conversation-purge').record(NOW);
  return [...new Set([...tables(deployed), ...tables(hostedInstallation('inst_purge').db), ...nodeStateStoreTables()])];
}

function threadRunnerDb(): StateDb {
  const db = new DoSqlStateDb(new FakeObjectStorage().asDurableObjectStorage());
  for (const build of Object.values(THREAD_RUNNER_STORES)) build(db);
  return db;
}

test('every table of the state store has a purge or an exemption with its reason', () => {
  assert.deepEqual(unaccounted(stateStoreTables(), STATE_STORE_CONVERSATION_PURGES), [], accountingHint);
});

test("every table of a thread runner's storage has a purge or an exemption with its reason", () => {
  assert.deepEqual(unaccounted(tables(threadRunnerDb()), THREAD_RUNNER_CONVERSATION_PURGES), [], accountingHint);
});

test('a new table of any kind, with no purge or exemption, fails the inventory', () => {
  const { db } = standaloneStateStore();
  db.exec('CREATE TABLE web_chat_drafts (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  assert.deepEqual(unaccounted(tables(db), STATE_STORE_CONVERSATION_PURGES), ['web_chat_drafts']);
});

test('each table is listed once: registered or exempted, and every listed table exists', () => {
  const state = stateStoreTables();
  const runner = tables(threadRunnerDb());
  for (const [present, purges] of [[state, STATE_STORE_CONVERSATION_PURGES], [runner, THREAD_RUNNER_CONVERSATION_PURGES]] as const) {
    const names = registered(purges);
    assert.deepEqual(names.filter((table) => !present.includes(table)), [], 'registered tables exist');
    assert.equal(new Set(names).size, names.length, 'no table is registered twice');
  }
  const everywhere = new Set([...state, ...runner]);
  const anyRegistered = new Set([...registered(STATE_STORE_CONVERSATION_PURGES), ...registered(THREAD_RUNNER_CONVERSATION_PURGES)]);
  assert.equal(new Set(EXEMPT_TABLES).size, EXEMPT_TABLES.length, 'no table is exempted twice');
  assert.deepEqual(EXEMPT_TABLES.filter((table) => !everywhere.has(table)), [], 'exempted tables exist');
  assert.deepEqual(EXEMPT_TABLES.filter((table) => anyRegistered.has(table)), [], 'no table is both registered and exempted');
});

test('every file that writes app_settings is listed with the key families it writes', () => {
  const writers = new Set([...settingsWriters(sources()), ...traced().given.keys()]);
  assert.deepEqual([...writers].sort(), Object.keys(SETTINGS_WRITERS).sort(),
    'List a new writer in SETTINGS_WRITERS with the key families of the keys it gives, and drop one that stopped writing.');
});

test('each writer lists exactly the key families of the keys its source gives', () => {
  assert.deepEqual(familyDrift(traced()), { unlisted: [], unwritten: [] },
    'List each family a file gives in SETTINGS_WRITERS, and drop a listed family it no longer gives.');
});

test('every write whose key cannot be traced from the source is listed with its reason', () => {
  assert.deepEqual(untracedSites(traced()),
    UNTRACED_SETTING_KEYS.flatMap(({ file, sites }) => sites.map((site) => `${file} ${site}`)).sort(),
    'Build the key from text the source names, or list its site in UNTRACED_SETTING_KEYS with its reason.');
});

test('every app_settings key family has a purge or an exemption with its reason', () => {
  assert.deepEqual(unclassifiedFamilies(SETTINGS_WRITERS), [], familyHint);
});

test('a new writer of a new key family, with no purge or exemption, fails the inventory', () => {
  const files = new Map(sources());
  files.set('src/web-chat/drafts.ts', 'await settings.setSetting(`web_chat_draft.${channelId}`, text);');
  assert.deepEqual(settingsWriters(files).filter((path) => !Object.hasOwn(SETTINGS_WRITERS, path)),
    ['src/web-chat/drafts.ts']);
  assert.deepEqual(unclassifiedFamilies({ ...SETTINGS_WRITERS, 'src/web-chat/drafts.ts': ['web_chat_draft.'] }),
    ['web_chat_draft.']);
});

test('a new key family or an untraced key in a listed writer, or a family it lists but never gives, fails', () => {
  const files = new Map(sources());
  files.set('src/admin/routes.ts', `${files.get('src/admin/routes.ts')}
await settings.setSetting(\`web_chat_draft.\${channelId}\`, text);
await settings.setSetting(webChatKey(channelId), text);
`);
  const planted = settingKeyWrites(files);
  assert.deepEqual(familyDrift(planted), { unlisted: ['src/admin/routes.ts web_chat_draft.'], unwritten: [] });
  assert.deepEqual(untracedSites(planted).filter((site) => !untracedSites(traced()).includes(site)),
    ['src/admin/routes.ts top level: webChatKey(channelId)']);
  const routes = [...SETTINGS_WRITERS['src/admin/routes.ts']!, 'web_chat_draft.'];
  assert.deepEqual(familyDrift(traced(), { ...SETTINGS_WRITERS, 'src/admin/routes.ts': routes }),
    { unlisted: [], unwritten: ['src/admin/routes.ts web_chat_draft.'] });
});

test('each key family is classified once and has a writer', () => {
  const written = new Set(Object.values(SETTINGS_WRITERS).flat());
  const classified = [...PURGED_FAMILIES, ...EXEMPT_FAMILIES];
  assert.equal(new Set(classified).size, classified.length, 'no family is registered or exempted twice');
  assert.deepEqual(classified.filter((family) => !written.has(family)), [], 'every classified family has a writer');
});

test("every use of a thread runner's storage is a store the inventory builds, its alarm, or the host functions", () => {
  const source = readFileSync(new URL('../src/slack/thread-runner.ts', import.meta.url), 'utf8');
  const count = (pattern: RegExp) => source.match(pattern)?.length ?? 0;
  const built = [...source.matchAll(/new (\w+)\(new DoSqlStateDb\(this\.ctx\.storage\)\)/g)].map((match) => match[1]);
  assert.equal(
    built.length +
      count(/\w+\.existsIn\(new DoSqlStateDb\(this\.ctx\.storage\)\)/g) +
      count(/this\.ctx\.storage\.(?:setAlarm|getAlarm|deleteAlarm)\(/g) +
      count(/storage: this\.ctx\.storage,/g),
    count(/\bctx\.storage\b/g),
    'a use of the runner storage the inventory does not know: classify it here, and build any store it adds',
  );
  assert.deepEqual([...new Set(built)].sort(), Object.keys(THREAD_RUNNER_STORES).sort());
});

test('a purge refuses a conversation it cannot key exactly', () => {
  const { db } = standaloneStateStore();
  for (const conversation of [
    { workspaceId: '', channelId: 'Dweb_one' },
    { workspaceId: 'T_ONE', channelId: '' },
    { workspaceId: 'T_ONE', channelId: 'Dweb:one' },
  ]) {
    assert.throws(() => purgeSettledConversation(db, STATE_STORE_CONVERSATION_PURGES, conversation), /neither empty/);
  }
});

const NOW = Date.now();
const AGENT_ID = 'agent_planner';
const TARGET: ConversationChannel = { workspaceId: 'T_ONE', channelId: 'Dweb_aaaaaaaaaaaaaaaa' };
/** What a careless match would take with the target: its channel in another workspace, a LIKE wildcard, a longer id. */
const NEIGHBORS: readonly ConversationChannel[] = [
  { workspaceId: 'T_TWO', channelId: TARGET.channelId },
  { workspaceId: TARGET.workspaceId, channelId: 'DwebXaaaaaaaaaaaaaaaa' },
  { workspaceId: TARGET.workspaceId, channelId: `${TARGET.channelId}b` },
];
const CONVERSATIONS = [TARGET, ...NEIGHBORS];
const CARDS = validatePresentCards({ caption: 'Plan', cards: [{ title: 'Step one', actions: [{ label: 'Approve' }] }] });

/** One seeded row, read back by its key. */
interface Probe {
  table: string;
  where: string;
  params: SqlParam[];
}

/** A setting whose key starts with the first parameter and whose value is the second. */
const SETTING_KEYED_BY_PREFIX = 'instr(key, ?) = 1 AND value = ?';
/** The JSON array of ids at the first parameter holds the second. */
const INDEX_HOLDS = 'key = ? AND EXISTS (SELECT 1 FROM json_each(app_settings.value) AS entry WHERE entry.value = ?)';

function present(db: StateDb, probes: readonly Probe[]): Probe[] {
  return probes.filter(({ table, where, params }) => db.get(`SELECT 1 AS present FROM ${table} WHERE ${where}`, ...params));
}

const threadTsOf = (n: number) => `1790000000.${String(100 + n).padStart(6, '0')}`;

function assignment(conversation: ConversationChannel): ResolvedAssignment {
  return {
    ...conversation, agentId: AGENT_ID, runtimeContract: 'chickpea-v1', ownerIncarnation: 1, model: 'local-stub/planner',
    agent: {
      id: AGENT_ID, kind: 'user', revision: 1, name: 'Planner', instructions: 'Plan the week.', enabled: true,
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    },
  };
}

function turnJob(conversation: ConversationChannel, threadTs: string, id: string): TurnJob {
  return {
    id,
    evtKey: `evt_${id}`,
    msgKey: `msg_${id}`,
    turn: {
      ...conversation, threadTs, messageTs: threadTs, eventId: `Ev_${id}`, userId: 'U_PERSON', text: 'Plan my week',
      source: 'dm_message', contextMode: 'thread',
    },
    assignment: assignment(conversation),
  };
}

function presentation(
  store: SlackRunPresentationStoreLogic,
  conversation: ConversationChannel,
  threadTs: string,
  runId: string,
  settled = true,
): Probe {
  store.create({
    schemaVersion: 3, runId, turnJobId: `job_${runId}`, bindingId: 'binding_purge', workBindingGeneration: 1,
    runFencingToken: 0, root: { ...conversation, threadTs, requesterUserId: 'U_PERSON' },
    owner: { kind: 'selected_agent', persona: { name: 'Planner', avatarUrl: 'https://chickpea.example/a.png', avatarRevision: 1 } },
    sessionGeneration: 1,
  });
  if (settled) store.settleUnstarted(runId);
  return { table: 'slack_run_presentations', where: 'run_id = ?', params: [runId] };
}

function welcome(conversation: ConversationChannel, threadTs: string, id: string, delivered = true): ManagementReceiptOutboxRecord {
  return {
    outboxId: id, operationId: id, destination: { kind: 'thread', ...conversation, threadTs },
    receipt: {
      kind: 'agent_created_welcome', agentId: AGENT_ID, agentName: 'Planner', requesterMembershipId: 'mem_purge',
      surface: 'direct', persona: { name: 'Planner' }, publication: { status: 'complete', incomplete: [] },
      followOnNotices: [{ kind: 'pending', text: 'Your calendar connection is pending.' }],
    },
    status: delivered ? 'delivered' : 'pending', attempts: delivered ? 1 : 0, nextAttemptAt: NOW, createdAt: NOW,
    updatedAt: NOW,
  };
}

/** One settled conversation's rows in every registered state-store table. */
async function seedStateStore(db: StateDb, stores: TagStateStores, conversation: ConversationChannel, n: number): Promise<Probe[]> {
  const threadTs = threadTsOf(n);
  const threadKey = slackThreadKey({ ...conversation, threadTs });
  const ownerKey = slackAgentThreadKey({ ...conversation, threadTs }, assignment(conversation));
  const snapshotKeys = [threadKey, slackGuestThreadKey(ownerKey, 'agent_guest'), memoryEpochThreadKey(ownerKey, 1)];
  const jobId = `job_${n}`;
  const agent = stores.config.getAgent(AGENT_ID);
  for (const key of snapshotKeys) {
    stores.snapshots.putIfAbsent(key, {
      schemaVersion: 3, agentId: AGENT_ID, snapshotHash: `hash_${n}`, createdAt: NOW,
    } as unknown as AgentSnapshot);
  }
  stores.config.putSlackPublicContext({
    ...conversation, rootTs: threadTs, messageTs: threadTs, role: 'human', text: 'Plan my week', authorId: 'U_PERSON',
  });
  const removed = '1793440000.000800';
  stores.config.putSlackPublicContext({
    ...conversation, rootTs: threadTs, messageTs: removed, role: 'human', text: 'Withdrawn',
  });
  assert.ok(stores.config.deleteSlackPublicContextMessage(conversation.workspaceId, conversation.channelId, threadTs, removed));
  stores.config.putAgentThreadRoute({
    ...conversation, threadTs, agentId: AGENT_ID, agentGeneration: agent.configurationGeneration ?? agent.revision,
  });
  const surfaceId = displaySurfaceId(jobId, 0);
  stores.uiSurfaces.put({
    id: surfaceId, namespace: 'ui', ...conversation, threadTs, conversationThreadTs: threadTs, conversationKind: 'im',
    agentId: AGENT_ID, turnJobId: jobId, requesterUserId: 'U_PERSON', spec: { kind: 'cards', cards: CARDS },
    status: 'open', createdAt: NOW, updatedAt: NOW, expiresAt: NOW + 86_400_000,
  });
  stores.turnJobs.enqueueInTransaction(turnJob(conversation, threadTs, jobId));
  stores.turnJobs.markDelivered(jobId);
  db.run('INSERT INTO slack_turn_inputs (turn_job_id, input_json, staged_at) VALUES (?, ?, ?)', jobId, '{}', NOW);
  const receiptKeys = RUN_RECEIPT_KEY_PREFIXES.map((prefix) => `${prefix}${jobId}`);
  for (const key of receiptKeys) db.run('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)', key, '{}', NOW);
  const settings = localSettingsPort(stores);
  const action = await createBrowserAction(settings, {
    ...conversation, threadTs, agentId: AGENT_ID, actorSlackUserId: 'U_PERSON', loginId: `wl_${'a'.repeat(32)}`,
    host: 'billing.example.com', url: 'https://billing.example.com/plan', title: 'Plan', ref: 'e4', role: 'textbox',
    name: 'Note', occurrence: 0, action: 'type', text: 'Move my plan to Friday', description: 'type the note',
    now: NOW, randomId: () => String(n).padStart(32, 'a'),
  });
  let draws = 0;
  const signIn = () => createOAuthContinuation({
    settings, ...conversation, threadTs, actorMembershipId: 'mem_purge', agentId: AGENT_ID, taskId: jobId,
    providerId: 'github', accountId: 'account_purge', now: () => NOW, randomId: () => `${n}_${draws++}`,
  });
  const open = await signIn();
  await linkOAuthProviderState({ settings, providerState: `provider_state_${n}`, continuationState: open.state });
  const resuming = await signIn();
  await authorizeOAuthContinuationFromProvider({ settings, state: resuming.state, now: () => NOW });
  stores.management.putOutbox(welcome(conversation, threadTs, `outbox_${n}`));
  const { workspaceId, channelId } = conversation;
  db.run(
    `INSERT INTO web_chat_conversations
       (channel_id, workspace_id, id, generation, agent_id, membership_id, slack_user_id, created_at, updated_at, retired_at)
     VALUES (?, ?, ?, 1, ?, 'mem_purge', 'U_PERSON', ?, ?, ?)`,
    channelId, workspaceId, `web_${n}`, AGENT_ID, NOW, NOW, NOW,
  );
  db.run(
    `INSERT INTO web_chat_messages (workspace_id, channel_id, ts, revision, author, text, created_at, updated_at)
     VALUES (?, ?, ?, 1, 'U_PERSON', 'Plan my week', ?, ?)`,
    workspaceId, channelId, threadTs, NOW, NOW,
  );
  db.run('INSERT INTO web_chat_tombstones (channel_id, workspace_id, retired_at) VALUES (?, ?, ?)', channelId, workspaceId, NOW);
  db.run(
    'INSERT INTO web_chat_triggers (workspace_id, channel_id, trigger_id, expires_at) VALUES (?, ?, ?, ?)',
    workspaceId, channelId, `${channelId}.trigger.${n}`, NOW,
  );
  db.run(
    `INSERT INTO web_chat_files (workspace_id, channel_id, file_id, name, type, size, message_ts, created_at)
     VALUES (?, ?, ?, 'plan.csv', 'text/plain', 4, ?, ?)`,
    workspaceId, channelId, `${channelId}.file.${n}`, threadTs, NOW,
  );
  db.run(
    'INSERT INTO web_chat_file_chunks (workspace_id, channel_id, file_id, seq, bytes) VALUES (?, ?, ?, 0, ?)',
    workspaceId, channelId, `${channelId}.file.${n}`, 'cGxhbg==',
  );
  return [
    ...[
      'web_chat_conversations', 'web_chat_messages', 'web_chat_tombstones', 'web_chat_triggers', 'web_chat_files', 'web_chat_file_chunks',
    ].map((table) => (
      { table, where: 'workspace_id = ? AND channel_id = ?', params: [workspaceId, channelId] }
    )),
    ...snapshotKeys.map((key) => ({ table: 'agent_snapshots', where: 'thread_key = ?', params: [key] })),
    {
      table: 'config_slack_public_context', where: 'workspace_id = ? AND channel_id = ? AND root_ts = ?',
      params: [conversation.workspaceId, conversation.channelId, threadTs],
    },
    {
      table: 'config_slack_public_context_deletions', where: 'workspace_id = ? AND channel_id = ? AND root_ts = ?',
      params: [conversation.workspaceId, conversation.channelId, threadTs],
    },
    {
      table: 'config_agent_thread_routes', where: 'workspace_id = ? AND channel_id = ? AND thread_ts = ?',
      params: [conversation.workspaceId, conversation.channelId, threadTs],
    },
    { table: 'ui_surfaces', where: 'id = ?', params: [surfaceId] },
    { table: 'turn_jobs', where: 'id = ?', params: [jobId] },
    { table: 'slack_turn_inputs', where: 'turn_job_id = ?', params: [jobId] },
    ...receiptKeys.map((key) => ({ table: 'app_settings', where: 'key = ?', params: [key] })),
    { table: 'app_settings', where: 'key = ?', params: [`browseraction_${action.id}`] },
    { table: 'app_settings', where: SETTING_KEYED_BY_PREFIX, params: [BROWSER_ACTION_THREAD_KEY_PREFIX, action.id] },
    { table: 'app_settings', where: INDEX_HOLDS, params: [BROWSER_ACTION_INDEX_KEY, action.id] },
    ...[open, resuming].map(({ continuation }) => ({
      table: 'app_settings', where: 'key = ?', params: [`${OAUTH_CONTINUATION_KEY_PREFIX}${continuation.id}`],
    })),
    { table: 'app_settings', where: SETTING_KEYED_BY_PREFIX, params: [OAUTH_PROVIDER_STATE_KEY_PREFIX, open.state] },
    { table: 'app_settings', where: INDEX_HOLDS, params: [OAUTH_RESUME_PENDING_KEY, resuming.continuation.id] },
    presentation(stores.presentations, conversation, threadTs, `run_${n}`),
    { table: 'management_receipt_outbox', where: 'outbox_id = ?', params: [`outbox_${n}`] },
  ];
}

function runnerKey(conversation: ConversationChannel, threadTs: string): string {
  return slackAgentThreadKey({ ...conversation, threadTs }, { runtimeContract: 'chickpea-v1', ownerIncarnation: 1 });
}

function stopNotice(turnJobId: string, key: string): TurnStopNotice {
  return {
    turnJobId, runnerKey: key, executor: 'runner', attempts: 0,
    record: { schemaVersion: 1, role: 'stopped', source: 'typed', stopperUserId: 'U_PERSON', cutoffTs: threadTsOf(0), stoppedAt: NOW },
  };
}

/** One settled conversation's rows in every registered table of a thread runner's storage. */
function seedThreadRunner(db: StateDb, conversation: ConversationChannel, n: number): Probe[] {
  const threadTs = threadTsOf(n);
  const jobs = new ThreadRunnerJobStore(db);
  const jobId = `job_${n}`;
  jobs.admit({ id: jobId, threadKey: runnerKey(conversation, threadTs), payload: { text: 'Plan my week' } }, NOW);
  jobs.settle(jobId, 'done', NOW);
  jobs.scheduleCleanup(jobId, undefined, 1);
  jobs.recordStopEnding(jobId, 'dropped', 1, NOW);
  jobs.recordStop(stopNotice(`stopped_${n}`, runnerKey(conversation, threadTs)), { abort: 'done', cascade: 'none' }, NOW);
  return [
    { table: 'runner_jobs', where: 'id = ?', params: [jobId] },
    { table: 'runner_stops', where: 'id = ?', params: [jobId] },
    { table: 'runner_stops', where: 'id = ?', params: [`stopped_${n}`] },
    presentation(new SlackRunPresentationStoreLogic(db), conversation, threadTs, `run_${n}`),
  ];
}

const backends: ReadonlyArray<[string, () => StateDb]> = [
  ['Durable Object SQLite', () => new DoSqlStateDb(new FakeObjectStorage().asDurableObjectStorage())],
  ['Node SQLite', () => openStateDb(':memory:')],
];

/** Throws after the purges before it deleted their rows. */
const FAILING: ConversationPurge = {
  tables: [],
  purge: () => {
    throw new Error('purge failed midway');
  },
};

for (const [backend, open] of backends) {
  test(`${backend}: a state-store purge deletes only its conversation's rows, and a repeat deletes nothing`, async () => {
    const { db, stores } = standaloneStateStore(open());
    const seeded: Probe[][] = [];
    for (const [n, conversation] of CONVERSATIONS.entries()) seeded.push(await seedStateStore(db, stores, conversation, n));
    assert.deepEqual([...new Set(seeded[0]!.map((probe) => probe.table))].sort(),
      [...registered(STATE_STORE_CONVERSATION_PURGES)].sort(), 'every registered table is seeded');
    const seededKeys = seeded[0]!.filter((probe) => probe.table === 'app_settings').map((probe) => String(probe.params[0]));
    assert.deepEqual(PURGED_FAMILIES.filter((family) => !seededKeys.some((key) => key.startsWith(family))), [],
      'every registered key family is seeded');

    assert.deepEqual(purgeSettledConversation(db, STATE_STORE_CONVERSATION_PURGES, TARGET),
      { outcome: 'purged', rows: seeded[0]!.length });
    assert.deepEqual(present(db, seeded[0]!), []);
    for (const probes of seeded.slice(1)) assert.deepEqual(present(db, probes), probes);
    assert.deepEqual(purgeSettledConversation(db, STATE_STORE_CONVERSATION_PURGES, TARGET), { outcome: 'purged', rows: 0 });
  });

  test(`${backend}: a purge that throws midway rolls back every row it deleted`, async () => {
    const { db, stores } = standaloneStateStore(open());
    const probes = await seedStateStore(db, stores, TARGET, 0);
    assert.throws(() => purgeSettledConversation(db, [...STATE_STORE_CONVERSATION_PURGES, FAILING], TARGET),
      /purge failed midway/);
    assert.deepEqual(present(db, probes), probes);
  });

  test(`${backend}: a purge inside the caller's transaction commits or rolls back with the caller's writes`, async () => {
    const { db, stores } = standaloneStateStore(open());
    const probes = await seedStateStore(db, stores, TARGET, 0);
    const retired = { table: 'app_settings', where: "key = 'retired_probe'", params: [] };
    const retire = () => db.run("INSERT INTO app_settings (key, value, updated_at) VALUES ('retired_probe', '1', ?)", NOW);

    assert.throws(() => db.transaction(() => {
      retire();
      assert.equal(purgeSettledConversationInTransaction(db, STATE_STORE_CONVERSATION_PURGES, TARGET).outcome, 'purged');
      throw new Error('retirement refused');
    }), /retirement refused/);
    assert.deepEqual(present(db, [...probes, retired]), probes, 'the caller rolled back the purge with its own write');

    assert.throws(() => db.transaction(() => {
      retire();
      return purgeSettledConversationInTransaction(db, [...STATE_STORE_CONVERSATION_PURGES, FAILING], TARGET);
    }), /purge failed midway/);
    assert.deepEqual(present(db, [...probes, retired]), probes, 'a purge that throws midway leaves the caller to roll back');

    assert.deepEqual(db.transaction(() => {
      retire();
      return purgeSettledConversationInTransaction(db, STATE_STORE_CONVERSATION_PURGES, TARGET);
    }), { outcome: 'purged', rows: probes.length });
    assert.deepEqual(present(db, [...probes, retired]), [retired], 'the purge committed with the retirement');
  });
}

test("a thread runner's purge deletes only its conversation's rows, and a repeat deletes nothing", () => {
  const db = threadRunnerDb();
  const seeded = CONVERSATIONS.map((conversation, n) => seedThreadRunner(db, conversation, n));
  assert.deepEqual([...new Set(seeded[0]!.map((probe) => probe.table))].sort(),
    [...registered(THREAD_RUNNER_CONVERSATION_PURGES)].sort(), 'every registered table is seeded');

  assert.deepEqual(purgeSettledConversation(db, THREAD_RUNNER_CONVERSATION_PURGES, TARGET),
    { outcome: 'purged', rows: seeded[0]!.length });
  assert.deepEqual(present(db, seeded[0]!), []);
  for (const probes of seeded.slice(1)) assert.deepEqual(present(db, probes), probes);
  assert.deepEqual(purgeSettledConversation(db, THREAD_RUNNER_CONVERSATION_PURGES, TARGET), { outcome: 'purged', rows: 0 });
});

test("a thread runner's purge that throws midway rolls back every row it deleted", () => {
  const db = threadRunnerDb();
  const probes = seedThreadRunner(db, TARGET, 0);
  assert.throws(() => purgeSettledConversation(db, [...THREAD_RUNNER_CONVERSATION_PURGES, FAILING], TARGET),
    /purge failed midway/);
  assert.deepEqual(present(db, probes), probes);
});

interface Hold<Context> {
  work: string;
  tables: readonly string[];
  hold(context: Context): void;
  settle(context: Context): void;
}

const TURN_TABLES = ['turn_jobs', 'slack_turn_inputs'];
const HELD_TS = threadTsOf(9);
const HELD = turnJob(TARGET, HELD_TS, 'job_held');

/** A held turn whose Flue dispatch started: its envelope is written, so Flue may have admitted the run. */
function dispatchHeld(stores: TagStateStores): void {
  stores.turnJobs.enqueueInTransaction(HELD);
  stores.turnJobs.freezeRuntimePlan(HELD.id, compileRuntimePlanV2({
    turn: HELD.turn, assignment: HELD.assignment, instructions: 'Plan the week.', memoryEpoch: 1,
  }));
  stores.turnJobs.prepareFlueDispatch(HELD.id, 'Plan my week', { generation: HELD.id });
}

function settleHeldRun(stores: TagStateStores, receipt = true): void {
  if (receipt) {
    stores.turnJobs.recordFlueReceipt(HELD.id, {
      submissionId: HELD.id, acceptedAt: new Date(NOW).toISOString(), uid: 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    });
  }
  stores.turnJobs.recordFlueSettlement(HELD.id, { outcome: 'completed', settledAt: NOW, result: {
    text: 'Moved to Friday.', requestedModel: null, returnedModel: null, reportedUsage: null,
    usageCompleteness: 'not_reported',
  } });
}

const STATE_STORE_HOLDS: ReadonlyArray<Hold<{ db: StateDb; stores: TagStateStores }>> = [
  {
    work: 'an undelivered turn',
    tables: TURN_TABLES,
    hold: ({ stores }) => stores.turnJobs.enqueueInTransaction(HELD),
    settle: ({ stores }) => stores.turnJobs.markDelivered(HELD.id),
  },
  {
    work: "a delivered turn still owing its 👀's removal",
    tables: TURN_TABLES,
    hold: ({ stores }) => {
      stores.turnJobs.enqueueInTransaction({ ...HELD, midRunReceipt: { channelId: TARGET.channelId, messageTs: HELD_TS, name: 'eyes' } });
      stores.turnJobs.markDelivered(HELD.id);
    },
    settle: ({ stores }) => stores.turnJobs.recordSlackInteractionProgress(HELD.id, {
      acknowledgment: { channelId: TARGET.channelId, messageTs: HELD_TS, name: 'eyes', created: true, cleanup: 'done' },
    }),
  },
  {
    work: 'a turn parked for redrive after its dispatch started, before Flue answered',
    tables: TURN_TABLES,
    hold: ({ stores }) => {
      dispatchHeld(stores);
      assert.equal(stores.turnJobs.discard(HELD.id), false, 'a dispatched turn is parked, not discarded');
    },
    settle: ({ stores }) => settleHeldRun(stores),
  },
  {
    work: 'a turn parked for recovery whose dispatched run has not settled',
    tables: TURN_TABLES,
    hold: ({ stores }) => {
      dispatchHeld(stores);
      stores.turnJobs.recordFlueReceipt(HELD.id, {
        submissionId: HELD.id, acceptedAt: new Date(NOW).toISOString(), uid: 'inst_01ARZ3NDEKTSV4RRFFQ69G5FAV',
      });
      stores.turnJobs.markRecoveryRequired(HELD.id, 'operator_reconciliation_required');
    },
    settle: ({ stores }) => settleHeldRun(stores, false),
  },
  {
    work: 'a presentation awaiting repair',
    tables: ['slack_run_presentations'],
    hold: ({ stores }) => presentation(stores.presentations, TARGET, HELD_TS, 'run_held', false),
    settle: ({ stores }) => stores.presentations.settleUnstarted('run_held'),
  },
  {
    work: 'a receipt still to post in the conversation',
    tables: ['management_receipt_outbox'],
    hold: ({ stores }) => stores.management.putOutbox(welcome(TARGET, HELD_TS, 'outbox_held', false)),
    settle: ({ stores }) => {
      assert.deepEqual(stores.management.claimDueOutbox(NOW, 25, NOW + 60_000).map(({ outboxId }) => outboxId), ['outbox_held']);
      stores.management.settleOutbox({ outboxId: 'outbox_held', outcome: 'delivered', at: NOW });
    },
  },
];

for (const [backend, open] of backends) {
  for (const { work, tables: held, hold, settle } of STATE_STORE_HOLDS) {
    test(`${backend}: ${work} holds the state-store purge, which deletes nothing until it settles`, async (t) => {
      t.mock.method(console, 'error', () => {});
      const context = standaloneStateStore(open());
      const probes = await seedStateStore(context.db, context.stores, TARGET, 0);
      hold(context);
      assert.deepEqual(purgeSettledConversation(context.db, STATE_STORE_CONVERSATION_PURGES, TARGET),
        { outcome: 'pending', tables: held });
      assert.deepEqual(present(context.db, probes), probes);
      settle(context);
      assert.equal(purgeSettledConversation(context.db, STATE_STORE_CONVERSATION_PURGES, TARGET).outcome, 'purged');
      assert.deepEqual(present(context.db, probes), []);
    });
  }

  test(`${backend}: a turn parked for redrive before its dispatch started does not hold the purge`, (t) => {
    t.mock.method(console, 'error', () => {});
    const { db, stores } = standaloneStateStore(open());
    stores.turnJobs.enqueueInTransaction(HELD);
    stores.turnJobs.markRecoveryRequired(HELD.id, 'operator_reconciliation_required');
    assert.deepEqual(purgeSettledConversation(db, STATE_STORE_CONVERSATION_PURGES, TARGET), { outcome: 'purged', rows: 1 });
  });

  test(`${backend}: another conversation's work does not hold the purge`, async () => {
    const { db, stores } = standaloneStateStore(open());
    const probes = await seedStateStore(db, stores, TARGET, 0);
    stores.turnJobs.enqueueInTransaction(turnJob(NEIGHBORS[2]!, HELD_TS, 'job_neighbor'));
    stores.management.putOutbox(welcome(NEIGHBORS[2]!, HELD_TS, 'outbox_neighbor', false));
    assert.equal(purgeSettledConversation(db, STATE_STORE_CONVERSATION_PURGES, TARGET).outcome, 'purged');
    assert.deepEqual(present(db, probes), []);
    assert.ok(db.get("SELECT 1 AS present FROM turn_jobs WHERE id = 'job_neighbor'"));
  });
}

const RUNNER_HELD_KEY = runnerKey(TARGET, HELD_TS);
const RUNNER_TABLES = ['runner_jobs', 'runner_stops'];
const THREAD_RUNNER_HOLDS: ReadonlyArray<Hold<ThreadRunnerJobStore>> = [
  {
    work: 'an admitted job',
    tables: RUNNER_TABLES,
    hold: (jobs) => jobs.admit({ id: 'job_held', threadKey: RUNNER_HELD_KEY, payload: null }, NOW),
    settle: (jobs) => jobs.settle('job_held', 'released', NOW),
  },
  {
    work: 'a running job',
    tables: RUNNER_TABLES,
    hold: (jobs) => {
      jobs.admit({ id: 'job_held', threadKey: RUNNER_HELD_KEY, payload: null }, NOW);
      jobs.markRunning('job_held');
    },
    settle: (jobs) => jobs.settle('job_held', 'recovery_required', NOW),
  },
  {
    work: 'a settled job owing its Slack interaction cleanup',
    tables: RUNNER_TABLES,
    hold: (jobs) => {
      jobs.admit({ id: 'job_held', threadKey: RUNNER_HELD_KEY, payload: null }, NOW);
      jobs.settle('job_held', 'done', NOW);
    },
    settle: (jobs) => jobs.scheduleCleanup('job_held', undefined, 1),
  },
  {
    work: 'a terminal the state store has not recorded',
    tables: RUNNER_TABLES,
    hold: (jobs) => {
      jobs.admit({ id: 'job_held', threadKey: RUNNER_HELD_KEY, payload: null }, NOW);
      jobs.settleTerminal('job_held', 'done', NOW);
      jobs.scheduleCleanup('job_held', undefined, 1);
    },
    settle: (jobs) => jobs.terminalSynced('job_held'),
  },
  {
    work: "a turn's active-work flag still to clear",
    tables: RUNNER_TABLES,
    hold: (jobs) => {
      jobs.admit({ id: 'job_held', threadKey: RUNNER_HELD_KEY, payload: null }, NOW);
      jobs.settle('job_held', 'released', NOW);
      jobs.owesActiveClear('job_held', true);
    },
    settle: (jobs) => jobs.owesActiveClear('job_held', false),
  },
  {
    work: 'a stop whose abort is owed',
    tables: RUNNER_TABLES,
    hold: (jobs) => jobs.recordStop(stopNotice('job_stopped', RUNNER_HELD_KEY), { abort: 'owed', cascade: 'none' }, NOW),
    settle: (jobs) => jobs.updateStop('job_stopped', { abort: 'done' }),
  },
];

for (const { work, tables: held, hold, settle } of THREAD_RUNNER_HOLDS) {
  test(`${work} holds a thread runner's purge, which deletes nothing until it settles`, () => {
    const db = threadRunnerDb();
    const jobs = new ThreadRunnerJobStore(db);
    const probes = seedThreadRunner(db, TARGET, 0);
    hold(jobs);
    assert.deepEqual(purgeSettledConversation(db, THREAD_RUNNER_CONVERSATION_PURGES, TARGET),
      { outcome: 'pending', tables: held });
    assert.deepEqual(present(db, probes), probes);
    settle(jobs);
    assert.equal(purgeSettledConversation(db, THREAD_RUNNER_CONVERSATION_PURGES, TARGET).outcome, 'purged');
    assert.deepEqual(present(db, probes), []);
  });
}
