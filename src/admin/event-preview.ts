/**
 * What an Agent would post for a sample event, with nothing posted and nothing
 * changed (docs/design/event-triggers.md, "Seeing what it would post"). It is a
 * practice run of a trigger that need not be saved: the trigger, its run and
 * its reference live in memory only. All that decides a real event run is
 * taken from the code the real run takes it from. Loaded at a preview.
 */
import { createHash } from 'node:crypto';

import { practiceName } from '../agents/practice-steps.ts';
import { compileTestRunPlan, limitedConnections } from '../agents/test-run-plan.ts';
import type { TestTurnInitialData } from '../agents/test-turn.ts';
import type { AuthPrincipal } from '../auth/types.ts';
import { installationOwnershipOf } from '../config/installation-scope.ts';
import { RuntimeModelReadinessError } from '../config/installation-model-access.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ConfigStore } from '../config/store.ts';
import type { AgentScheduleReference, CustomAgentConfig } from '../config/types.ts';
import type { IdentityStore } from '../identity/types.ts';
import { practicePlanDigest, token, validTimezone } from '../management/mcp-v5/test-runs.ts';
import { EVENT_PREVIEW_PRACTICE_ID_PREFIX } from '../management/test-runs.ts';
import type { TestRunStartResult, TestRunStore, TestRunView } from '../management/test-run-types.ts';
import { resolveReferenceAuthority } from '../routines/agent-authority.ts';
import { trimEventPayload } from '../routines/event-payload.ts';
import { eventRunParts } from '../routines/event-run.ts';
import { EVENT_TRIGGER_ID } from '../routines/ids.ts';
import { routinePlanInstructions } from '../routines/plan-instructions.ts';
import { routinePreviewParts } from '../routines/preview-parts.ts';
import { normalizeRoutineModelResult, prepareRoutinePrompt } from '../routines/prompt.ts';
import { resolveRoutineRuntimeAccess, RoutineRuntimeError } from '../routines/runtime.ts';
import { EVENT_TRIGGER_SCHEDULE } from '../routines/schedule-signal.ts';
import type { RoutineDefinition, RoutineRun } from '../routines/types.ts';
import { validateRoutineDefinition } from '../routines/validation.ts';
import { fundingRefusalText } from '../slack/credits-ask.ts';
import { withSlackDateFallbacks } from '../slack/message-format.ts';
import { TestRunUsageRecorder } from '../usage/test-run-usage.ts';

/** The trigger as its form has it, saved or not, and an event its filter lets through. */
export interface EventPreviewAsk {
  agent: CustomAgentConfig;
  /** Who asks, and whom the run acts as. */
  principal: AuthPrincipal;
  who: { slackTeamId: string; slackUserId: string };
  channelId: string;
  name: string;
  task: string;
  timezone: string;
  connectionAccountIds: string[];
  event: { type: string; payload: unknown };
  idempotencyKey: string;
}

export interface EventPreviewStores {
  env: PlatformEnv | undefined;
  config: ConfigStore;
  identity: IdentityStore;
  settings: SettingsStore;
  testRuns: TestRunStore;
}

/** How a run checks its access and builds its prompt. A deployment passes none, so a preview reads what the run reads. */
export interface EventPreviewSeams {
  access?: Omit<NonNullable<Parameters<typeof resolveRoutineRuntimeAccess>[3]>, 'authority'>;
  prompt?: Parameters<typeof prepareRoutinePrompt>[5];
}

export type EventPreviewAnswer =
  | { state: 'running' }
  | { state: 'failed'; message: string }
  | {
    state: 'posts' | 'nothing';
    /** Each post, as the real run would send it. */
    posts: string[];
    /** What would come with it: cards, a table, a chart, details. */
    parts: string[];
    /** The services where it checked a change and did not make it. */
    checked: string[];
    /** The services where a change it wanted did not pass its check. */
    unchecked: string[];
    /** The connections that a preview may use less of than the real run. */
    limited: string[];
  };

