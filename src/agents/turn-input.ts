import { hasImplicitKeys, rememberImplicitKeys } from './turn-selections.ts';
import { cloudflareWorkerVersionId } from '../config/cloudflare-version.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import { loadConnectorDetails, preloadManagedConnectionDetails } from '../connections/catalog/index.ts';
import { sha256Hex } from '../security/digest.ts';
import type { FlueObservationTarget, FlueTurnObservationV1 } from '../slack/turn-job-types.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import { webTurnAwaitsSupport } from '../slack/web-conversation-support.ts';
import { ResidencyHold, residencyHoldMs } from '../state/residency-hold.ts';
import {
  FLUE_CLOUDFLARE_EXTENSION_BRAND,
  installationAgentObject,
  reportAgentObjectCall,
} from './cloudflare-extension.ts';
import { CHICKPEA_SLACK_AGENT_NAME } from './names.ts';
import {
  deriveRuntimePlanInstanceId,
  isRuntimePlanInstanceId,
  parseRuntimePlanV2,
  runtimePlanInstanceIdMatches,
  type AdmittedRuntimePlanData,
  type RuntimePlanV2,
} from './runtime-plan.ts';
import { parseTurnEnvelope, type TurnEnvelopeV1 } from './turn-envelope.ts';

/**
 * A Flue thread outlives any speaker, plan and memory. Stage each frozen input
 * by TurnJob before dispatch. Creation data is fixed and deliveries enter the
 * transcript. The first render needs synchronous access before async hooks.
 * Cloudflare uses Agent SQLite. Node uses process memory and the host DB.
 */
export const SLACK_TURN_INPUT_SCHEMA_VERSION = 1 as const;
/**
 * A web turn stages under its own version. An older Agent object refuses it,
 * and this one refuses a web turn an older host staged as a Slack turn's.
 */
export const WEB_TURN_INPUT_SCHEMA_VERSION = 2 as const;

function turnInputSchemaVersion(plan: { conversation: { channelId: string } }): SlackTurnInputV1['schemaVersion'] {
  return isWebConversationId(plan.conversation.channelId)
    ? WEB_TURN_INPUT_SCHEMA_VERSION
    : SLACK_TURN_INPUT_SCHEMA_VERSION;
}

/** Agent memory bodies are capped at 64 KiB; this leaves room for framing. */
export const MAX_MEMORY_BLOCK_BYTES = 80 * 1024;
/** Stays under Durable Object SQLite's 2 MB row limit. */
const MAX_TURN_INPUT_BYTES = 1_500_000;
/** Staged inputs kept per instance (one thread): enough for retries and recovery. */
export const MAX_STAGED_TURN_INPUTS = 64;
const MAX_TURN_JOB_ID_CHARS = 200;

interface StageCandidate {
  build: string;
  early: EarlyReference;
}

export interface EarlyReference {
  executionId: string;
  permit: 1;
  expiresAt: number;
  attachBy: number;
  lastInputAt: number;
  digests: ReturnType<typeof import('./submission-digest.ts').submissionDigests>;
}

export function parseEarlyReference(value: unknown): EarlyReference {
  const record = exactRecord(value, 'engine start', ['executionId', 'permit', 'expiresAt', 'attachBy', 'lastInputAt', 'digests']);
  const keys = ['instructions', 'tools', 'user', 'signals', 'roster', 'order', 'schemas'];
  const digests = exactRecord(record.digests, 'submission digests', keys);
  if (typeof record.executionId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(record.executionId) ||
      record.permit !== 1 || ![record.expiresAt, record.attachBy, record.lastInputAt].every(Number.isSafeInteger) ||
      Number(record.lastInputAt) <= 0 || Number(record.lastInputAt) >= 8.64e15 ||
      Number(record.attachBy) <= 0 || Number(record.attachBy) >= Number(record.expiresAt) ||
      keys.some(k => typeof digests[k] !== 'string' || !/^[a-f0-9]{64}$/.test(digests[k]))) {
    throw new Error('Invalid early engine reference.');
  }
  return value as EarlyReference;
}

