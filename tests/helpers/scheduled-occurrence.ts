/**
 * One scheduled occurrence through the real routine executor, up to the
 * envelope it dispatches to the Agent: what the host computed for the run's
 * Slack principal from the routine as it was saved.
 */
import assert from 'node:assert/strict';

import type { AgentInstanceHandle, DeliveredMessage, DispatchReceipt } from '@flue/runtime';
import { WebClient } from '@slack/web-api';

import { ROUTINE_RESULT_DATA_NAME } from '../../src/agents/routine-execution.ts';
import { parseRoutineExecutionInitialData } from '../../src/agents/routine-execution-data.ts';
import type { RuntimePlanV2 } from '../../src/agents/runtime-plan.ts';
import type { EffectiveSlackConfig } from '../../src/config/effective-config.ts';
import type { CustomAgentConfig, SlackPublicContextEntry } from '../../src/config/types.ts';
import { executeRoutineOccurrence } from '../../src/routines/execution.ts';
import { prepareRoutinePrompt } from '../../src/routines/prompt.ts';
import type { RoutineRuntimeAccess } from '../../src/routines/runtime.ts';
import { SqliteRoutineStore } from '../../src/routines/store.ts';
import type {
  RoutineAgentDispatchEnvelopeV2,
  RoutineDefinition,
  RoutineRequestProvenanceInput,
  RoutineRevision,
  RoutineRun,
  RoutineSaveSurface,
  RoutineStore,
} from '../../src/routines/types.ts';
import { resolveSlackRunPrincipal, type SlackSchedulePrincipal } from '../../src/slack/run-principal.ts';

export const SCHEDULED_WORKSPACE = 'TPARITY';
export const SCHEDULED_CHANNEL = 'CPARITY';
export const RUNS_AS_SLACK_USER = 'UMEMBER';
export const RUNS_AS_USER = 'user_member';
export const RUNS_AS_MEMBERSHIP = 'membership_parity';
export const SCHEDULED_DUE_AT = Date.UTC(2026, 10, 30, 8, 0);
export const SCHEDULED_STARTED_AT = SCHEDULED_DUE_AT + 4_321;

const AGENT: CustomAgentConfig = {
  id: 'agent_parity', kind: 'user', revision: 1, name: 'Parity', instructions: 'Report on the work.',
  enabled: true, model: 'anthropic/claude-sonnet-4-6', skills: [], mcpServers: [], apiConnections: [], repositories: [],
};

/** A Slack save's typed request, as the host records it. */
export function slackRequest(requestText: string, eventId = 'Ev_saved'): RoutineRequestProvenanceInput {
  return {
    sourceKind: 'slack_request', requestText, eventId, messageTs: '1794990000.000100', threadTs: '1794990000.000100',
    authoritySource: 'current_request',
  };
}

/** A Slack edit's typed request that kept the task of the version it edited. */
export function slackEdit(requestText: string, eventId: string, sourceRoutineVersion: number): RoutineRequestProvenanceInput {
  return {
    ...slackRequest(requestText, eventId), authoritySource: 'previous_revision',
    sourceRoutineId: SCHEDULED_ROUTINE, sourceRoutineVersion,
  };
}

export const SCHEDULED_ROUTINE = 'routine_scheduled';
/** The same, for an event trigger. */
export const SCHEDULED_TRIGGER = 'trigger_scheduled';
export const SCHEDULED_OCCURRENCE = 'rrun_scheduled';

type RunsAs = Pick<RoutineRuntimeAccess, 'actorMembershipId' | 'actorSlackUserId' | 'actorUserId'>;

export interface ScheduledOccurrence {
  message: RoutineAgentDispatchEnvelopeV2['message'];
  runtimePlan: RuntimePlanV2;
  principal: SlackSchedulePrincipal;
}

/**
 * Save the routine as `savedBy` (by default the runs-as member) with
 * `taskText`, the typed request `provenance` a Slack save records, and the
 * surface it was saved from (`null`: a save from before surfaces were
 * recorded). With `edit`, it edits the routine at that version instead.
 */
