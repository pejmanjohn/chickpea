import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import { closedEnding } from '../observability/engine-failure.ts';
import { runCount, runEngine, type RunFailure } from '../observability/run-failure.ts';
import { opaqueRunRef, type TurnWork } from '../observability/runtime-latency.ts';
import { opaqueId } from '../work/opaque-id.ts';
import { closedProviderFacts, knownErrorKind, knownPlatformReset, knownTurnSlackCode } from '../observability/error-facts.ts';
import type { SlackFlueDispatchState } from './flue-dispatch.ts';
import { slackTurnSurface } from './thread-key.ts';
import type { PendingTurnJob } from './turn-jobs.ts';
import { isWebConversationId } from './web-conversation-id.ts';

export type Notice = 'posted' | 'not_posted' | 'unknown';
type Job = Pick<PendingTurnJob, 'id' | 'runId' | 'enqueuedAt' | 'attempts' | 'runtimePlan'> & { turn?: PendingTurnJob['turn'] };
type Dispatch = Pick<SlackFlueDispatchState, 'dispatchReceipt' | 'dispatchEnvelope' | 'earlySubmissionId' | 'flueSettlement'>;

function turnKind({ id, turn }: Job) {
  if (!turn) return 'unknown';
  // Slack OAuth copies the original turn, including any ask or hand-off.
  if (id.startsWith('oauthresume:') || turn.setupWake) return 'resumed';
  if (turn.frontDesk) return 'handoff';
  if (turn.agentAsk) return 'agent_ask';
  if (isWebConversationId(turn.channelId)) return 'web_chat';
  return slackTurnSurface(turn) === 'direct' ? 'direct_message' : 'slack_thread';
}

/** One attempt owns both the original error and any replay of its recovery notice. */
export class TurnFailureRecord {
  plan: RuntimePlanV2 | undefined;
  work?: TurnWork;
  private emitted = false;
  private readonly start: number;

  constructor(private readonly job: Job, protected readonly dispatch: Dispatch = {}, private readonly attempt = job.attempts + 1) {
    this.plan = job.runtimePlan;
    this.start = job.enqueuedAt ?? Date.now();
  }

  end(failure: RunFailure, notice: Notice, rejected?: RunFailure) {
    if (this.emitted) return;
    this.emitted = true;
    try {
      const { job, dispatch, work } = this;
      const settlement = dispatch.flueSettlement;
      const submission = dispatch.dispatchReceipt?.submissionId ?? dispatch.earlySubmissionId;
      const { cause, stage, errorKind, platformReset, slackErrorCode } = failure;
      console.error({
        component: 'runtime', event: 'run.failed', outcome: 'failed', kind: turnKind(job),
        engine: runEngine(this.plan), runRef: opaqueRunRef(job.runId ?? job.id), cause, stage, notice,
        ...(rejected && { noticeErrorKind: knownErrorKind(rejected.errorKind) ? rejected.errorKind : 'unknown' }),
        ...(knownTurnSlackCode(rejected?.slackErrorCode) ? { noticeSlackErrorCode: rejected.slackErrorCode } : {}),
        ...closedEnding(failure.ending), ...closedProviderFacts(failure.detail ?? {}),
        ...(knownErrorKind(errorKind) ? { errorKind } : {}),
        ...(knownPlatformReset(platformReset) ? { platformReset } : {}),
        ...(knownTurnSlackCode(slackErrorCode) ? { slackErrorCode } : {}),
        ...(cause === 'unknown' ? { swallowedAt: failure.swallowedAt === 'routine_prepare' ? 'turn_prepare'
          : failure.swallowedAt === 'routine_execution' ? 'turn_execution' : failure.swallowedAt } : {}),
        attempt: runCount(this.attempt), elapsedMs: Math.max(0, Date.now() - this.start),
        modelSteps: runCount(work?.modelSteps) ?? 0,
        toolCalls: runCount(work?.toolCalls ?? (settlement?.outcome === 'completed' ? 0 : settlement?.toolCallCount)) ?? 0,
        flueSubmissionRefs: submission ? [opaqueId('fluesubmission', submission)] : [],
      });
    } catch { /* Never affect the ending. */ }
  }
}
