import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import type { PlatformEnv } from '../src/config/state-backend.ts';
import type { AgentSnapshot, ResolvedAssignment } from '../src/config/types.ts';
import { SlackRunPresentationStoreLogic } from '../src/slack/run-presentations.ts';
import { RUN_RECEIPT_KEY_PREFIXES } from '../src/slack/run-receipt-keys.ts';
import { slackAgentThreadKey, slackThreadKey } from '../src/slack/thread-key.ts';
import { ThreadRunnerJobStore } from '../src/slack/thread-runner-jobs.ts';
import type { TurnJob, TurnStopNotice } from '../src/slack/turn-job-types.ts';
import { validatePresentCards } from '../src/slack/ui/presentation-tools.ts';
import { displaySurfaceId } from '../src/slack/ui/surface.ts';
import {
  purgeSettledConversation,
  STATE_STORE_CONVERSATION_PURGES,
  THREAD_RUNNER_CONVERSATION_PURGES,
  type ConversationChannel,
  type ConversationPurge,
} from '../src/state/conversation-purge.ts';
import { DoSqlStateDb } from '../src/state/do-state-db.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import type { SqlParam, StateDb } from '../src/state/state-db.ts';
import { buildTagStateStores, type TagStateStores } from '../src/state/tag-state-stores.ts';
import { FakeObjectStorage, hostedInstallation } from './helpers/installation-objects.ts';

/** A column that names a conversation: its thread key, channel, thread, or Flue continuity key. */
const CONVERSATION_COLUMN = /(^|_)(thread_key|channel|channel_id|thread_ts|conversation|conversation_id|continuity_key)$/;

/**
 * Conversation-keyed tables a purge leaves, each with its reason. One belongs
 * here only when it keeps no copy of a conversation's text, or keeps it as it
 * would for a Slack DM.
 */
const STATE_STORE_EXEMPT: Readonly<Record<string, string>> = {
  audit_events: 'An audit trail of changes: hashes and metadata, no conversation text.',
  bindings: 'A work ledger binding; run bodies follow run retention, as for a DM.',
  board_events: 'A Work Board task event, scoped to a Slack Channel and kept with its task.',
  board_outbox: 'A Work Board post to a Slack Channel, kept with its task.',
  board_tasks: 'A Work Board task, scoped to a Slack Channel; its own record, not a copy of a chat.',
  config_agent_channel_grants: 'A Channel grant, keyed by a Slack Channel; no conversation text.',
  config_agent_schedule_references: 'A schedule destination; a schedule outlives the chat, as for a DM.',
  config_channels: 'A Slack Channel record; no conversation text.',
  management_private_channel_setups: 'A private Channel setup, keyed by a Slack Channel; no conversation text.',
  routine_confirmations: 'A schedule draft awaiting confirmation; it expires, as for a DM.',
  routine_request_provenance: 'The request that made a schedule, kept with the schedule as for a DM.',
  routine_runs: 'A schedule run, which delivers to Slack, as for a DM.',
  routine_schedule_actions: 'A schedule change admitted from a conversation, kept with the schedule as for a DM.',
  routines: 'A schedule; it outlives the chat, as for a DM.',
  slack_agent_bindings: "No text: it addresses the Agent's Flue transcript, whose erase must read it first.",
  usage_operations: 'Usage history; no conversation text, kept as for a DM.',
};
const THREAD_RUNNER_EXEMPT: Readonly<Record<string, string>> = {};

/** The stores a thread runner builds over its own storage, by class (src/slack/thread-runner.ts). */
const THREAD_RUNNER_STORES: Readonly<Record<string, (db: StateDb) => unknown>> = {
  ThreadRunnerJobStore: (db) => new ThreadRunnerJobStore(db),
  SlackRunPresentationStoreLogic: (db) => new SlackRunPresentationStoreLogic(db),
};

function tables(db: StateDb): string[] {
  return db.all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((row) => String(row.name));
}

function conversationTables(db: StateDb): string[] {
  return tables(db).filter((table) => db.all('SELECT name FROM pragma_table_info(?)', table)
    .some((column) => CONVERSATION_COLUMN.test(String(column.name))));
}