export interface SlackTurnInputV1 {
  early?: EarlyReference;
  schemaVersion: typeof SLACK_TURN_INPUT_SCHEMA_VERSION | typeof WEB_TURN_INPUT_SCHEMA_VERSION;
  turnJobId: string;
  instanceId: string;
  /** Kept as admitted; parsing re-validates it against its harness revision. */
  runtimePlan: AdmittedRuntimePlanData;
  /** This turn's Agent memory block, an instruction while the thread's context lacks it (thread-memory.ts). */
  memoryBlock?: string;
  submissionId?: string;
  observation?: FlueTurnObservationV1;
  turnEnvelope?: TurnEnvelopeV1;
  /** Optional private prediction. Never part of the Flue signal or its idempotency key. */
  shadow?: import('./submission-digest.ts').SubmissionShadow;
}

export interface SlackTurnInput {
  early?: EarlyReference;
  turnJobId: string;
  instanceId: string;
  runtimePlan: RuntimePlanV2;
  memoryBlock?: string;
  submissionId?: string;
  observation?: FlueTurnObservationV1;
  turnEnvelope?: TurnEnvelopeV1;
  /** Validated at the independent capture. A malformed prediction cannot reject a turn. */
  shadow?: unknown;
}

export function createSlackTurnInput(input: {
  /** A level only a test names. */
  webConversationLevel?: number | undefined;
  turnJobId: string;
  instanceId: string;
  runtimePlan: RuntimePlanV2 | AdmittedRuntimePlanData;
  memoryBlock?: string | undefined;
  submissionId?: string | undefined;
  observation?: FlueTurnObservationV1 | undefined;
  turnEnvelope?: TurnEnvelopeV1 | undefined;
}): SlackTurnInputV1 {
  const record: SlackTurnInputV1 = {
    schemaVersion: turnInputSchemaVersion(input.runtimePlan),
    turnJobId: input.turnJobId,
    instanceId: input.instanceId,
    runtimePlan: structuredClone(input.runtimePlan) as AdmittedRuntimePlanData,
    ...(input.memoryBlock ? { memoryBlock: input.memoryBlock } : {}),
    ...(input.submissionId ? { submissionId: input.submissionId } : {}),
    ...(input.observation ? { observation: structuredClone(input.observation) } : {}),
    ...(input.turnEnvelope ? { turnEnvelope: structuredClone(input.turnEnvelope) } : {}),
  };
  parseSlackTurnInput(record, input.webConversationLevel);
  if (hasImplicitKeys(input.runtimePlan)) rememberImplicitKeys(record.runtimePlan);
  return record;
}

/**
 * The submission id Flue gives a dispatch that carries an idempotency key.
 * Flue documents the derivation as a frozen wire format;
 * `tests/sandbox-workspace-task.test.ts` checks it against a real receipt.
 */
export async function keyedSubmissionId(agentName: string, instanceId: string, idempotencyKey: string): Promise<string> {
  const digest = await sha256Hex(`flue-submission-key\n${agentName}\n${instanceId}\n${idempotencyKey}`);
  return `sub_ik_${digest.slice(0, 32)}`;
}

export function slackTurnSubmissionId(instanceId: string, turnJobId: string): Promise<string> {
  return keyedSubmissionId(CHICKPEA_SLACK_AGENT_NAME, instanceId, turnJobId);
}

export function serializeSlackTurnInput(input: SlackTurnInputV1): string {
  const json = JSON.stringify(input);
  if (new TextEncoder().encode(json).byteLength > MAX_TURN_INPUT_BYTES) {
    if (input.shadow !== undefined) {
      const { shadow: _, ...original } = input;
      return serializeSlackTurnInput(original);
    }
    throw new Error('Slack turn input is too large to stage.');
  }
  return json;
}