export async function saveScheduledRoutine(store: RoutineStore, input: {
  taskText: string;
  workspaceId?: string;
  once?: boolean;
  /** Save an event trigger, which has no schedule. */
  event?: boolean;
  /** Unknown by default, and the work ledger records no run of an unknown Channel. */
  sourceVisibility?: 'public' | 'private';
  provenance: RoutineRequestProvenanceInput | null;
  saveSurface?: RoutineSaveSurface | null;
  savedBy?: string;
  savedThread?: { ts: string };
  edit?: { expectedVersion: number; scheduleInput: string; idempotencyKey: string };
}): Promise<RoutineDefinition> {
  const scheduleInput = input.edit?.scheduleInput ?? '0 8 * * *';
  const definition = {
    name: 'Morning work', description: '', taskText: input.taskText,
    triggerKind: input.once ? 'once' as const : 'schedule' as const, scheduleInput,
    scheduleJson: JSON.stringify(input.once ? { version: 1, kind: 'once', at: SCHEDULED_DUE_AT }
      : { version: 1, kind: 'cron', expression: scheduleInput }),
    timezone: 'Europe/London', outputPolicy: 'post' as const, authorityMode: 'live_channel_v1' as const,
    // Written out: the released-reader checks run this helper against builds that have no event trigger.
    ...(input.event ? { triggerKind: 'event' as const, scheduleInput: 'On an event', scheduleJson: '{"version":1,"kind":"event"}' } : {}),
  };
  const timing = input.event ? { nextRunAt: null, projectedDailyStarts: 0, reservations: [] } : { nextRunAt: SCHEDULED_DUE_AT, projectedDailyStarts: input.once ? 0 : 1, reservations: [{ windowStart: SCHEDULED_DUE_AT, count: 1 }] };
  const saveSurface = input.saveSurface === undefined ? 'slack' : input.saveSurface;
  return store.save({
    actorId: input.savedBy ?? RUNS_AS_USER, actorClass: 'operator', workspaceId: input.workspaceId ?? SCHEDULED_WORKSPACE, channelId: SCHEDULED_CHANNEL,
    draft: input.edit
      ? { action: 'edit', routineId: SCHEDULED_ROUTINE, expectedVersion: input.edit.expectedVersion, ...timing, definition }
      : { action: 'create', routineId: input.event ? SCHEDULED_TRIGGER : SCHEDULED_ROUTINE, ...timing, definition },
    provenance: input.provenance,
    ...(input.sourceVisibility ? { sourceVisibility: input.sourceVisibility } : {}),
    ...(saveSurface ? { saveSurface } : {}),
    ...(input.savedThread
      ? { destination: { kind: 'channel' as const, channelId: SCHEDULED_CHANNEL, threadTs: input.savedThread.ts } }
      : {}),
    idempotencyKey: input.edit?.idempotencyKey ?? 'create:scheduled',
  });
}

/** Pause and resume the routine as `actorId`, so a later run or edit names a control's revision. */
export async function pauseAndResume(store: RoutineStore, actorId = RUNS_AS_USER): Promise<void> {
  for (const action of ['pause', 'resume'] as const) {
    const current = (await store.getRoutine(SCHEDULED_ROUTINE))!;
    await store.control({
      routineId: current.id, expectedVersion: current.version, action, actorId, actorClass: 'operator',
      idempotencyKey: `control:${action}:${current.version}`,
    });
  }
}

/**
 * Save a routine (see saveScheduledRoutine), then run one occurrence as the
 * runs-as member `runsAs` names (by default the one who saved it).
 */
export async function scheduledOccurrence(input: Parameters<typeof saveScheduledRoutine>[1] & {
  runsAs?: RunsAs;
  speaker?: RoutineRuntimeAccess['speaker'];
  /** See OccurrenceOptions. */
  eventBody?: string;
  /** Rewrites what the store returns for the routine's revisions. */
  revisions?: (revisions: RoutineRevision[]) => RoutineRevision[];
  /** A thread the routine posts in, and what the record holds of it. */
  savedThread?: { ts: string; history: SlackPublicContextEntry[] };
  /** Pause and resume the routine after its save, so the run executes a control's revision. */
  controlled?: boolean;
}): Promise<ScheduledOccurrence> {
  const store = new SqliteRoutineStore(':memory:', () => SCHEDULED_DUE_AT);
  try {
    await saveScheduledRoutine(store, input);
    if (input.controlled) await pauseAndResume(store);
    return await runScheduledOccurrence(store, input);
  } finally {
    store.close();
  }
}

