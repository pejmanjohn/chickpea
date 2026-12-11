/**
 * The setup that waits on an Agent a recipe created
 * (docs/design/agent-recipes.md, "Setup that waits on the Agent"): what the
 * recipe promised and Create could not do yet. It is stored in
 * `config_agents.pending_setup_json`, which only the dedicated store methods
 * read and write. Nothing here reads a store.
 */

export interface AgentPendingSetupSchedule {
  key: string;
  name: string;
  task: string;
  cron: string;
  timezone: string;
  post: 'always' | 'when_changed';
  services: string[];
}

/** One start of the waiting schedules, present while it is unresolved. Every value is frozen when it is written. */
export interface AgentPendingSetupActivation {
  /** Random, new for each start. Every later step of the start names it. */
  id: string;
  channelId: string;
  /** The creator who pressed start. */
  actorMembershipId: string;
  schedules: Array<{ key: string; scheduleId: string; requiredConnectionAccountIds: string[] }>;
}

export interface StoredAgentPendingSetup {
  version: 1;
  channelId?: string;
  services: Array<{ service: string; required: boolean }>;
  schedules: AgentPendingSetupSchedule[];
  activation?: AgentPendingSetupActivation;
}

/** What a read of the column answers: the record, and the Agent revision a write names. */
export interface AgentPendingSetupRead {
  agentRevision: number;
  pendingSetup: StoredAgentPendingSetup | null;
}

export type AgentPendingSetupWrite =
  | { outcome: 'written'; agentRevision: number; pendingSetup: StoredAgentPendingSetup | null }
  | {
      outcome: 'refused';
      /**
       * `revision_conflict`: the Agent changed since it was read.
       * `activation_unresolved`: a start is unresolved, and only its own steps may write.
       * `none`: the Agent has no record this build reads, so there is nothing to change.
       * `not_a_reduction`: the write adds or rewords something. A write may only
       * choose another Channel, remove a schedule or a service, record a start, or clear the record.
       * `agent_unavailable`: the Agent is archived or is not a user Agent.
       */
      reason: 'revision_conflict' | 'activation_unresolved' | 'none' | 'not_a_reduction' | 'agent_unavailable';
      agentRevision: number;
    };

