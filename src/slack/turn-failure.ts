import { classifyTurnFailure, validRunFailure, type RunStage } from '../observability/run-failure.ts';
import { AgentObservationYield, AgentPromptFailure, AgentReplyReadInterrupted, AgentRunAborted, StateStoreUnavailable } from './flue-dispatch.ts';
import { TurnFailureRecord, type Notice } from './turn-failure-record.ts';

export class TurnFailureLog extends TurnFailureRecord {
  /** An acknowledged failure may outlive the attempt that observed the error. */
  async posted() {
    const saved = this.dispatch.flueSettlement;
    const failed = saved && saved.outcome !== 'completed' ? saved : undefined;
    this.end(await classifyTurnFailure(undefined, 'model', undefined, {
      saved: true, ...(failed && { kind: failed.failureKind }),
      ...(failed?.outcome === 'aborted' && { relay: 'AgentRunAborted' }),
    }), 'posted');
  }

  async failed(error: unknown, notice: Notice, at?: RunStage, noticeError?: unknown) {
    const { dispatchReceipt, dispatchEnvelope, flueSettlement } = this.dispatch;
    const prompt = error instanceof AgentPromptFailure ? error : undefined;
    const relay = error instanceof AgentReplyReadInterrupted ? 'AgentReplyReadInterrupted'
      : error instanceof AgentObservationYield ? 'AgentObservationYield'
      : error instanceof StateStoreUnavailable ? 'StateStoreUnavailable'
      : error instanceof AgentRunAborted ? 'AgentRunAborted'
      : prompt?.recoveryRequired ? 'reconciliation' : undefined;
    const saved = !!prompt && !prompt.cause && flueSettlement?.outcome === 'failed';
    const stage = at === 'model' && flueSettlement?.outcome === 'completed' ? 'delivery'
      : at ?? (flueSettlement ? 'delivery' : dispatchReceipt ? 'model' : dispatchEnvelope ? 'dispatch' : 'prepare');
    // The wrapper's status belongs to the relay, never to the provider.
    const failure = !relay && validRunFailure(prompt?.diagnostic) ? prompt.diagnostic
      : await classifyTurnFailure(prompt ? prompt.cause : error, stage, this.plan?.runtimeModelRoute?.source, {
        ...(prompt && { kind: prompt.kind }), ...(relay && { relay }), saved: saved && stage === 'model',
      });
    const rejected = noticeError === undefined ? undefined : await classifyTurnFailure(noticeError, 'delivery', undefined, {});
    this.end(failure, notice, rejected);
  }
}