/** Strict: an input this release cannot read fails the turn rather than guessing. */
export function parseSlackTurnInput(value: unknown, webConversationLevel?: number): SlackTurnInput {
  const parsed = typeof value === 'string' ? JSON.parse(value) as unknown : value;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Slack turn input must be an object.');
  }
  const record = exactRecord(parsed, 'Slack turn input', [
    'schemaVersion', 'turnJobId', 'instanceId', 'runtimePlan', 'memoryBlock',
    'submissionId', 'observation', 'turnEnvelope', 'shadow', 'early',
  ]);
  if (record.schemaVersion !== SLACK_TURN_INPUT_SCHEMA_VERSION &&
      record.schemaVersion !== WEB_TURN_INPUT_SCHEMA_VERSION) {
    throw new Error('Slack turn input schemaVersion is unsupported.');
  }
  const turnJobId = validTurnJobId(record.turnJobId);
  if (!isRuntimePlanInstanceId(record.instanceId)) {
    throw new Error('Slack turn input instanceId is invalid.');
  }
  const runtimePlan = parseRuntimePlanV2(record.runtimePlan);
  if (runtimePlan.conversation.surface === 'test') throw new Error('A Slack turn cannot run a test run plan.');
  if (record.schemaVersion !== turnInputSchemaVersion(runtimePlan)) {
    throw new Error('Slack turn input schemaVersion does not match its conversation.');
  }
  if (webTurnAwaitsSupport(runtimePlan.conversation.channelId, webConversationLevel)) {
    throw new Error('This build cannot run a turn in a web conversation.');
  }
  if (!runtimePlanInstanceIdMatches(runtimePlan, record.instanceId)) {
    throw new Error('Slack turn input plan belongs to another instance.');
  }
  let memoryBlock: string | undefined;
  if (record.memoryBlock !== undefined) {
    if (typeof record.memoryBlock !== 'string' || record.memoryBlock.length === 0 ||
        new TextEncoder().encode(record.memoryBlock).byteLength > MAX_MEMORY_BLOCK_BYTES) {
      throw new Error('Slack turn input memoryBlock is invalid.');
    }
    memoryBlock = record.memoryBlock;
  }
  const submissionId = record.submissionId === undefined
    ? undefined
    : boundedString(record.submissionId, 'submissionId', MAX_TURN_JOB_ID_CHARS);
  const observation = record.observation === undefined ? undefined : parseStagedObservation(record.observation);
  const turnEnvelope = record.turnEnvelope === undefined ? undefined : parseTurnEnvelope(record.turnEnvelope);
  return {
    turnJobId,
    instanceId: record.instanceId,
    runtimePlan,
    ...(record.early === undefined ? {} : { early: parseEarlyReference(record.early) }),
    ...(record.shadow === undefined ? {} : { shadow: record.shadow }),
    ...(memoryBlock ? { memoryBlock } : {}),
    ...(submissionId ? { submissionId } : {}),
    ...(observation ? { observation } : {}),
    ...(turnEnvelope ? { turnEnvelope } : {}),
  };
}

export function validTurnJobId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TURN_JOB_ID_CHARS) {
    throw new Error('Slack turn input turnJobId is invalid.');
  }
  return value;
}