const MAX_STORED_BYTES = 128 * 1024;
const MAX_ITEMS = 32;
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const TOP_LEVEL_KEYS = new Set(['version', 'channelId', 'services', 'schedules', 'activation']);
const SCHEDULE_KEYS = new Set(['key', 'name', 'task', 'cron', 'timezone', 'post', 'services']);
const ACTIVATION_KEYS = new Set(['id', 'channelId', 'actorMembershipId', 'schedules']);
const ACTIVATION_SCHEDULE_KEYS = new Set(['key', 'scheduleId', 'requiredConnectionAccountIds']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function isText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function isList(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length <= MAX_ITEMS;
}

function isUniqueTextList(value: unknown, max: number): value is string[] {
  return isList(value) && value.every((item) => isText(item, max)) && new Set(value).size === value.length;
}

/**
 * The record a value holds, or undefined when this build does not read it: a
 * version it does not know, a field it does not know, or a shape it would
 * have to guess at. A caller then treats the Agent as having no pending
 * setup and leaves the stored value as it is.
 */
export function readAgentPendingSetup(value: unknown): StoredAgentPendingSetup | undefined {
  if (!isRecord(value) || value.version !== 1 || !onlyKeys(value, TOP_LEVEL_KEYS)) return undefined;
  if (value.channelId !== undefined && !(typeof value.channelId === 'string' && OPAQUE_ID.test(value.channelId))) return undefined;
  if (!isList(value.services) || !isList(value.schedules)) return undefined;
  const services: StoredAgentPendingSetup['services'] = [];
  for (const entry of value.services) {
    if (!isRecord(entry) || !isText(entry.service, 200) || typeof entry.required !== 'boolean' ||
        Object.keys(entry).length !== 2) return undefined;
    services.push({ service: entry.service, required: entry.required });
  }
  if (new Set(services.map(({ service }) => service)).size !== services.length) return undefined;
  const schedules: AgentPendingSetupSchedule[] = [];
  for (const entry of value.schedules) {
    if (!isRecord(entry) || !onlyKeys(entry, SCHEDULE_KEYS) || Object.keys(entry).length !== SCHEDULE_KEYS.size ||
        !(typeof entry.key === 'string' && OPAQUE_ID.test(entry.key)) ||
        !isText(entry.name, 1_000) || !isText(entry.task, 64 * 1024) || !isText(entry.cron, 1_024) ||
        !isText(entry.timezone, 128) || (entry.post !== 'always' && entry.post !== 'when_changed') ||
        !isUniqueTextList(entry.services, 200)) return undefined;
    schedules.push({
      key: entry.key,
      name: entry.name,
      task: entry.task,
      cron: entry.cron,
      timezone: entry.timezone,
      post: entry.post,
      services: [...entry.services],
    });
  }
  const keys = new Set(schedules.map(({ key }) => key));
  if (keys.size !== schedules.length) return undefined;
  let activation: AgentPendingSetupActivation | undefined;
  if (value.activation !== undefined) {
    const raw = value.activation;
    if (!isRecord(raw) || !onlyKeys(raw, ACTIVATION_KEYS) || Object.keys(raw).length !== ACTIVATION_KEYS.size ||
        !(typeof raw.id === 'string' && OPAQUE_ID.test(raw.id)) ||
        !(typeof raw.channelId === 'string' && OPAQUE_ID.test(raw.channelId)) ||
        !(typeof raw.actorMembershipId === 'string' && OPAQUE_ID.test(raw.actorMembershipId)) ||
        !isList(raw.schedules)) return undefined;
    const started: AgentPendingSetupActivation['schedules'] = [];
    for (const entry of raw.schedules) {
      if (!isRecord(entry) || !onlyKeys(entry, ACTIVATION_SCHEDULE_KEYS) ||
          Object.keys(entry).length !== ACTIVATION_SCHEDULE_KEYS.size ||
          typeof entry.key !== 'string' || !keys.has(entry.key) ||
          !(typeof entry.scheduleId === 'string' && OPAQUE_ID.test(entry.scheduleId)) ||
          !isList(entry.requiredConnectionAccountIds) ||
          !entry.requiredConnectionAccountIds.every((id) => typeof id === 'string' && OPAQUE_ID.test(id))) return undefined;
      started.push({
        key: entry.key,
        scheduleId: entry.scheduleId,
        requiredConnectionAccountIds: [...new Set(entry.requiredConnectionAccountIds as string[])].sort(),
      });
    }
    if (new Set(started.map(({ key }) => key)).size !== started.length ||
        new Set(started.map(({ scheduleId }) => scheduleId)).size !== started.length) return undefined;
    // The destination a start froze is the record's own: a change of Channel is refused while a start is unresolved.
    if (raw.channelId !== value.channelId) return undefined;
    activation = { id: raw.id, channelId: raw.channelId, actorMembershipId: raw.actorMembershipId, schedules: started };
  }
  return {
    version: 1,
    ...(typeof value.channelId === 'string' ? { channelId: value.channelId } : {}),
    services,
    schedules,
    ...(activation ? { activation } : {}),
  };
}

/** The stored column's record: none for a row written before the column existed, and for a value this build does not read. */
export function parseAgentPendingSetup(stored: unknown): StoredAgentPendingSetup | undefined {
  if (typeof stored !== 'string' || stored.length === 0 || stored.length > MAX_STORED_BYTES) return undefined;
  try {
    return readAgentPendingSetup(JSON.parse(stored));
  } catch {
    return undefined;
  }
}

/** The text a record is stored as, or undefined when it is not a record this build would read back. */
export function storedAgentPendingSetup(value: unknown): string | undefined {
  const record = readAgentPendingSetup(value);
  if (!record) return undefined;
  const stored = JSON.stringify(record);
  return stored.length <= MAX_STORED_BYTES ? stored : undefined;
}

/** Nothing waits: no schedule, no listed account, and no start. Such a record is cleared, not stored. */
export function agentPendingSetupSettled(setup: StoredAgentPendingSetup): boolean {
  return setup.schedules.length === 0 && setup.services.length === 0 && !setup.activation;
}

const sameList = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

/**
 * Whether `next` only takes away from `current`: the same schedules and
 * services or fewer, each exactly as stored. A waiting schedule's text is not
 * edited, so no write may add or reword one. The Channel and the start are
 * the caller's to judge.
 */
export function agentPendingSetupReduces(current: StoredAgentPendingSetup, next: StoredAgentPendingSetup): boolean {
  const schedules = new Map(current.schedules.map((schedule) => [schedule.key, schedule]));
  const services = new Map(current.services.map((entry) => [entry.service, entry.required]));
  return next.schedules.every((schedule) => {
    const stored = schedules.get(schedule.key);
    return stored !== undefined && stored.name === schedule.name && stored.task === schedule.task &&
      stored.cron === schedule.cron && stored.timezone === schedule.timezone && stored.post === schedule.post &&
      sameList(stored.services, schedule.services);
  }) && next.services.every(({ service, required }) => services.get(service) === required);
}

/** The record without one schedule's waiting entry and its place in the start; the start goes when it lists nothing more. */
export function withoutPendingSchedules(
  setup: StoredAgentPendingSetup,
  keys: ReadonlySet<string>,
  options: { keepWaiting?: boolean } = {},
): StoredAgentPendingSetup {
  const { activation, ...rest } = setup;
  const started = activation?.schedules.filter(({ key }) => !keys.has(key)) ?? [];
  return {
    ...rest,
    schedules: options.keepWaiting ? setup.schedules : setup.schedules.filter(({ key }) => !keys.has(key)),
    ...(activation && started.length > 0 ? { activation: { ...activation, schedules: started } } : {}),
  };
}