export async function startEventPreview(
  stores: EventPreviewStores,
  ask: EventPreviewAsk,
  seams: EventPreviewSeams = {},
  now = Date.now(),
): Promise<TestRunStartResult> {
  const { env, config, identity, settings, testRuns } = stores;
  const { agent, principal } = ask;
  const { routine, run, reference } = unsaved(ask, now);
  const access = await resolveRoutineRuntimeAccess(run, routine, env, {
    ...seams.access,
    // Always the checks of an event run, on a Channel, for the person who asks.
    authority: () => resolveReferenceAuthority(reference, env, { config, identity, settings, event: true }),
  });
  const resolved = await routinePreviewParts(access, routine.workspaceId, { env, settings, config });
  if (!resolved) throw new RuntimeModelReadinessError('provider_setup_required', access.config.model.split('/')[0]!, 'No preview runs on this model.');
  const parts = eventRunParts(resolved.parts);
  const events = [{ eventType: ask.event.type, receivedAt: now, body: trimEventPayload(ask.event.payload) }];
  const prompt = await prepareRoutinePrompt(run, routine, access, env, undefined, seams.prompt, undefined, events);

  const testRunId = `testrun_${token(20)}`;
  const coordinateToken = token(20).slice(0, 26);
  const installation = installationOwnershipOf(env);
  const plan = compileTestRunPlan(parts, {
    workspaceId: routine.workspaceId,
    actorMembershipId: principal.membershipId,
    testRunId,
    coordinateToken,
    ...(installation ? { installation } : {}),
    instructions: routinePlanInstructions(routine, run, access),
    memoryEpoch: prompt.memoryEpoch,
  });
  const name = (await identity.getUser(principal.userId))?.displayName?.trim().slice(0, 200) || 'The person';
  const initialData: TestTurnInitialData = {
    runtimePlan: plan,
    requester: { name, timezone: validTimezone(routine.timezone), askedAt: now },
    routine: eventPreviewFraming(name),
    events: events.length,
  };
  return testRuns.start({
    run: {
      testRunId,
      runToken: `tr_${token(20)}`,
      coordinateToken,
      organizationId: principal.organizationId,
      actorMembershipId: principal.membershipId,
      agentId: agent.id,
      idempotencyKey: ask.idempotencyKey,
      practiceId: null,
      newPracticeId: `${EVENT_PREVIEW_PRACTICE_ID_PREFIX}${token(20)}`,
      // Kept with the run and listed nowhere. It says nothing of the event.
      question: 'Preview of a trigger',
      questionDigest: previewDigest(ask, events[0]!.body),
      planDigest: practicePlanDigest(plan),
      admitted: { leftOut: limitedConnections(parts.connections).map(({ account }) => ({ service: practiceName(account.label) })) },
      usage: TestRunUsageRecorder.admission({
        testRunId,
        startedAt: now,
        workspaceId: routine.workspaceId,
        agentId: agent.id,
        agentLabel: agent.name,
        requesterMembershipId: principal.membershipId,
        requestedModel: access.config.model,
        ...(resolved.assignment.modelAttribution ? { modelAttribution: resolved.assignment.modelAttribution } : {}),
        credentialRefId: resolved.credential?.credentialRefId ?? null,
        credentialVersion: resolved.credential?.version ?? null,
        ...(env ? { platformEnv: env } : {}),
      }),
    },
    initialData: initialData as TestTurnInitialData & Record<string, unknown>,
    message: prompt.prompt,
  });
}

/** What the person is told. The verdict is the real run's own (normalizeRoutineModelResult). */
export function eventPreviewAnswer(view: TestRunView): EventPreviewAnswer {
  if (view.status === 'admitted' || view.status === 'running') return { state: 'running' };
  const result = view.result ?? {};
  if (view.status === 'failed') {
    if (result.funding) return { state: 'failed', message: withSlackDateFallbacks(fundingRefusalText(result.funding)) };
    return { state: 'failed', message: view.failure === 'deadline' ? 'The Agent took too long and was stopped. A real run would be stopped too.'
      : view.failure === 'cancelled' ? 'This preview was stopped.' : 'The preview didn\'t finish. Try again.' };
  }
  if (!result.routineResult) return { state: 'failed', message: 'The Agent didn\'t finish with a result, so a real run would fail.' };
  const changes = (counts: (outcome: string) => boolean) =>
    [...new Set((result.steps ?? []).flatMap(({ checked, service, outcome }) => checked && service && counts(outcome) ? [service] : []))];
  try {
    const { status, message, moreMessages = [] } = normalizeRoutineModelResult(result.routineResult, { baselineChangeKeyHash: null }, { outputPolicy: 'post' });
    const posts = status === 'no_op' ? [] : [message, ...moreMessages];
    return {
      state: posts.length > 0 ? 'posts' : 'nothing',
      posts,
      // Only a post carries them: a run that posts nothing leaves them out.
      parts: posts.length > 0 ? [...new Set((result.components ?? []).map(({ kind }) => kind))] : [],
      checked: changes((outcome) => outcome === 'ok'),
      unchecked: changes((outcome) => outcome !== 'ok'),
      limited: (result.leftOut ?? []).map(({ service }) => service),
    };
  } catch (error) {
    if (!(error instanceof RoutineRuntimeError)) throw error;
    return { state: 'failed', message: 'What the Agent wrote can\'t be posted, so a real run would fail.' };
  }
}

