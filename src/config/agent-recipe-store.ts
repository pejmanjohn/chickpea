/**
 * The config store's side of Agent recipes (docs/design/agent-recipes.md):
 * Create's replay record, and the dedicated reads and writes of the setup
 * that waits on an Agent. Loaded on first use (ConfigStoreLogic, and
 * cloudflare.ts configRecipe), so none of it is on the reply path.
 *
 * `config_agents.pending_setup_json` is written here and nowhere else:
 * `updateAgent` does not name the column, so an edit from any build leaves it
 * as stored. Every write of it raises the Agent's revision, which is what a
 * conditional write names.
 */
import { alternativeAgentHandles, handlesOtherAgentsStore, normalizeAgentHandle } from '../slack/agent-presence/handles.ts';
import {
  agentPendingSetupReduces,
  agentPendingSetupSettled,
  parseAgentPendingSetup,
  readAgentPendingSetup,
  storedAgentPendingSetup,
  type AgentPendingSetupRead,
  type AgentPendingSetupWrite,
  type StoredAgentPendingSetup,
} from './agent-pending-setup.ts';
import { recipeRoutineId } from '../routines/ids.ts';
import { AgentExistsError, UnknownAgentError } from './errors.ts';
import { carryFunding, type AgentEditor, type AgentCreationFence, type ConfigStoreLogic } from './store.ts';
import type { AgentCreateInput } from './types.ts';

type RecipeConfigStore = Pick<ConfigStoreLogic, 'db' | 'scheduleRoute' | 'getAgent' | 'listUserAgents' | 'insertRecipeAgent'>;

/** The workspace is the installation's, the member the one the host handoff named, the request ID the host's. */
export interface AgentRecipeCreateKey {
  workspaceId: string;
  membershipId: string;
  requestId: string;
}

export interface AgentRecipeCreateRecord extends AgentRecipeCreateKey {
  /** SHA-256 of the whole request except `requestId`; a repeat with another digest is a conflict. */
  payloadDigest: string;
  agentId: string;
  createdAt: number;
  expiresAt: number;
  /** False once the Agent is deleted. The record stays, so a repeat still makes no second Agent. */
  exists: boolean;
}

export interface CreateAgentFromRecipeInput extends AgentRecipeCreateKey {
  payloadDigest: string;
  /** The request's own expiry, in ms. The record is kept for a day past it. */
  expiresAt: number;
  /** The compiled Agent. Its creator is the member, and its handle is replaced when another Agent stores it. */
  agent: AgentCreateInput;
  /** What the recipe promised and Create cannot do yet. It never holds a start. */
  pendingSetup: StoredAgentPendingSetup;
  creationFence?: AgentCreationFence;
}

/**
 * `replayed`: the key's record was already there, and nothing was written;
 * the caller compares its digest. `expired`: the request's own expiry has
 * passed, so nothing was written. A row may be deleted a day after that
 * expiry, and no request is admitted for its key by then.
 */
export type AgentRecipeCreateResult =
  | { outcome: 'created' | 'replayed'; record: AgentRecipeCreateRecord }
  | { outcome: 'expired' };

/** A row is deleted once its request expired this long ago; the margin allows for clock difference. */
export const AGENT_RECIPE_CREATE_RETENTION_MS = 24 * 60 * 60 * 1_000;
const PRUNE_BATCH = 100;
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const DIGEST = /^[a-f0-9]{64}$/;

function validKey(key: AgentRecipeCreateKey): boolean {
  return [key.workspaceId, key.membershipId, key.requestId].every((value) => typeof value === 'string' && OPAQUE_ID.test(value));
}

function readCreate(store: RecipeConfigStore, key: AgentRecipeCreateKey): AgentRecipeCreateRecord | null {
  const row = store.db.get(
    `SELECT c.payload_digest, c.agent_id, c.created_at, c.expires_at, a.id AS live_agent_id
     FROM config_agent_recipe_creates c
     LEFT JOIN config_agents a ON a.id = c.agent_id
     WHERE c.workspace_id = ? AND c.membership_id = ? AND c.request_id = ?`,
    key.workspaceId, key.membershipId, key.requestId,
  );
  if (!row) return null;
  return {
    workspaceId: key.workspaceId,
    membershipId: key.membershipId,
    requestId: key.requestId,
    payloadDigest: String(row.payload_digest),
    agentId: String(row.agent_id),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    exists: row.live_agent_id !== null && row.live_agent_id !== undefined,
  };
}

export function getAgentRecipeCreate(store: RecipeConfigStore, key: AgentRecipeCreateKey): AgentRecipeCreateRecord | null {
  if (!validKey(key)) throw new Error('Agent recipe create key is invalid');
  return readCreate(store, key);
}

function constraintOn(error: unknown, table: string): boolean {
  return error instanceof Error && /UNIQUE constraint failed|PRIMARY KEY constraint failed/.test(error.message) &&
    error.message.includes(`${table}.`);
}

