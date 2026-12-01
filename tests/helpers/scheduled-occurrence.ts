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

export interface ScheduledOccurrence {
  message: RoutineAgentDispatchEnvelopeV2['message'];
  runtimePlan: RuntimePlanV2;
  principal: SlackSchedulePrincipal;
}

/**
 * Save a routine as `savedBy` with `taskText`, and with the typed request
 * `provenance` for a Slack save (null for an MCP or Admin save), then run
 * one occurrence as the runs-as member `runsAs` names (by default the one
 * who saved it).
 */
export async function scheduledOccurrence(input: {
  taskText: string;
  provenance: RoutineRequestProvenanceInput | null;
  savedBy?: string;
  runsAs?: Pick<RoutineRuntimeAccess, 'actorMembershipId' | 'actorSlackUserId' | 'actorUserId'>;
  speaker?: RoutineRuntimeAccess['speaker'];
  /** Rewrites what the store returns for the routine's revisions. */
  revisions?: (revisions: RoutineRevision[]) => RoutineRevision[];
  /** A thread the routine posts in, and what the record holds of it. */
  savedThread?: { ts: string; history: SlackPublicContextEntry[] };
  /** Pause and resume the routine after its save, so the run executes a control's revision. */
  controlled?: boolean;
}): Promise<ScheduledOccurrence> {
  const store = new SqliteRoutineStore(':memory:', () => SCHEDULED_DUE_AT);
  try {
    await store.save({
      actorId: input.savedBy ?? RUNS_AS_USER, actorClass: 'operator', workspaceId: SCHEDULED_WORKSPACE, channelId: SCHEDULED_CHANNEL,
      draft: {
        action: 'create', routineId: 'routine_scheduled', nextRunAt: SCHEDULED_DUE_AT, projectedDailyStarts: 1,
        reservations: [{ windowStart: SCHEDULED_DUE_AT, count: 1 }],
        definition: {
          name: 'Morning work', description: '', taskText: input.taskText,
          triggerKind: 'schedule', scheduleInput: '0 8 * * *',
          scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 8 * * *' }),
          timezone: 'Europe/London', outputPolicy: 'post', authorityMode: 'live_channel_v1',
        },
      },
      provenance: input.provenance,
      ...(input.savedThread
        ? { destination: { kind: 'channel' as const, channelId: SCHEDULED_CHANNEL, threadTs: input.savedThread.ts } }
        : {}),
      idempotencyKey: 'create:scheduled',
    });
    if (input.controlled) {
      for (const action of ['pause', 'resume'] as const) {
        const current = (await store.getRoutine('routine_scheduled'))!;
        await store.control({
          routineId: current.id, expectedVersion: current.version, action, actorId: RUNS_AS_USER, actorClass: 'operator',
          idempotencyKey: `control:${action}`,
        });
      }
    }
    const run = await store.createOccurrence({
      runId: 'rrun_scheduled', idempotencyKey: 'run:scheduled', routineId: 'routine_scheduled',
      routineVersion: (await store.getRoutine('routine_scheduled'))!.version,
      scheduledFor: SCHEDULED_DUE_AT, triggerSource: 'schedule', queuedAt: SCHEDULED_DUE_AT, deadlineAt: SCHEDULED_DUE_AT + 60_000,
    });
    const attempt = await store.startAdmissionAttempt({
      occurrenceId: run.id, owner: 'heartbeat', invokeStartedAt: SCHEDULED_DUE_AT, leaseUntil: SCHEDULED_DUE_AT + 30_000,
    });
    const client = new WebClient('xoxb-test', {
      slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 },
      fetch: async () => Response.json({ ok: true, messages: [], channel: SCHEDULED_CHANNEL, ts: '1795000200.000100' }),
    });
    const dispatches: Array<{ message: RoutineAgentDispatchEnvelopeV2['message']; initialData: unknown }> = [];
    const receipt: DispatchReceipt = { submissionId: 'submission_scheduled', acceptedAt: new Date(SCHEDULED_DUE_AT).toISOString(), uid: 'uid_scheduled' };
    const handle: AgentInstanceHandle = {
      id: 'routineagent_scheduled',
      async dispatch(request) {
        dispatches.push(request as (typeof dispatches)[number]);
        return receipt;
      },
      async read() {
        return { submissionId: receipt.submissionId, uid: receipt.uid, text: '',
          data: { [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'no_op', message: '' }] } };
      },
      async abort() {},
    };
    const config = {
      workspaceId: SCHEDULED_WORKSPACE, channelId: SCHEDULED_CHANNEL, agentId: AGENT.id, agent: AGENT, model: AGENT.model,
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
      { env: {}, store: routines, occurrenceId: run.id, attempt: attempt.attempt },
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
        preparePrompt: (occurrence, saved, access, env) => prepareRoutinePrompt(occurrence, saved, access, env, client, {
          contextStore: { listSlackPublicContext: () => input.savedThread?.history ?? [], listRecentSlackPublicContext: () => [] },
          prepareMemory: async () => ({
            conversationKey: 'routine-context', memoryEpoch: 1, selection: { entries: [] },
            footerItems: [], visibilityBarrierAt: null, ownerBound: true,
            validateLease: async () => true, confirmInjection: async () => true,
          }),
        }),
        handle,
      },
    );
    assert.equal(outcome, 'completed');
    assert.equal(dispatches.length, 1);
    const { message, initialData } = dispatches[0]!;
    const runtimePlan = parseRoutineExecutionInitialData(initialData).runtimePlan;
    const principal = resolveSlackRunPrincipal(message as DeliveredMessage, runtimePlan);
    assert.equal(principal?.origin, 'schedule');
    return { message, runtimePlan, principal: principal as SlackSchedulePrincipal };
  } finally {
    store.close();
  }
}