/**
 * Run one occurrence of the routine `store` holds (by default the one the
 * helpers above save) through the real executor, as the runs-as member
 * `runsAs` names, and return what it dispatched.
 */
interface OccurrenceOptions {
  routineId?: string;
  env?: import('../../src/config/state-backend.ts').PlatformEnv;
  config?: EffectiveSlackConfig;
  dependencies?: Pick<NonNullable<Parameters<typeof executeRoutineOccurrence>[1]>,
    'settingsStore' | 'modelRoleReader' | 'resolveModel' | 'codingWorkspaceConfigured'>;
  modelRoute?: RuntimePlanV2['modelRoute'];
  admit?: (data: unknown) => void;
  readPlan?: (data: unknown) => string;
  /** An event run's payload, as the inbox keeps it. */
  eventBody?: string;
  /** What the Agent remembers, as a schedule's prompt would carry it. */
  memory?: string;
  /** Messages already in the Channel. */
  channelMessages?: Array<{ user: string; text: string; ts: string }>;
  posts?: string[];
  runsAs?: RunsAs;
  speaker?: RoutineRuntimeAccess['speaker'];
  revisions?: (revisions: RoutineRevision[]) => RoutineRevision[];
  savedThread?: { ts: string; history: SlackPublicContextEntry[] };
}

export async function runScheduledOccurrence(store: RoutineStore, input: OccurrenceOptions = {}): Promise<ScheduledOccurrence> {
  const result = await tryScheduledOccurrence(store, input);
  assert.ok(result !== 'resumable');
  return result;
}