export function createAgentFromRecipe(store: RecipeConfigStore, input: CreateAgentFromRecipeInput): AgentRecipeCreateResult {
  const setup = readAgentPendingSetup(input.pendingSetup);
  if (!validKey(input) || !DIGEST.test(input.payloadDigest) || !Number.isSafeInteger(input.expiresAt) ||
      input.expiresAt < 0 || !setup || setup.activation) {
    throw new Error('Agent recipe create is invalid');
  }
  if (input.agent.creatorMembershipId !== input.membershipId || !input.agent.slackPresence ||
      (input.agent.kind !== undefined && input.agent.kind !== 'user')) {
    throw new Error('A recipe creates a user Agent that its member owns, with a handle');
  }
  // A record is written only as text this build reads back: one too large to read would be an Agent with no setup.
  const pendingSetup = agentPendingSetupSettled(setup) ? null : storedAgentPendingSetup(setup);
  if (pendingSetup === undefined) throw new Error('Agent recipe create is invalid');
  try {
    return store.db.transaction((): AgentRecipeCreateResult => {
      const now = Date.now();
      if (input.expiresAt <= now) return { outcome: 'expired' };
      // Read again inside the transaction: a repeat answers from the record and writes nothing.
      const recorded = readCreate(store, input);
      if (recorded) return { outcome: 'replayed', record: recorded };
      const presence = input.agent.slackPresence!;
      const requested = normalizeAgentHandle(presence.requestedHandle || presence.normalizedHandle);
      const taken = handlesOtherAgentsStore(store.listUserAgents(), input.agent.id);
      const handle = taken.has(requested) ? alternativeAgentHandles(requested, taken, 1)[0] : requested;
      if (!handle) throw new Error('No free Agent handle was found');
      store.insertRecipeAgent(
        { ...input.agent, slackPresence: { ...presence, requestedHandle: handle, normalizedHandle: handle } },
        pendingSetup,
        input.creationFence,
      );
      store.db.run(
        `INSERT INTO config_agent_recipe_creates (
          workspace_id, membership_id, request_id, payload_digest, agent_id, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        input.workspaceId, input.membershipId, input.requestId, input.payloadDigest, input.agent.id, now, input.expiresAt,
      );
      // No request is admitted for a key after its expiry, so a row this old can answer nothing.
      store.db.run(
        `DELETE FROM config_agent_recipe_creates WHERE rowid IN (
           SELECT rowid FROM config_agent_recipe_creates WHERE expires_at < ? ORDER BY expires_at LIMIT ?
         )`,
        now - AGENT_RECIPE_CREATE_RETENTION_MS, PRUNE_BATCH,
      );
      return { outcome: 'created', record: readCreate(store, input)! };
    });
  } catch (error) {
    // Two requests with one key raced: the primary key refused this one, its
    // transaction rolled back with its Agent, and it answers from the first.
    if (constraintOn(error, 'config_agent_recipe_creates')) {
      const first = readCreate(store, input);
      if (first) return { outcome: 'replayed', record: first };
    }
    if (constraintOn(error, 'config_agents')) throw new AgentExistsError(input.agent.id);
    throw error;
  }
}

function pendingSetupRow(store: RecipeConfigStore, agentId: string): { revision: number; stored: unknown } {
  const row = store.db.get('SELECT revision, pending_setup_json FROM config_agents WHERE id = ?', agentId);
  if (!row) throw new UnknownAgentError(agentId);
  return { revision: Number(row.revision), stored: row.pending_setup_json };
}

export function getAgentPendingSetup(store: RecipeConfigStore, agentId: string): AgentPendingSetupRead {
  const row = pendingSetupRow(store, agentId);
  return { agentRevision: row.revision, pendingSetup: parseAgentPendingSetup(row.stored) ?? null };
}

/** Writes the column and raises the Agent's revision. The caller holds the transaction and has made its checks. */
function writePendingSetup(
  store: RecipeConfigStore,
  agentId: string,
  revision: number,
  record: StoredAgentPendingSetup,
  editor: AgentEditor,
): AgentPendingSetupRead | undefined {
  const pendingSetup = agentPendingSetupSettled(record) ? null : record;
  const written = store.db.run(
    'UPDATE config_agents SET pending_setup_json = ?, revision = revision + 1 WHERE id = ? AND revision = ?',
    pendingSetup ? JSON.stringify(pendingSetup) : null, agentId, revision,
  );
  if (written.changes === 1) carryFunding(store.db, agentId, revision, editor);
  return written.changes === 1 ? { agentRevision: revision + 1, pendingSetup } : undefined;
}

export function updateAgentPendingSetup(
  store: RecipeConfigStore,
  agentId: string,
  pendingSetup: StoredAgentPendingSetup | null,
  expectedRevision: number,
  editor: AgentEditor,
): AgentPendingSetupWrite {
  return store.db.transaction(() => {
    const agent = store.getAgent(agentId);
    const refused = (reason: Extract<AgentPendingSetupWrite, { outcome: 'refused' }>['reason']): AgentPendingSetupWrite =>
      ({ outcome: 'refused', reason, agentRevision: agent.revision });
    if (agent.kind !== 'user' || agent.lifecycle === 'archived') return refused('agent_unavailable');
    if (agent.revision !== expectedRevision) return refused('revision_conflict');
    // A value this build does not read is left as stored.
    const current = parseAgentPendingSetup(pendingSetupRow(store, agentId).stored);
    if (!current) return refused('none');
    if (current.activation) return refused('activation_unresolved');
    const next = pendingSetup === null
      ? { version: 1 as const, services: [], schedules: [] }
      : readAgentPendingSetup(pendingSetup);
    // A start is the creator's alone, and it names at least one schedule.
    // Nor one too large to read back: recording a start adds to the text.
    if (!next || !agentPendingSetupReduces(current, next) || storedAgentPendingSetup(next) === undefined || (next.activation && (
      next.activation.schedules.length === 0 || next.activation.actorMembershipId !== agent.creatorMembershipId))) {
      return refused('not_a_reduction');
    }
    // A start names only the routines derived for it here, so no record ever
    // names a routine of another Agent, another start or another schedule.
    const start = next.activation;
    if (start && store.scheduleRoute(agentId, start.actorMembershipId) === 'unavailable') return refused('agent_unavailable');
    if (start && !(agent.credentialIncarnation && start.schedules.every(({ key, scheduleId }) =>
      scheduleId === recipeRoutineId(agentId, agent.credentialIncarnation!, start.id, key)))) {
      return refused('not_a_reduction');
    }
    const written = writePendingSetup(store, agentId, agent.revision, next, editor);
    return written ? { outcome: 'written', ...written } : refused('revision_conflict');
  });
}

/**
 * The record of an Agent whose start `activationId` is still unresolved, or
 * undefined: the Agent is gone, the record is, or the start was resolved,
 * cancelled or replaced. The fence of every later step of a start.
 */
export function readActivation(
  store: RecipeConfigStore,
  agentId: string,
  activationId: string,
): { revision: number; setup: StoredAgentPendingSetup & { activation: NonNullable<StoredAgentPendingSetup['activation']> } } | undefined {
  const row = store.db.get('SELECT revision, pending_setup_json FROM config_agents WHERE id = ?', agentId);
  const setup = row ? parseAgentPendingSetup(row.pending_setup_json) : undefined;
  if (!row || !setup?.activation || setup.activation.id !== activationId) return undefined;
  return { revision: Number(row.revision), setup: { ...setup, activation: setup.activation } };
}

/** In the caller's transaction, after `readActivation`: the record a step of that start leaves. */
export function writeActivationStep(
  store: RecipeConfigStore,
  agentId: string,
  revision: number,
  record: StoredAgentPendingSetup,
): AgentPendingSetupRead {
  const written = writePendingSetup(store, agentId, revision, record, 'system');
  if (!written) throw new Error(`Agent ${agentId} changed`);
  return written;
}

export type ConfigRecipeRpcRequest =
  | { kind: 'get_pending_setup'; agentId: string }
  | { kind: 'update_pending_setup'; agentId: string; pendingSetup: StoredAgentPendingSetup | null; expectedRevision: number; editor?: AgentEditor }
  | { kind: 'get_create'; key: AgentRecipeCreateKey }
  | { kind: 'create_agent'; input: CreateAgentFromRecipeInput };

export type ConfigRecipeRpcResponse =
  | { kind: 'pending_setup'; read: AgentPendingSetupRead }
  | { kind: 'pending_setup_write'; write: AgentPendingSetupWrite }
  | { kind: 'create'; record: AgentRecipeCreateRecord | null }
  | { kind: 'created'; result: AgentRecipeCreateResult };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The request is read as untrusted: its envelope and its IDs are checked before any method runs. */
export function executeConfigRecipeRequest(store: RecipeConfigStore, request: ConfigRecipeRpcRequest): ConfigRecipeRpcResponse {
  const invalid = () => new Error('Agent recipe request is invalid');
  const envelope: unknown = request;
  if (!isRecord(envelope)) throw invalid();
  const agentId = (value: unknown): string => {
    if (typeof value !== 'string' || !OPAQUE_ID.test(value)) throw invalid();
    return value;
  };
  switch (request.kind) {
    case 'get_pending_setup':
      return { kind: 'pending_setup', read: getAgentPendingSetup(store, agentId(request.agentId)) };
    case 'update_pending_setup':
      if ((request.editor !== undefined && !request.editor) || !Number.isSafeInteger(request.expectedRevision) ||
          (request.pendingSetup !== null && !isRecord(request.pendingSetup))) throw invalid();
      return {
        kind: 'pending_setup_write',
        write: updateAgentPendingSetup(store, agentId(request.agentId), request.pendingSetup,
          request.expectedRevision, request.editor ?? 'unverified'),
      };
    case 'get_create':
      if (!isRecord(request.key)) throw invalid();
      return { kind: 'create', record: getAgentRecipeCreate(store, request.key) };
    case 'create_agent':
      if (!isRecord(request.input) || !isRecord(request.input.agent) || typeof request.input.agent.id !== 'string') throw invalid();
      return { kind: 'created', result: createAgentFromRecipe(store, request.input) };
    default:
      throw invalid();
  }
}