function parseStagedObservation(value: unknown): FlueTurnObservationV1 {
  const record = exactRecord(value, 'Slack turn input observation', [
    'generation', 'workCorrelation', 'harnessRevision', 'configurationRevision', 'executor', 'runnerKey',
  ]);
  const observation: FlueTurnObservationV1 = {
    generation: boundedString(record.generation, 'observation generation', 256),
  };
  if (record.workCorrelation !== undefined) {
    const correlation = exactRecord(record.workCorrelation, 'Slack turn input work correlation', [
      'runId', 'runExecutionId', 'mode',
    ]);
    if (correlation.mode !== 'observe' && correlation.mode !== 'enforce') {
      throw new Error('Slack turn input work correlation mode is invalid.');
    }
    observation.workCorrelation = {
      runId: boundedString(correlation.runId, 'work correlation runId', 128),
      runExecutionId: boundedString(correlation.runExecutionId, 'work correlation runExecutionId', 128),
      mode: correlation.mode,
    };
  }
  if (record.harnessRevision !== undefined) {
    const revision = boundedString(record.harnessRevision, 'observation harnessRevision', 64);
    if (!/^[a-f0-9]{64}$/.test(revision)) throw new Error('Slack turn input observation harnessRevision is invalid.');
    observation.harnessRevision = revision;
  }
  if (record.configurationRevision !== undefined) {
    const revision = exactRecord(record.configurationRevision, 'Slack turn input configuration revision', [
      'agent', 'channel',
    ]);
    observation.configurationRevision = {
      agent: positiveInteger(revision.agent, 'configuration revision agent'),
      ...(revision.channel === undefined ? {} : { channel: positiveInteger(revision.channel, 'configuration revision channel') }),
    };
  }
  if (record.executor !== undefined || record.runnerKey !== undefined) {
    if (record.executor !== 'runner') throw new Error('Slack turn input observation executor is invalid.');
    observation.executor = 'runner';
    observation.runnerKey = boundedString(record.runnerKey, 'observation runnerKey', 512);
  }
  return observation;
}

function exactRecord(value: unknown, label: string, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new Error(`${label} has an unknown field: ${key}.`);
  }
  return record;
}

function boundedString(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new Error(`Slack turn input ${label} is invalid.`);
  }
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new Error(`Slack turn input ${label} is invalid.`);
  }
  return Number(value);
}