export async function tryScheduledOccurrence(store: RoutineStore, input: OccurrenceOptions): Promise<ScheduledOccurrence | 'resumable'> {
  // An older build, which the released-reader checks run this against, has one reader for both.
  const read = (id: string) => (store.getRoutineOrTrigger ?? store.getRoutine).call(store, id);
  const routine = (input.routineId ? await read(input.routineId) : await read(SCHEDULED_ROUTINE) ?? await read(SCHEDULED_TRIGGER))!;
  const routineId = routine.id;
  const run = await store.createOccurrence({
    runId: SCHEDULED_OCCURRENCE, idempotencyKey: 'run:scheduled', routineId,
    routineVersion: routine.version,
    scheduledFor: SCHEDULED_DUE_AT, triggerSource: routine.triggerKind, queuedAt: SCHEDULED_DUE_AT, deadlineAt: SCHEDULED_DUE_AT + 60_000,
  });
  if (routine.triggerKind === 'event') {
    await store.enqueueEvent({ routineId, dedupeKey: 'delivery-1', eventType: 'issues.opened', receivedAt: SCHEDULED_DUE_AT, body: input.eventBody ?? '{"title":"It broke"}' });
    // As claimDueEvents binds it, without the authority a claim also checks.
    (store as unknown as { db: { run(sql: string, ...params: string[]): void } }).db
      .run("UPDATE routine_events SET status = 'started', occurrence_id = ?", run.id);
  }
  const attempt = run.status === 'running' ? (await store.listAdmissions(run.id))[0]! : await store.startAdmissionAttempt({
    occurrenceId: run.id, owner: 'heartbeat', invokeStartedAt: SCHEDULED_DUE_AT, leaseUntil: SCHEDULED_DUE_AT + 30_000,
  });
  const client = new WebClient('xoxb-test', {
    slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 },
    fetch: async () => Response.json({ ok: true, messages: input.channelMessages ?? [], channel: SCHEDULED_CHANNEL, ts: '1795000200.000100' }),
  });
  if (input.posts) client.chat.postMessage = async request => {
    input.posts!.push('text' in request ? request.text ?? '' : '');
    return { ok: true, channel: SCHEDULED_CHANNEL, ts: '1795000200.000100' };
  };
  const dispatches: Array<{ message: RoutineAgentDispatchEnvelopeV2['message']; initialData: unknown }> = [];
  const receipt: DispatchReceipt = { submissionId: 'submission_scheduled', acceptedAt: new Date(SCHEDULED_DUE_AT).toISOString(), uid: 'uid_scheduled' };
  const handle: AgentInstanceHandle = {
    id: 'routineagent_scheduled',
    async dispatch(request) {
      assert.ok(typeof request !== 'string');
      input.admit?.(request.initialData);
      dispatches.push(request as (typeof dispatches)[number]);
      return receipt;
    },
    async read() {
      // The routine Agent gets model access from the stored dispatch, not the request.
      let message = '';
      if (input.readPlan) {
        const instanceId = (await store.getRun(run.id))!.flueAgentEnvelope!.instanceId;
        const stored = await store.findRunningAgentDispatch(instanceId);
        message = input.readPlan(stored!.initialData);
      }
      return { submissionId: receipt.submissionId, uid: receipt.uid, text: message,
        data: { [ROUTINE_RESULT_DATA_NAME]: [{ outcome: message ? 'succeeded' : 'no_op', message }] } };
    },
    async abort() {},
  };
  const config = input.config ?? {
    workspaceId: SCHEDULED_WORKSPACE, channelId: SCHEDULED_CHANNEL, agentId: AGENT.id, agent: AGENT, model: AGENT.model,
    ...(input.modelRoute ? { modelRoute: input.modelRoute } : {}),
    provider: 'anthropic', instructions: AGENT.instructions, modelAttribution: { source: 'pinned', providerId: 'anthropic' },
  } as unknown as EffectiveSlackConfig;
  const rewrite = input.revisions;
  const routines = rewrite
    ? new Proxy(store, {
        get: (target, key) => key === 'listRevisions'
          ? async (id: string) => rewrite(await target.listRevisions(id))
          : Reflect.get(target, key),
      })
    : store;
  const outcome = await executeRoutineOccurrence(
    { env: input.env ?? {}, store: routines, occurrenceId: run.id, attempt: attempt.attempt },
    {
      now: () => SCHEDULED_STARTED_AT,
      usageRecordingEnabled: false,
      resolveCredential: async () => null,
      resolveAccess: async (_run: RoutineRun, saved: RoutineDefinition) => ({
        config: { ...config, workspaceId: saved.workspaceId, channelId: saved.channelId },
        accessHash: 'a'.repeat(64), botToken: 'xoxb-test', botUserId: 'UBOT', client,
        ...(input.speaker ? { speaker: input.speaker } : {}),
        ...(input.runsAs ?? { actorMembershipId: RUNS_AS_MEMBERSHIP, actorSlackUserId: RUNS_AS_SLACK_USER, actorUserId: RUNS_AS_USER }),
      }),
      resolveModel: async () => ({ model: config.model }),
      codingWorkspaceConfigured: async () => false,
      preparePrompt: (occurrence, saved, access, env, _client, _seams, dayPost, events) => prepareRoutinePrompt(occurrence, saved, access, env, client, {
        prepareLease: async () => async () => true,
        contextStore: { listSlackPublicContext: () => input.savedThread?.history ?? [], listRecentSlackPublicContext: () => [] },
        prepareMemory: async () => ({
          ...(input.memory ? { promptBlock: input.memory } : {}),
          conversationKey: 'routine-context', memoryEpoch: 1, selection: { entries: [] },
          footerItems: [], visibilityBarrierAt: null, ownerBound: true,
          validateLease: async () => true, confirmInjection: async () => true,
        }),
      }, dayPost?.instruction ? { instruction: dayPost.instruction } : undefined, events),
      prepareMemoryLease: async () => async () => true,
      handle,
      ...input.dependencies,
    },
  );
  if (outcome === 'resumable') {
    assert.equal(dispatches.length, 0);
    return outcome;
  }
  assert.equal(outcome, 'completed');
  assert.equal(dispatches.length, 1);
  const { message, initialData } = dispatches[0]!;
  const runtimePlan = parseRoutineExecutionInitialData(initialData).runtimePlan;
  const principal = resolveSlackRunPrincipal(message as DeliveredMessage, runtimePlan);
  assert.equal(principal?.origin, 'schedule');
  return { message, runtimePlan, principal: principal as SlackSchedulePrincipal };
}
