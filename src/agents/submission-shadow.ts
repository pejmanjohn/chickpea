import { hostAnswerRelease } from '../slack/presentation-tool-policy.ts';
import { boardTasksEnabled } from './board-tool-mount.ts';
import { classifySubmission, mountedDeclarations, renderSubmission, type RenderFacts } from './early-submission.ts';
import type { RuntimePlanV2 } from './runtime-plan.ts';
import { submissionDigests, type SubmissionShadow } from './submission-digest.ts';
import type { SlackTurnInputV1 } from './turn-input.ts';
import type { FlueDispatchEnvelopeV1 } from '../slack/turn-job-types.ts';

export function shadowSubmission(
  plan: RuntimePlanV2,
  envelope: Extract<FlueDispatchEnvelopeV1, { schemaVersion: 2 }>,
  staged: Pick<SlackTurnInputV1, 'memoryBlock' | 'turnEnvelope'> & { replay?: boolean },
  lastInputAt: number,
  render = renderSubmission,
  capture?: (body: import('./submission-digest.ts').Submission) => void,
  env?: import('../config/state-backend.ts').PlatformEnv,
): SubmissionShadow {
  const started = Date.now();
  try {
    const facts: RenderFacts = {
      plan, delivery: envelope.message, agent: staged.turnEnvelope?.agent, memoryBlock: staged.memoryBlock,
      freshInstance: envelope.uid === null && !!envelope.initialData && !envelope.previousBinding && envelope.freshInstance === true,
      replay: staged.replay === true, fileRepairRequested: envelope.fileRepairRequested,
      kept: envelope.workspaceChangeToolsKept, continuing: !!envelope.uid, board: boardTasksEnabled(undefined),
      date: new Date(lastInputAt).toLocaleDateString('en-US', {
        weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
      }),
    };
    const input = { ...facts, env, tools: mountedDeclarations(facts) };
    const reason = classifySubmission(input);
    const body = render(input);
    if (hostAnswerRelease(env, envelope.message.body, plan.conversation.channelId)) body.signals.streamAnswer = true;
    const digests = submissionDigests(body);
    if (reason === 'static' || reason === 'static_if_same_build') capture?.(body);
    return { lastInputAt, renderMs: Date.now() - started, reason, digests };
  } catch {
    return { lastInputAt, renderMs: Date.now() - started, reason: 'render_failed' };
  }
}