/** Minimal structural view of Durable Object (and test) SQLite storage. */
export interface TurnInputSql {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

const TURN_INPUT_TABLE = 'chickpea_turn_inputs';
const TURN_INPUT_SUBMISSION_TABLE = 'chickpea_turn_input_submissions';

function ensureTurnInputTable(sql: TurnInputSql, implicitKeys = false): void {
  // Released Agents read input_json strictly and ignore other columns. Only
  // an implicit stage needs the extra column, including on existing tables.
  const columns = implicitKeys ? sql.exec(`PRAGMA table_info(${TURN_INPUT_TABLE})`).toArray() : undefined;
  if (columns?.length) {
    if (!columns.some(row => row.name === 'implicit_keys')) {
      sql.exec(`ALTER TABLE ${TURN_INPUT_TABLE} ADD COLUMN implicit_keys INTEGER`);
    }
  } else sql.exec(
    `CREATE TABLE IF NOT EXISTS ${TURN_INPUT_TABLE} (
      turn_job_id TEXT PRIMARY KEY,
      input_json TEXT NOT NULL,
      staged_at INTEGER NOT NULL${implicitKeys ? ', implicit_keys INTEGER' : ''}
    )`,
  );
  sql.exec(
    `CREATE TABLE IF NOT EXISTS ${TURN_INPUT_SUBMISSION_TABLE} (
      submission_id TEXT PRIMARY KEY,
      turn_job_id TEXT NOT NULL
    )`,
  );
}

/**
 * Agent-object side of staging. The first write for a TurnJob wins: its plan
 * is frozen, and a retry must see what the first attempt dispatched against.
 */
export function writeStagedTurnInput(
  sql: TurnInputSql,
  json: string,
  now: number,
  webConversationLevel?: number,
  implicitKeys = false,
): SlackTurnInput {
  const input = parseSlackTurnInput(json, webConversationLevel);
  ensureTurnInputTable(sql, implicitKeys);
  // A first write binds the evidence atomically, never adding it on replay.
  sql.exec(
    `INSERT INTO ${TURN_INPUT_TABLE} (turn_job_id, input_json, staged_at${implicitKeys ? ', implicit_keys' : ''})
     VALUES (?, ?, ?${implicitKeys ? ', 1' : ''}) ON CONFLICT(turn_job_id) DO NOTHING`,
    input.turnJobId, json, now,
  );
  if (input.early) {
    const held = readStagedTurnInputJson(sql, input.turnJobId);
    if (!held || JSON.stringify(parseSlackTurnInput(held).early) !== JSON.stringify(input.early)) {
      throw new Error('Conflicting early engine stage.');
    }
  }
  if (input.submissionId) {
    sql.exec(
      `INSERT INTO ${TURN_INPUT_SUBMISSION_TABLE} (submission_id, turn_job_id) VALUES (?, ?)
       ON CONFLICT(submission_id) DO NOTHING`,
      input.submissionId, input.turnJobId,
    );
  }
  sql.exec(
    `DELETE FROM ${TURN_INPUT_TABLE} WHERE turn_job_id NOT IN (
       SELECT turn_job_id FROM ${TURN_INPUT_TABLE} ORDER BY staged_at DESC, rowid DESC LIMIT ?
     )`,
    MAX_STAGED_TURN_INPUTS,
  );
  sql.exec(
    `DELETE FROM ${TURN_INPUT_SUBMISSION_TABLE} WHERE turn_job_id NOT IN (
       SELECT turn_job_id FROM ${TURN_INPUT_TABLE}
     )`,
  );
  return input;
}

/** The toolkits of every staged input's managed connections, read without parsing the inputs. */
export function stagedConnectionToolkits(sql: TurnInputSql): string[] {
  ensureTurnInputTable(sql);
  return sql.exec(
    `SELECT DISTINCT json_extract(connection.value, '$.toolkit') AS toolkit
     FROM ${TURN_INPUT_TABLE}, json_each(input_json, '$.runtimePlan.managedConnections') AS connection`,
  ).toArray().flatMap(({ toolkit }) => typeof toolkit === 'string' ? [toolkit] : []);
}

function stagedRow(sql: TurnInputSql, turnJobId: string) {
  ensureTurnInputTable(sql);
  return sql.exec(
    `SELECT * FROM ${TURN_INPUT_TABLE} WHERE turn_job_id = ?`,
    turnJobId,
  ).toArray()[0];
}

export function readStagedTurnInputJson(sql: TurnInputSql, turnJobId: string): string | undefined {
  const row = stagedRow(sql, turnJobId);
  return typeof row?.input_json === 'string' ? row.input_json : undefined;
}

export function readStagedTurnInputJsonBySubmission(sql: TurnInputSql, submissionId: string): string | undefined {
  ensureTurnInputTable(sql);
  const row = sql.exec(
    `SELECT inputs.input_json AS input_json FROM ${TURN_INPUT_SUBMISSION_TABLE} submissions
       JOIN ${TURN_INPUT_TABLE} inputs ON inputs.turn_job_id = submissions.turn_job_id
     WHERE submissions.submission_id = ?`,
    submissionId,
  ).toArray()[0];
  return typeof row?.input_json === 'string' ? row.input_json : undefined;
}

interface AgentObjectInstance {
  ctx: { storage: { sql: TurnInputSql } };
  env: Record<string, unknown> | undefined;
  fetch(request: Request): Promise<Response>;
  onStart?(props?: unknown): unknown;
}

type AgentObjectClass = new (...args: never[]) => object;

/** Each Slack thread Agent object's hold, kept off the instance Flue and the Agents SDK own. */
const conversationHolds = new WeakMap<object, ResidencyHold>();

export const slackThreadCloudflareExtension = {
  base: (Base: AgentObjectClass): AgentObjectClass =>
    class ChickpeaSlackThreadObject extends (
      installationAgentObject(Base) as new (...args: never[]) => AgentObjectInstance
    ) {
      /** Prime code before staging. Only SDK constructor schema setup can write on activation. */
      async chickpeaWake(sentAt?: unknown, turnJobId?: unknown, workspace?: 'direct', history?: true): Promise<true | 'direct' | 'history' | void> {
        void import('./wake-imports.ts').then(m => m.primeAgent(!!this.env?.CHICKPEA_NATIVE_ENGINES)).catch(() => undefined);
        reportAgentObjectCall(this, 'wake', {
          sentAt: typeof sentAt === 'number' ? sentAt : undefined,
          turnJobId: typeof turnJobId === 'string' ? turnJobId : undefined,
        });
        return history === true ? 'history' : workspace === 'direct' ? 'direct' : true;
      }

      /**
       * Host RPC: stage one turn's input before its dispatch, and load the
       * connector details its render reads. `sentAt` is the runner's clock
       * before it addressed this object, for `agent_boot`.
       */
      async chickpeaStageTurnInput(json: string, sentAt?: unknown, shadow?: SlackTurnInputV1['shadow'],
        candidate?: StageCandidate, implicitKeys?: true): Promise<string | void> {
        if (typeof json !== 'string') throw new Error('Slack turn input must be serialized.');
        const build = cloudflareWorkerVersionId(this.env);
        // Old objects ignore the fourth argument. Only a matching reader may
        // insert the required reference into its strict, first-write payload.
        if (candidate?.build) {
          if (build === candidate.build) {
            json = serializeSlackTurnInput({ ...JSON.parse(json), early: parseEarlyReference(candidate.early) });
          }
        }
        if (shadow) {
          try {
            const { parseSubmissionShadow } = await import('./submission-digest.ts');
            json = serializeSlackTurnInput({ ...JSON.parse(json), shadow: parseSubmissionShadow(shadow) });
          } catch {
            // Keep the original stage if the private extension cannot be encoded.
          }
        }
        const input = writeStagedTurnInput(this.ctx.storage.sql, json, Date.now(), undefined, implicitKeys === true);
        reportAgentObjectCall(this, 'stage', {
          sentAt: typeof sentAt === 'number' ? sentAt : undefined,
          turnJobId: input.turnJobId,
        });
        await preloadManagedConnectionDetails(input.runtimePlan.managedConnections);
        return build;
      }

      /**
       * Where the deployment sets a residency hold, a turn's requests (its
       * dispatch, each read of its reply) hold the object in memory for its
       * window after the last, so a follow-up in the thread finds it warm.
       * Unlike the runner, the object cannot tell a person's turn from an
       * Agent's ask; both come from its one thread.
       */
      fetch(request: Request): Promise<Response> {
        const hold = conversationHolds.get(this) ?? new ResidencyHold(residencyHoldMs(this.env));
        conversationHolds.set(this, hold);
        hold.holdFrom(Date.now());
        return super.fetch(request);
      }

      /**
       * An object evicted after staging resumes its submissions without a new
       * staging, so its start loads what the staged inputs' renders read. A
       * failure leaves the render to fail its turn, which retries.
       */
      async onStart(props?: unknown): Promise<unknown> {
        await loadConnectorDetails(stagedConnectionToolkits(this.ctx.storage.sql)).catch(() => undefined);
        return super.onStart?.(props);
      }
    },
  [FLUE_CLOUDFLARE_EXTENSION_BRAND]: true as const,
};

interface AgentObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): {
    chickpeaWake(sentAt: number, turnJobId?: string, workspace?: 'direct', history?: true): Promise<true | 'direct' | 'history' | void>;
    chickpeaStageTurnInput(json: string, sentAt: number, shadow?: SlackTurnInputV1['shadow'],
      candidate?: StageCandidate, implicitKeys?: true): Promise<string | void>;
  };
}

