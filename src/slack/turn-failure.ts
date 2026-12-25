import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import { closedEnding } from '../observability/engine-failure.ts';
import { runCount, runEngine, validRunFailure, type RunFailure, type RunStage } from '../observability/run-failure.ts';
import { opaqueRunRef, type TurnWork } from '../observability/runtime-latency.ts';
import { runFailure } from '../routines/execution-failure.ts';
import { opaqueId } from '../work/opaque-id.ts';
import { closedProviderFacts, knownErrorKind, knownPlatformReset, knownTurnSlackCode } from './agent-failure-diagnostics.ts';
import { AgentPromptFailure, type SlackFlueDispatchState } from './flue-dispatch.ts';
import { slackTurnSurface } from './thread-key.ts';
import type { PendingTurnJob } from './turn-jobs.ts';
import { isWebConversationId } from './web-conversation-id.ts';

type Notice = 'posted' | 'not_posted' | 'unknown';
type Job = Pick<PendingTurnJob, 'id' | 'runId' | 'turn' | 'enqueuedAt' | 'attempts' | 'runtimePlan'>;
type Dispatch = Pick<SlackFlueDispatchState, 'dispatchReceipt' | 'dispatchEnvelope' | 'earlySubmissionId' | 'flueSettlement'>;

function turnKind({ id, turn }: Job) {
  // Slack OAuth copies the original turn, including any ask or hand-off.
  if (id.startsWith('oauthresume:') || turn.setupWake) return 'resumed';
  if (turn.frontDesk) return 'handoff';
  if (turn.agentAsk) return 'agent_ask';
  if (isWebConversationId(turn.channelId)) return 'web_chat';
  return slackTurnSurface(turn) === 'direct' ? 'direct_message' : 'slack_thread';
}

/** One attempt owns both the original error and any replay of its recovery notice. */
export class TurnFailureLog {
  plan: RuntimePlanV2 | undefined;
  work?: TurnWork;
  private emitted = false;
  private readonly start: number;

  constructor(private readonly job: Job, private readonly dispatch: Dispatch = {}) {
    this.plan = job.runtimePlan;
    this.start = job.enqueuedAt ?? Date.now();
  }

  failed(error: unknown, notice: Notice, at?: RunStage) {
    const { dispatchReceipt, dispatchEnvelope, flueSettlement } = this.dispatch;
    const stage = at ?? (error instanceof AgentPromptFailure && error.recoveryRequired ? 'dispatch'
      : flueSettlement ? 'delivery' : dispatchReceipt ? 'model' : dispatchEnvelope ? 'dispatch' : 'prepare');
    const prompt = error instanceof AgentPromptFailure ? error : undefined;
    // The wrapper's status belongs to the relay, never to the provider.
    const failure = validRunFailure(prompt?.diagnostic) ? prompt.diagnostic : runFailure(prompt ? prompt.cause : error, stage,
      this.plan?.runtimeModelRoute?.source, {
        ...(prompt && { kind: prompt.kind }), saved: !!flueSettlement && !prompt?.cause && stage === 'model',
      });
    this.end(failure, notice);
  }

  end(failure: RunFailure, notice: Notice) {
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
        ...closedEnding(failure.ending), ...closedProviderFacts(failure.detail ?? {}),
        ...(knownErrorKind(errorKind) ? { errorKind } : {}),
        ...(knownPlatformReset(platformReset) ? { platformReset } : {}),
        ...(knownTurnSlackCode(slackErrorCode) ? { slackErrorCode } : {}),
        ...(cause === 'unknown' ? { swallowedAt: failure.swallowedAt === 'routine_prepare' ? 'turn_prepare'
          : failure.swallowedAt === 'routine_execution' ? 'turn_execution' : failure.swallowedAt } : {}),
        attempt: runCount(job.attempts + 1), elapsedMs: Math.max(0, Date.now() - this.start),
        modelSteps: runCount(work?.modelSteps) ?? 0,
        toolCalls: runCount(work?.toolCalls ?? (settlement?.outcome === 'completed' ? 0 : settlement?.toolCallCount)) ?? 0,
        flueSubmissionRefs: submission ? [opaqueId('fluesubmission', submission)] : [],
      });
    } catch { /* Never affect the ending. */ }
  }
}
