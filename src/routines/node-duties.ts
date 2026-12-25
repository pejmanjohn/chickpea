import { errorKind } from '../observability/error-facts.ts';
import {
  getBoardStore,
  getConfigStore,
  getManagementStore,
  getRoutineStore,
  getSettingsStore,
  getWebChatStore,
  getWorkStore,
  type PlatformEnv,
} from '../config/state-backend.ts';
import { maintainWebsiteLogins } from '../browser/logins.ts';
import { OAUTH_KEEPALIVE_INTERVAL_MS, runOAuthKeepAliveSweep } from '../connections/oauth-keepalive.ts';
import { purgeExpiredImageOutputs } from '../images/output-store.ts';
import { createLiveWorkspaceManagementService } from '../management/live-service.ts';
import { reconcileScheduleActionReceipts } from '../management/receipts.ts';
import { retryDueSlackScheduleActions } from '../management/slack-schedule-actions.ts';
import type { ManagementRequestRecord } from '../management/types.ts';
import { resolveRunBodyRetentionDays } from '../work/retention.ts';
import { createPlatformProductTelemetry } from '../telemetry/platform.ts';
import type { RoutineScheduleAction, RoutineStore } from './types.ts';
import { runRoutineEventHeartbeat, runRoutineHeartbeat } from './heartbeat.ts';
import { settleScheduledDuties } from './scheduler-adapter.ts';

type ScheduleRetryInput = Parameters<typeof retryDueSlackScheduleActions>[0];

interface NodeScheduledDutyDependencies {
  runHeartbeat?: typeof runRoutineHeartbeat;
  runEventHeartbeat?: typeof runRoutineEventHeartbeat;
  retryScheduleActions?: typeof retryDueSlackScheduleActions;
  reconcileReceipts?: typeof reconcileScheduleActionReceipts;
  purgeImages?: typeof purgeExpiredImageOutputs;
  maintainWebsiteLogins?: typeof maintainWebsiteLogins;
  keepCredentialsAlive?: typeof runOAuthKeepAliveSweep;
  /** When this process last started a credential keep-alive sweep. */
  keepAliveSchedule?: { lastStartedAt?: number };
  routines?: RoutineStore;
  management?: ReturnType<typeof getManagementStore>;
  service?: ScheduleRetryInput['dependencies']['service'];
  settings?: ReturnType<typeof getSettingsStore>;
  work?: ReturnType<typeof getWorkStore>;
  board?: ReturnType<typeof getBoardStore>;
  config?: ReturnType<typeof getConfigStore>;
  webChat?: ReturnType<typeof getWebChatStore>;
}

const nodeKeepAliveSchedule: { lastStartedAt?: number } = {};

/**
 * One Node heartbeat ends before the next begins, so event runs go on beside
 * it: awaited here, one would hold back every schedule due while it ran. Each
 * minute has its own loop, as on Cloudflare, so a long run holds back no other
 * event either, and leases keep two loops off one run. A run cut off by a
 * restart is picked up again, as a scheduled one is.
 */
const nodeEventRuns = new Set<Promise<void>>();
function startNodeEventRuns(run: () => Promise<void>): void {
  const loop = run()
    .catch((error: unknown) => {
      console.warn(`[chickpea] Event runs failed (${errorKind(error)}).`);
    })
    .finally(() => { nodeEventRuns.delete(loop); });
  nodeEventRuns.add(loop);
}

/** Every event loop still going, for a shutdown that must not hand the database on under one. */
export async function drainNodeEventRuns(): Promise<void> {
  await Promise.all(nodeEventRuns);
}