function agentObjectNamespace(
  env: Record<string, unknown> | undefined,
  bindingName: string,
): AgentObjectNamespace {
  const binding = env?.[bindingName] as AgentObjectNamespace | undefined;
  if (!binding || typeof binding.idFromName !== 'function' || typeof binding.get !== 'function') {
    throw new Error(`Agent object binding ${bindingName} is unavailable.`);
  }
  return binding;
}

export async function agentReadsHistory(env: Record<string, unknown> | undefined,
  bindingName: string, instanceId: string, turnJobId: string) {
  if (!isCloudflareTarget()) return true;
  const binding = agentObjectNamespace(env, bindingName);
  return await binding.get(binding.idFromName(instanceId)).chickpeaWake(Date.now(), turnJobId, undefined, true) === 'history';
}

/**
 * Host side on Cloudflare: activate the thread's agent object, addressed as
 * its staging addresses it, while the turn still prepares.
 */
export async function wakeSlackAgentObject(
  env: Record<string, unknown> | undefined,
  bindingName: string,
  instanceId: string,
  turnJobId?: string,
  sentAt = Date.now(),
): Promise<void> {
  const binding = agentObjectNamespace(env, bindingName);
  await binding.get(binding.idFromName(instanceId)).chickpeaWake(sentAt, turnJobId);
}