function unaccounted(
  db: StateDb,
  purges: readonly ConversationPurge[],
  exempt: Readonly<Record<string, string>>,
): string[] {
  const registered = new Set(purges.flatMap((store) => store.tables));
  return conversationTables(db).filter((table) => !registered.has(table) && !Object.hasOwn(exempt, table));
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

function threadRunnerDb(): StateDb {
  const db = new DoSqlStateDb(new FakeObjectStorage().asDurableObjectStorage());
  for (const build of Object.values(THREAD_RUNNER_STORES)) build(db);
  return db;
}

test('every conversation-keyed table of the state store has a purge or an exemption with its reason', () => {
  for (const db of [standaloneStateStore().db, hostedInstallation('inst_purge').db]) {
    assert.deepEqual(unaccounted(db, STATE_STORE_CONVERSATION_PURGES, STATE_STORE_EXEMPT), [], accountingHint);
  }
});

test("every conversation-keyed table of a thread runner's storage has a purge or an exemption with its reason", () => {
  assert.deepEqual(unaccounted(threadRunnerDb(), THREAD_RUNNER_CONVERSATION_PURGES, THREAD_RUNNER_EXEMPT), [],
    accountingHint);
});

test('the inventory builds every store a thread runner keeps in its own storage', () => {
  const source = readFileSync(new URL('../src/slack/thread-runner.ts', import.meta.url), 'utf8');
  const built = new Set([...source.matchAll(/new (\w+)\(new DoSqlStateDb\(this\.ctx\.storage\)\)/g)].map((match) => match[1]));
  assert.deepEqual([...built].sort(), Object.keys(THREAD_RUNNER_STORES).sort());
});

test('a new conversation-keyed table with no purge fails the inventory', () => {
  const { db } = standaloneStateStore();
  db.exec('CREATE TABLE web_chat_messages (conversation_id TEXT NOT NULL, ts TEXT NOT NULL, text TEXT NOT NULL)');
  assert.deepEqual(unaccounted(db, STATE_STORE_CONVERSATION_PURGES, STATE_STORE_EXEMPT), ['web_chat_messages']);
});

test('the registries and exemptions name tables that exist, and no table both ways', () => {
  const cases = [
    { db: hostedInstallation('inst_names').db, purges: STATE_STORE_CONVERSATION_PURGES, exempt: STATE_STORE_EXEMPT },
    { db: threadRunnerDb(), purges: THREAD_RUNNER_CONVERSATION_PURGES, exempt: THREAD_RUNNER_EXEMPT },
  ];
  for (const { db, purges, exempt } of cases) {
    const present = new Set(tables(db));
    const keyed = new Set(conversationTables(db));
    const registered = purges.flatMap((store) => store.tables);
    assert.deepEqual(registered.filter((table) => !present.has(table)), [], 'registered tables exist');
    assert.equal(new Set(registered).size, registered.length, 'no table is registered twice');
    assert.deepEqual(Object.keys(exempt).filter((table) => !keyed.has(table) || registered.includes(table)), [],
      'an exemption names a conversation-keyed table no purge covers');
  }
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

function present(db: StateDb, probes: readonly Probe[]): Probe[] {
  return probes.filter(({ table, where, params }) => db.get(`SELECT 1 AS present FROM ${table} WHERE ${where}`, ...params));
}

const threadTsOf = (n: number) => `1790000000.${String(100 + n).padStart(6, '0')}`;

function turnJob(conversation: ConversationChannel, threadTs: string, id: string): TurnJob {
  return {
    id,
    evtKey: `evt_${id}`,
    msgKey: `msg_${id}`,
    turn: {
      ...conversation, threadTs, messageTs: threadTs, eventId: `Ev_${id}`, userId: 'U_PERSON', text: 'Plan my week',
      source: 'dm_message', contextMode: 'thread',
    },
    assignment: {
      ...conversation, agentId: AGENT_ID, runtimeContract: 'chickpea-v1', ownerIncarnation: 1,
    } as ResolvedAssignment,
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

/** One settled conversation's rows in every registered state-store table. */
function seedStateStore(db: StateDb, stores: TagStateStores, conversation: ConversationChannel, n: number): Probe[] {
  const threadTs = threadTsOf(n);
  const threadKey = slackThreadKey({ ...conversation, threadTs });
  const jobId = `job_${n}`;
  const agent = stores.config.getAgent(AGENT_ID);
  stores.snapshots.putIfAbsent(threadKey, {
    schemaVersion: 3, agentId: AGENT_ID, snapshotHash: `hash_${n}`, createdAt: NOW,
  } as unknown as AgentSnapshot);
  stores.config.putSlackPublicContext({
    ...conversation, rootTs: threadTs, messageTs: threadTs, role: 'human', text: 'Plan my week', authorId: 'U_PERSON',
  });
  stores.config.putAgentThreadRoute({
    ...conversation, threadTs, agentId: AGENT_ID, agentGeneration: agent.configurationGeneration ?? agent.revision,
  });
  const surfaceId = displaySurfaceId(jobId, 0);
  stores.uiSurfaces.put({
    id: surfaceId, namespace: 'ui', ...conversation, threadTs, conversationThreadTs: threadTs, conversationKind: 'im',
    agentId: AGENT_ID, turnJobId: jobId, requesterUserId: 'U_PERSON', spec: { kind: 'cards', cards: CARDS },
    status: 'open', createdAt: NOW, updatedAt: NOW, expiresAt: NOW + 86_400_000,
  });
  stores.turnJobs.enqueue(turnJob(conversation, threadTs, jobId));
  stores.turnJobs.markDelivered(jobId);
  db.run('INSERT INTO slack_turn_inputs (turn_job_id, input_json, staged_at) VALUES (?, ?, ?)', jobId, '{}', NOW);
  const receiptKey = `${RUN_RECEIPT_KEY_PREFIXES[0]}${jobId}`;
  db.run('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)', receiptKey, '{}', NOW);
  return [
    { table: 'agent_snapshots', where: 'thread_key = ?', params: [threadKey] },
    {
      table: 'config_slack_public_context', where: 'workspace_id = ? AND channel_id = ? AND root_ts = ?',
      params: [conversation.workspaceId, conversation.channelId, threadTs],
    },
    {
      table: 'config_agent_thread_routes', where: 'workspace_id = ? AND channel_id = ? AND thread_ts = ?',
      params: [conversation.workspaceId, conversation.channelId, threadTs],
    },
    { table: 'ui_surfaces', where: 'id = ?', params: [surfaceId] },
    { table: 'turn_jobs', where: 'id = ?', params: [jobId] },
    { table: 'slack_turn_inputs', where: 'turn_job_id = ?', params: [jobId] },
    { table: 'app_settings', where: 'key = ?', params: [receiptKey] },
    presentation(stores.presentations, conversation, threadTs, `run_${n}`),
  ];
}

/** One settled conversation's rows in every registered table of a thread runner's storage. */
function seedThreadRunner(db: StateDb, conversation: ConversationChannel, n: number): Probe[] {
  const threadTs = threadTsOf(n);
  const jobs = new ThreadRunnerJobStore(db);
  const jobId = `job_${n}`;
  jobs.admit({ id: jobId, threadKey: runnerKey(conversation, threadTs), payload: { text: 'Plan my week' } }, NOW);
  jobs.settle(jobId, 'done', NOW);
  jobs.scheduleCleanup(jobId, undefined, 1);
  return [
    { table: 'runner_jobs', where: 'id = ?', params: [jobId] },
    presentation(new SlackRunPresentationStoreLogic(db), conversation, threadTs, `run_${n}`),
  ];
}

function runnerKey(conversation: ConversationChannel, threadTs: string): string {
  return slackAgentThreadKey({ ...conversation, threadTs }, { runtimeContract: 'chickpea-v1', ownerIncarnation: 1 });
}

const backends: ReadonlyArray<[string, () => StateDb]> = [
  ['Durable Object SQLite', () => new DoSqlStateDb(new FakeObjectStorage().asDurableObjectStorage())],
  ['Node SQLite', () => openStateDb(':memory:')],
];

for (const [backend, open] of backends) {
  test(`${backend}: a state-store purge deletes only its conversation's rows, and a repeat deletes nothing`, () => {
    const { db, stores } = standaloneStateStore(open());
    const seeded = CONVERSATIONS.map((conversation, n) => seedStateStore(db, stores, conversation, n));
    const registered = STATE_STORE_CONVERSATION_PURGES.flatMap((store) => store.tables);
    assert.deepEqual([...new Set(seeded[0]!.map((probe) => probe.table))].sort(), [...registered].sort(),
      'every registered table is seeded');

    assert.deepEqual(purgeSettledConversation(db, STATE_STORE_CONVERSATION_PURGES, TARGET),
      { outcome: 'purged', rows: seeded[0]!.length });
    assert.deepEqual(present(db, seeded[0]!), []);
    for (const probes of seeded.slice(1)) assert.deepEqual(present(db, probes), probes);
    assert.deepEqual(purgeSettledConversation(db, STATE_STORE_CONVERSATION_PURGES, TARGET), { outcome: 'purged', rows: 0 });
  });
}

test("a thread runner's purge deletes only its conversation's rows, and a repeat deletes nothing", () => {
  const db = threadRunnerDb();
  const seeded = CONVERSATIONS.map((conversation, n) => seedThreadRunner(db, conversation, n));
  const registered = THREAD_RUNNER_CONVERSATION_PURGES.flatMap((store) => store.tables);
  assert.deepEqual([...new Set(seeded[0]!.map((probe) => probe.table))].sort(), [...registered].sort(),
    'every registered table is seeded');

  assert.deepEqual(purgeSettledConversation(db, THREAD_RUNNER_CONVERSATION_PURGES, TARGET),
    { outcome: 'purged', rows: seeded[0]!.length });
  assert.deepEqual(present(db, seeded[0]!), []);
  for (const probes of seeded.slice(1)) assert.deepEqual(present(db, probes), probes);
  assert.deepEqual(purgeSettledConversation(db, THREAD_RUNNER_CONVERSATION_PURGES, TARGET), { outcome: 'purged', rows: 0 });
});

interface Hold<Context> {
  work: string;
  tables: readonly string[];
  hold(context: Context): void;
  settle(context: Context): void;
}

const TURN_TABLES = ['turn_jobs', 'slack_turn_inputs', 'app_settings'];
const HELD_TS = threadTsOf(9);
const STATE_STORE_HOLDS: ReadonlyArray<Hold<{ db: StateDb; stores: TagStateStores }>> = [
  {
    work: 'an undelivered turn',
    tables: TURN_TABLES,
    hold: ({ stores }) => stores.turnJobs.enqueue(turnJob(TARGET, HELD_TS, 'job_held')),
    settle: ({ stores }) => stores.turnJobs.markDelivered('job_held'),
  },
  {
    work: "a delivered turn still owing its 👀's removal",
    tables: TURN_TABLES,
    hold: ({ stores }) => {
      const job = turnJob(TARGET, HELD_TS, 'job_held');
      stores.turnJobs.enqueue({ ...job, midRunReceipt: { channelId: TARGET.channelId, messageTs: job.turn.messageTs, name: 'eyes' } });
      stores.turnJobs.markDelivered('job_held');
    },
    settle: ({ db }) => db.run("UPDATE turn_jobs SET progress_json = '{}' WHERE id = 'job_held'"),
  },
  {
    work: 'a turn parked for recovery whose dispatched run has not settled',
    tables: TURN_TABLES,
    hold: ({ db, stores }) => {
      stores.turnJobs.enqueue(turnJob(TARGET, HELD_TS, 'job_held'));
      stores.turnJobs.markRecoveryRequired('job_held', 'operator_reconciliation_required');
      db.run("UPDATE turn_jobs SET dispatch_receipt_json = '{}' WHERE id = 'job_held'");
    },
    settle: ({ db }) => db.run("UPDATE turn_jobs SET flue_settlement_json = '{}' WHERE id = 'job_held'"),
  },
  {
    work: 'a presentation awaiting repair',
    tables: ['slack_run_presentations'],
    hold: ({ stores }) => presentation(stores.presentations, TARGET, HELD_TS, 'run_held', false),
    settle: ({ stores }) => stores.presentations.settleUnstarted('run_held'),
  },
];

for (const { work, tables: held, hold, settle } of STATE_STORE_HOLDS) {
  test(`${work} holds the state-store purge, which deletes nothing until it settles`, (t) => {
    t.mock.method(console, 'error', () => {});
    const context = standaloneStateStore();
    const probes = seedStateStore(context.db, context.stores, TARGET, 0);
    hold(context);
    assert.deepEqual(purgeSettledConversation(context.db, STATE_STORE_CONVERSATION_PURGES, TARGET),
      { outcome: 'pending', tables: held });
    assert.deepEqual(present(context.db, probes), probes);
    settle(context);
    assert.equal(purgeSettledConversation(context.db, STATE_STORE_CONVERSATION_PURGES, TARGET).outcome, 'purged');
    assert.deepEqual(present(context.db, probes), []);
  });
}

test('a turn parked for recovery before it dispatched does not hold the purge', (t) => {
  t.mock.method(console, 'error', () => {});
  const { db, stores } = standaloneStateStore();
  stores.turnJobs.enqueue(turnJob(TARGET, HELD_TS, 'job_parked'));
  stores.turnJobs.markRecoveryRequired('job_parked', 'operator_reconciliation_required');
  assert.deepEqual(purgeSettledConversation(db, STATE_STORE_CONVERSATION_PURGES, TARGET), { outcome: 'purged', rows: 1 });
});

const RUNNER_HELD_KEY = runnerKey(TARGET, HELD_TS);
const THREAD_RUNNER_HOLDS: ReadonlyArray<Hold<ThreadRunnerJobStore>> = [
  {
    work: 'an admitted job',
    tables: ['runner_jobs'],
    hold: (jobs) => jobs.admit({ id: 'job_held', threadKey: RUNNER_HELD_KEY, payload: null }, NOW),
    settle: (jobs) => jobs.settle('job_held', 'released', NOW),
  },
  {
    work: 'a running job',
    tables: ['runner_jobs'],
    hold: (jobs) => {
      jobs.admit({ id: 'job_held', threadKey: RUNNER_HELD_KEY, payload: null }, NOW);
      jobs.markRunning('job_held');
    },
    settle: (jobs) => jobs.settle('job_held', 'recovery_required', NOW),
  },
  {
    work: 'a settled job owing its Slack interaction cleanup',
    tables: ['runner_jobs'],
    hold: (jobs) => {
      jobs.admit({ id: 'job_held', threadKey: RUNNER_HELD_KEY, payload: null }, NOW);
      jobs.settle('job_held', 'done', NOW);
    },
    settle: (jobs) => jobs.scheduleCleanup('job_held', undefined, 1),
  },
  {
    work: 'a terminal the state store has not recorded',
    tables: ['runner_jobs'],
    hold: (jobs) => {
      jobs.admit({ id: 'job_held', threadKey: RUNNER_HELD_KEY, payload: null }, NOW);
      jobs.settleTerminal('job_held', 'done', NOW);
      jobs.scheduleCleanup('job_held', undefined, 1);
    },
    settle: (jobs) => jobs.terminalSynced('job_held'),
  },
  {
    work: "a turn's active-work flag still to clear",
    tables: ['runner_jobs'],
    hold: (jobs) => {
      jobs.admit({ id: 'job_held', threadKey: RUNNER_HELD_KEY, payload: null }, NOW);
      jobs.settle('job_held', 'released', NOW);
      jobs.owesActiveClear('job_held', true);
    },
    settle: (jobs) => jobs.owesActiveClear('job_held', false),
  },
  {
    work: 'a stop whose abort is owed',
    tables: ['runner_jobs'],
    hold: (jobs) => jobs.recordStop(
      { turnJobId: 'job_stopped', runnerKey: RUNNER_HELD_KEY, executor: 'runner', attempts: 0 } as unknown as TurnStopNotice,
      { abort: 'owed', cascade: 'none' },
      NOW,
    ),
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

test("another conversation's work does not hold the purge", () => {
  const { db, stores } = standaloneStateStore();
  const probes = seedStateStore(db, stores, TARGET, 0);
  stores.turnJobs.enqueue(turnJob(NEIGHBORS[1]!, HELD_TS, 'job_neighbor'));
  assert.equal(purgeSettledConversation(db, STATE_STORE_CONVERSATION_PURGES, TARGET).outcome, 'purged');
  assert.deepEqual(present(db, probes), []);
  assert.ok(db.get("SELECT 1 AS present FROM turn_jobs WHERE id = 'job_neighbor'"));
});
