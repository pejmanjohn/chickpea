import { parseToolSelections, type FrozenToolSelections } from '../config/model-route-record.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import {
  codingWorkerInstanceId,
  parseCodingWorkerBinding,
  type CodingWorkerBinding,
} from '../sandbox/coding-worker-binding.ts';
import { isStorableRequestText } from '../usage/validation.ts';
import { FLUE_CLOUDFLARE_EXTENSION_BRAND, installationAgentObject } from './cloudflare-extension.ts';
import { CHICKPEA_CODING_WORKER_AGENT_NAME } from './names.ts';
import { keyedSubmissionId, type TurnInputSql } from './turn-input.ts';

/**
 * What the coordinator stages in the coding worker's own object before it
 * dispatches a task, so the trusted model-access lookup can bind the
 * worker's attempt before the agent renders (Flue keeps `initialData` to
 * itself until then).
 *
 * The binding is staged per instance. The instance ID is a digest of the
 * binding, so a staged binding that hashes to the instance reading it is the
 * one the coordinator dispatched; the first write stays, as Flue keeps the
 * first `initialData`. The delegating run, its Agent and its provider choices
 * are staged per submission, since one worker serves tasks from many runs.
 */

const STAGED_BINDING_TABLE = 'chickpea_coding_worker_binding';

function ensureStagedBindingTable(sql: TurnInputSql): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS ${STAGED_BINDING_TABLE} (
      instance_id TEXT PRIMARY KEY,
      binding_json TEXT NOT NULL,
      staged_at INTEGER NOT NULL
    )`,
  );
}

/** Worker-object side: keep the first binding staged for this instance. */
export function writeStagedCodingWorkerBinding(sql: TurnInputSql, json: string, now: number): void {
  const binding = parseCodingWorkerBinding(JSON.parse(json));
  ensureStagedBindingTable(sql);
  sql.exec(
    `INSERT INTO ${STAGED_BINDING_TABLE} (instance_id, binding_json, staged_at) VALUES (?, ?, ?)
     ON CONFLICT(instance_id) DO NOTHING`,
    codingWorkerInstanceId(binding), json, now,
  );
}

/** The binding staged for `instanceId`, verified against it; undefined when none was staged. */
export function readStagedCodingWorkerBindingFrom(
  sql: TurnInputSql,
  instanceId: string,
): CodingWorkerBinding | undefined {
  ensureStagedBindingTable(sql);
  const row = sql.exec(
    `SELECT binding_json FROM ${STAGED_BINDING_TABLE} WHERE instance_id = ?`,
    instanceId,
  ).toArray()[0];
  if (typeof row?.binding_json !== 'string') return undefined;
  const binding = parseCodingWorkerBinding(JSON.parse(row.binding_json));
  if (codingWorkerInstanceId(binding) !== instanceId) {
    throw new Error('The staged coding worker binding belongs to another instance.');
  }
  return binding;
}

const STAGED_RUN_TABLE = 'chickpea_coding_worker_run';

// A worker's budget starts after any queue wait, so a run stays staged well past it.
export const STAGED_RUN_RETENTION_MS = 24 * 60 * 60_000;

function ensureStagedRunTable(sql: TurnInputSql): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS ${STAGED_RUN_TABLE} (
      submission_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      tools_json TEXT,
      staged_at INTEGER NOT NULL
    )`,
  );
  if (!sql.exec(`PRAGMA table_info(${STAGED_RUN_TABLE})`).toArray().some(row => row.name === 'tools_json')) {
    sql.exec(`ALTER TABLE ${STAGED_RUN_TABLE} ADD COLUMN tools_json TEXT`);
  }
}

/** The run a coding worker's submission works for, and the Agent that run belongs to. */
export interface StagedCodingWorkerRun {
  readonly runId: string;
  readonly agentId: string;
  readonly tools?: CodingWorkerToolsV1;
}

export interface CodingWorkerToolsV1 {
  readonly version: 1;
  /** Standalone has no staged binding to identify the requested provider. */
  readonly provider: string;
  readonly selections: FrozenToolSelections;
}

function parseWorkerTools({ version, provider, selections }: CodingWorkerToolsV1): CodingWorkerToolsV1 {
  if (version !== 1 || !isStorableRequestText(provider)) throw new Error('Invalid coding provider selection.');
  return { version, provider, selections: parseToolSelections(selections) };
}

export function writeStagedCodingWorkerRun(
  sql: TurnInputSql,
  submissionId: unknown,
  runId: unknown,
  agentId: unknown,
  now: number,
  tools?: CodingWorkerToolsV1,
): void {
  if (!isStorableRequestText(submissionId) || !isStorableRequestText(runId) || !isStorableRequestText(agentId)) {
    throw new Error('A staged coding worker run needs a submission ID, a run ID and an Agent ID of at most 256 bytes.');
  }
  const toolsJson = tools === undefined ? null : JSON.stringify(parseWorkerTools(tools));
  ensureStagedRunTable(sql);
  sql.exec(`DELETE FROM ${STAGED_RUN_TABLE} WHERE staged_at < ?`, now - STAGED_RUN_RETENTION_MS);
  sql.exec(
    `INSERT INTO ${STAGED_RUN_TABLE} (submission_id, run_id, agent_id, staged_at, tools_json) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(submission_id) DO NOTHING`,
    submissionId, runId, agentId, now, toolsJson,
  );
}