/**
 * Host side on Cloudflare: address the thread's agent object the way Flue's
 * dispatch does (by instance name) and stage the input there.
 */
export async function stageSlackTurnInputOnAgentObject(
  env: Record<string, unknown> | undefined,
  bindingName: string,
  input: SlackTurnInputV1,
  expectedBuild?: string,
): Promise<string | void> {
  const binding = agentObjectNamespace(env, bindingName);
  // A held Agent on the previous build ignores the extra argument. Its strict JSON reader
  // would refuse the turn if we sent the prediction inside the original payload.
  const { shadow, early, ...original } = input;
  const json = serializeSlackTurnInput(original);
  const stub = binding.get(binding.idFromName(input.instanceId));
  // An old reader rejects the route inside the plan before stage can return its build.
  if (input.runtimePlan.runtimeModelRoute?.source === 'native_engine') {
    // The first native reader answers true but delegates on any writable workspace.
    const workspace = input.runtimePlan.codingWorkspace ? 'direct' : undefined;
    if (await stub.chickpeaWake(Date.now(), input.turnJobId, workspace) !== (workspace ?? true)) {
      throw new Error('Agent lacks engine support.');
    }
  }
  if (early && expectedBuild) return stub.chickpeaStageTurnInput(json, Date.now(), shadow, { build: expectedBuild, early });
  if (hasImplicitKeys(input.runtimePlan)) return stub.chickpeaStageTurnInput(json, Date.now(), shadow, undefined, true);
  return stub.chickpeaStageTurnInput(json, Date.now(), shadow);
}

type CloudflareContextReader = () => { storage: { sql: TurnInputSql }; env?: unknown };
let cloudflareContext: CloudflareContextReader | undefined;
if (isCloudflareTarget()) {
  // Loaded once at module evaluation so a render can read synchronously. The
  // Worker bundle already contains the module, so this settles long before a
  // render; one that somehow does not fails its turn, which retries.
  void import('@flue/runtime/cloudflare')
    .then((module) => { cloudflareContext = module.getCloudflareContext as unknown as CloudflareContextReader; })
    .catch(() => undefined);
}

export function useAgentObjectStorageForTests(reader: CloudflareContextReader | undefined): void {
  cloudflareContext = reader;
}

/** The agent object's env, read without awaiting. Undefined off Cloudflare and outside an agent object, where the reader throws. */
export function agentObjectEnv(): unknown {
  try {
    return isCloudflareTarget() ? cloudflareContext?.().env : undefined;
  } catch {
    return undefined;
  }
}