/** Run every durable duty that Cloudflare's alarms provide for a Node install. */
export async function runNodeScheduledDuties(
  input: { scheduledTime: number; owner: string; env?: PlatformEnv },
  dependencies: NodeScheduledDutyDependencies = {},
): Promise<void> {
  const env = input.env ?? {};
  const routines = dependencies.routines ?? getRoutineStore(env);
  const management = dependencies.management ?? getManagementStore(env);
  const settings = dependencies.settings ?? getSettingsStore(env);
  const work = dependencies.work ?? getWorkStore(env);
  const board = dependencies.board ?? getBoardStore(env);
  const config = dependencies.config ?? getConfigStore(env);
  const productTelemetry = createPlatformProductTelemetry({ settings, config });
  await settleScheduledDuties([
    () => drainNodeScheduleActions({
      at: input.scheduledTime,
      owner: input.owner,
      env,
      routines,
      management,
      ...(dependencies.service ? { service: dependencies.service } : {}),
      retry: dependencies.retryScheduleActions ?? retryDueSlackScheduleActions,
      reconcile: dependencies.reconcileReceipts ?? reconcileScheduleActionReceipts,
    }),
    () => (dependencies.runHeartbeat ?? runRoutineHeartbeat)({
      scheduledTime: input.scheduledTime,
      owner: input.owner,
      env,
      productTelemetry,
      store: routines,
    }),
    async () => startNodeEventRuns(() => (dependencies.runEventHeartbeat ?? runRoutineEventHeartbeat)({
      scheduledTime: input.scheduledTime, env, store: routines,
    })),
    () => work.purgeContent(input.scheduledTime, 100),
    async () => { await board.purgeExpiredBodies(input.scheduledTime, resolveRunBodyRetentionDays()); },
    () => (dependencies.purgeImages ?? purgeExpiredImageOutputs)(settings, input.scheduledTime),
    () => (dependencies.maintainWebsiteLogins ?? maintainWebsiteLogins)(env, settings),
    async () => { await (dependencies.webChat ?? getWebChatStore(env)).sweepFiles?.(input.scheduledTime); },
    async () => {
      // Elapsed time, not the wall-clock minute: a slow tick delays Node's
      // next scheduled run to an arbitrary minute, which would skip a sweep.
      const schedule = dependencies.keepAliveSchedule ?? nodeKeepAliveSchedule;
      if (schedule.lastStartedAt !== undefined &&
          input.scheduledTime - schedule.lastStartedAt < OAUTH_KEEPALIVE_INTERVAL_MS) return;
      schedule.lastStartedAt = input.scheduledTime;
      await (dependencies.keepCredentialsAlive ?? runOAuthKeepAliveSweep)({ config, settings });
    },
  ]);
}

async function drainNodeScheduleActions(input: {
  at: number;
  owner: string;
  env: PlatformEnv;
  routines: RoutineStore;
  management: ReturnType<typeof getManagementStore>;
  service?: ScheduleRetryInput['dependencies']['service'];
  retry: typeof retryDueSlackScheduleActions;
  reconcile: typeof reconcileScheduleActionReceipts;
}): Promise<void> {
  const nextDueAt = await input.routines.nextScheduleActionDueAt();
  if (nextDueAt === undefined || nextDueAt > input.at) {
    await input.reconcile({
      routines: input.routines,
      management: input.management,
      at: input.at,
    });
    return;
  }
  await input.retry({
    dependencies: {
      management: input.management,
      routines: input.routines,
      service: input.service ?? createLiveWorkspaceManagementService(input.env),
      owner: `${input.owner}:schedule-actions`,
      now: () => input.at,
    },
    resolveContext: resolveScheduleActionContext,
  });
}

async function resolveScheduleActionContext(
  action: RoutineScheduleAction,
  request: ManagementRequestRecord,
) {
  return {
    userId: action.actorUserId,
    membershipId: action.actorMembershipId,
    organizationId: request.organizationId,
    actingAgentId: action.agentId,
    origin: {
      kind: 'slack' as const,
      workspaceId: action.workspaceId,
      channelId: action.channelId,
      threadTs: action.threadTs,
      messageTs: action.messageTs,
      conversationKind: action.conversationKind,
      agentId: action.agentId,
    },
  };
}