export function readStagedCodingWorkerRunFrom(sql: TurnInputSql, submissionId: string): StagedCodingWorkerRun | undefined {
  ensureStagedRunTable(sql);
  const row = sql.exec(
    `SELECT run_id, agent_id, tools_json FROM ${STAGED_RUN_TABLE} WHERE submission_id = ?`,
    submissionId,
  ).toArray()[0];
  if (typeof row?.run_id !== 'string' || typeof row.agent_id !== 'string') return;
  return {
    runId: row.run_id, agentId: row.agent_id,
    ...(row.tools_json === null ? {} : { tools: parseWorkerTools(JSON.parse(String(row.tools_json))) }),
  };
}

interface WorkerObjectInstance {
  ctx: { id: { name?: string }; storage: { sql: TurnInputSql } };
}

type AgentObjectClass = new (...args: never[]) => object;

/** The coding worker's `cloudflare` export: an installation's agent object that accepts a staged binding. */
export const codingWorkerCloudflareExtension = {
  base: (Base: AgentObjectClass): AgentObjectClass =>
    class ChickpeaCodingWorkerObject extends (
      installationAgentObject(Base) as new (...args: never[]) => WorkerObjectInstance
    ) {
      /** Host RPC: stage this instance's binding before its first dispatch. */
      chickpeaStageCodingWorkerBinding(json: string): void {
        if (typeof json !== 'string') throw new Error('Coding worker binding must be serialized.');
        const name = this.ctx.id.name;
        if (name !== undefined && codingWorkerInstanceId(parseCodingWorkerBinding(JSON.parse(json))) !== name) {
          throw new Error('The coding worker binding belongs to another instance.');
        }
        writeStagedCodingWorkerBinding(this.ctx.storage.sql, json, Date.now());
      }

      chickpeaStageCodingWorkerRun(submissionId: string, runId: string, agentId: string, tools?: CodingWorkerToolsV1): void {
        writeStagedCodingWorkerRun(this.ctx.storage.sql, submissionId, runId, agentId, Date.now(), tools);
      }
    },
  [FLUE_CLOUDFLARE_EXTENSION_BRAND]: true as const,
};

interface WorkerObjectStub {
  setName?(name: string): Promise<void>;
  chickpeaStageCodingWorkerBinding(json: string): Promise<void>;
  chickpeaStageCodingWorkerRun(submissionId: string, runId: string, agentId: string, tools?: CodingWorkerToolsV1): Promise<void>;
}

interface WorkerObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): WorkerObjectStub;
}

async function workerObject(
  env: Record<string, unknown> | undefined,
  bindingName: string,
  instanceId: string,
): Promise<WorkerObjectStub> {
  const namespace = env?.[bindingName] as WorkerObjectNamespace | undefined;
  if (!namespace || typeof namespace.idFromName !== 'function' || typeof namespace.get !== 'function') {
    throw new Error(`Agent object binding ${bindingName} is unavailable.`);
  }
  const stub = namespace.get(namespace.idFromName(instanceId));
  // A staging call is the worker's first contact; Flue's addressing names the object first.
  await stub.setName?.(instanceId);
  return stub;
}

export async function stageCodingWorkerBinding(
  env: Record<string, unknown> | undefined,
  bindingName: string,
  instanceId: string,
  binding: CodingWorkerBinding,
): Promise<void> {
  if (codingWorkerInstanceId(binding) !== instanceId) {
    throw new Error('The coding worker binding belongs to another instance.');
  }
  await (await workerObject(env, bindingName, instanceId)).chickpeaStageCodingWorkerBinding(JSON.stringify(binding));
}

export async function stageCodingWorkerRun(
  env: Record<string, unknown> | undefined,
  bindingName: string,
  instanceId: string,
  submissionId: string,
  run: StagedCodingWorkerRun,
): Promise<void> {
  await (await workerObject(env, bindingName, instanceId))
    .chickpeaStageCodingWorkerRun(submissionId, run.runId, run.agentId, run.tools);
}

/** The binding staged in this worker's own object (Cloudflare only). */
export async function readStagedCodingWorkerBinding(instanceId: string): Promise<CodingWorkerBinding | undefined> {
  if (!isCloudflareTarget()) return undefined;
  const { getCloudflareContext } = await import('@flue/runtime/cloudflare');
  return readStagedCodingWorkerBindingFrom(getCloudflareContext().storage.sql, instanceId);
}

export async function readStagedCodingWorkerRun(submissionId: string): Promise<StagedCodingWorkerRun | undefined> {
  if (!isCloudflareTarget()) return undefined;
  const { getCloudflareContext } = await import('@flue/runtime/cloudflare');
  return readStagedCodingWorkerRunFrom(getCloudflareContext().storage.sql, submissionId);
}

export function codingWorkerSubmissionId(instanceId: string, taskKey: string): Promise<string> {
  return keyedSubmissionId(CHICKPEA_CODING_WORKER_AGENT_NAME, instanceId, taskKey);
}