export function readStagedSlackObservationTarget(
  instanceId: string,
  submissionId: string,
): FlueObservationTarget | undefined {
  if (!isCloudflareTarget() || !cloudflareContext) return undefined;
  const json = readStagedTurnInputJsonBySubmission(cloudflareContext().storage.sql, submissionId);
  if (json === undefined) return undefined;
  const input = parseSlackTurnInput(json);
  if (input.submissionId === undefined) return undefined;
  if (input.instanceId !== instanceId || input.submissionId !== submissionId) {
    throw new Error('Staged Slack turn input belongs to another submission.');
  }
  if (!input.observation) return undefined;
  return { ...input.observation, turnJobId: input.turnJobId, instanceId, submissionId };
}

/** Node: the agent renders in the host process, so staging also lands here. */
const inProcessTurnInputs = new Map<string, { json: string; implicit: boolean }>();

export function rememberInProcessTurnInput(input: SlackTurnInputV1): void {
  inProcessTurnInputs.delete(input.turnJobId);
  inProcessTurnInputs.set(input.turnJobId, { json: serializeSlackTurnInput(input), implicit: hasImplicitKeys(input.runtimePlan) });
  while (inProcessTurnInputs.size > 256) {
    const oldest = inProcessTurnInputs.keys().next().value;
    if (oldest === undefined) break;
    inProcessTurnInputs.delete(oldest);
  }
}

/**
 * The staged input for this turn, or undefined when none was staged. On Node
 * a process restart loses the in-process copy; `durableRead` reads the host's
 * state DB for that case.
 */
export function readStagedSlackTurnInput(
  turnJobId: string,
  durableRead?: (turnJobId: string) => string | undefined,
): SlackTurnInput | undefined {
  let json: string | undefined;
  let implicit: boolean | undefined;
  if (isCloudflareTarget()) {
    if (!cloudflareContext) throw new Error('Cloudflare context is not loaded yet.');
    const row = stagedRow(cloudflareContext().storage.sql, turnJobId);
    json = typeof row?.input_json === 'string' ? row.input_json : undefined;
    implicit = row?.implicit_keys === 1;
  } else {
    const staged = inProcessTurnInputs.get(turnJobId);
    json = staged?.json ?? durableRead?.(turnJobId);
    implicit = staged?.implicit;
  }
  if (json === undefined) return undefined;
  const input = parseSlackTurnInput(json);
  if (implicit && !input.runtimePlan.modelRoute) rememberImplicitKeys(input.runtimePlan);
  if (input.turnJobId !== turnJobId) throw new Error('Staged Slack turn input belongs to another turn.');
  return input;
}

/**
 * Which plan, memory, and envelope the render uses. A staged input for the
 * turn always wins. Without one, an instance created by a release that
 * addressed instances by exact plan runs its creation data, which is that
 * plan; a thread instance (the current derivation) must never fall back to
 * its creation plan, which may name another speaker's authority or an older
 * configuration. A render with no Slack turn behind it (a bare harness) uses
 * the creation data.
 */
export function resolveSlackTurnRenderInput(input: {
  instanceId: string;
  initialData: RuntimePlanV2;
  turnJobId: string | undefined;
  /** `durable`: also consult a store outside this process (Node restart). */
  read: (turnJobId: string, durable: boolean) => SlackTurnInput | undefined;
}): { runtimePlan: RuntimePlanV2; memoryBlock?: string; turnEnvelope?: TurnEnvelopeV1 } {
  if (input.turnJobId === undefined) return { runtimePlan: input.initialData };
  const threadInstance = deriveRuntimePlanInstanceId(input.initialData) === input.instanceId;
  const staged = input.read(input.turnJobId, threadInstance);
  if (staged) {
    if (staged.instanceId !== input.instanceId) {
      throw new Error('Staged Slack turn input belongs to another instance.');
    }
    return {
      runtimePlan: staged.runtimePlan,
      ...(staged.memoryBlock ? { memoryBlock: staged.memoryBlock } : {}),
      ...(staged.turnEnvelope ? { turnEnvelope: staged.turnEnvelope } : {}),
    };
  }
  if (threadInstance) {
    throw new Error('This Slack turn has no staged input for its thread instance.');
  }
  return { runtimePlan: input.initialData };
}