/** The same trigger and the same event: asked again while it runs, or moments after, it is answered by one run. */
function previewDigest({ principal, agent, channelId, name, task, timezone, connectionAccountIds, event }: EventPreviewAsk, body: string): string {
  return createHash('sha256').update(JSON.stringify([
    'chickpea-event-preview:v1', principal.organizationId, agent.id, channelId, name, task, timezone, [...connectionAccountIds].sort(), event.type, body,
  ])).digest('hex');
}

/** The last instruction, in place of a practice run's: what this run is, and what it cannot do. */
export function eventPreviewFraming(name: string): string {
  return `This is a preview of one run of a trigger, not a real run. ${name}, whom the trigger runs as, asked for it in Chickpea's Admin ` +
    'with a sample event, to see what the trigger would post. Chickpea shows them your result and posts nothing.\n\n' +
    'Do the saved task for the event data as the real run would. Only tools that read are available here, and what a post can carry: ' +
    'a table, cards, a chart or details, which they see as the post would show them. Nothing can send, post, create, change, delete or ' +
    'remember anything. If the task needs one of those, do the reading part, then say in your result what you would have done. ' +
    'Finish by calling submit_routine_result, as the real run would. Don\'t mention this preview otherwise.';
}

/**
 * The trigger, the run an event would start and whom it acts as, as saving
 * the form and one event would make them. No row is written for any of them.
 */
function unsaved(ask: EventPreviewAsk, at: number): { routine: RoutineDefinition; run: RoutineRun; reference: AgentScheduleReference } {
  const { agent, principal, who, channelId } = ask;
  const id = `${EVENT_TRIGGER_ID}preview`;
  // The save's own checks, which refuse a key or password in the task.
  const revision = validateRoutineDefinition({
    name: ask.name, description: '', taskText: ask.task, triggerKind: 'event', ...EVENT_TRIGGER_SCHEDULE,
    timezone: ask.timezone, outputPolicy: 'post', authorityMode: 'live_channel_v1',
  });
  const routine: RoutineDefinition = {
    ...revision, id, workspaceId: who.slackTeamId, channelId, destination: { kind: 'channel', channelId }, creatorUserId: who.slackUserId,
    state: 'active', version: 1, nextRunAt: null, lastScheduledAt: null, lastFinishedAt: null, consecutiveFailures: 0, lastChangeKeyHash: null,
    projectedDailyStarts: 0, reservationWindows: [], createdAt: at, createdBy: null, updatedAt: at, updatedBy: null, pausedAt: null, pausedBy: null,
    pausedReason: null, disabledAt: null, disabledBy: null, disabledReason: null, deletedAt: null, deletedBy: null,
  };
  const run: RoutineRun = {
    id: `${id}_run`, idempotencyKey: `${id}:${at}`, routineId: id, routineVersion: 1, scheduledFor: at, triggerSource: 'event', requestedBy: null,
    status: 'running', failureClass: null, publicError: null, admissionOwner: null, admissionLeaseUntil: null, flueRunId: null, queuedAt: at,
    admittedAt: at, startedAt: at, finishedAt: null, resolvedAccessHash: null, resolvedAgentId: null, resolvedAuthorityReceiptId: null,
    resolvedRunsAsMembershipId: null, model: null, providerAuthRoute: null, inputTokens: null, outputTokens: null, cacheReadTokens: null,
    cacheWriteTokens: null, costEstimate: null, costUnit: null, deadlineAt: at, sandboxSessionId: null, toolCallCount: 0, deliveryStatus: 'none',
    deliveryLeaseUntil: null, deliveryChannelId: null, deliveryMessageTs: null, changeKeyHash: null, baselineChangeKeyHash: null,
    suppressedAsNoOp: false, skipReason: null, missedSlotCount: 0, firstMissedAt: null, lastMissedAt: null, traceId: null, revision, revisionHash: '',
  };
  const reference: AgentScheduleReference = {
    scheduleId: id, agentId: agent.id, workspaceId: who.slackTeamId, channelId, destinationKind: 'channel', destinationBindingDigest: null,
    createdByMembershipId: principal.membershipId, runsAsMembershipId: principal.membershipId, authorityReceiptId: `${id}_authority`,
    requiredConnectionAccountIds: [...ask.connectionAccountIds], boundRoutineVersion: 1, state: 'active', revision: 1, createdAt: at, updatedAt: at,
  };
  return { routine, run, reference };
}
