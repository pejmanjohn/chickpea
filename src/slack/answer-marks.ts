import { createHash } from 'node:crypto';

import type { SlackRunPresentation } from './run-presentations.ts';

/** Runner clock only. Provider-side offsets live with the model step or CLI trace. */
export class AnswerMarks {
  private delta?: number;
  private word?: number;
  private held?: number;
  private sent?: number;
  private acknowledged?: number;
  private retired = false;
  private prefix?: { bytes: number; hash: string };

  constructor(private readonly holdChars?: number, private readonly now = Date.now) {}

  firstDelta() { this.delta ??= this.now(); }
  firstWord() { this.word ??= this.now(); }
  holdReached() { this.held ??= this.now(); }
  send() { this.sent ??= this.now(); }
  ack(text?: string, hash?: string) {
    this.acknowledged ??= this.now();
    if (text) this.prefix = {
      bytes: new TextEncoder().encode(text).byteLength,
      hash: hash ?? createHash('sha256').update(text).digest('hex'),
    };
  }

  replaced(presentation: SlackRunPresentation, first: string) {
    // Slack may have acknowledged more than the journal saved before recovery.
    const bytes = this.prefix?.bytes ?? presentation.stream.acknowledgedByteLength;
    const hash = this.prefix?.hash ?? presentation.stream.acknowledgedPrefixHash;
    if (!bytes || !hash) return;
    const kept = new TextEncoder().encode(first).subarray(0, bytes);
    if (createHash('sha256').update(kept).digest('hex') !== hash) this.retire(presentation);
  }

  retire(presentation?: SlackRunPresentation) {
    // Retirement can resume in a different attempt from the first Slack ack.
    if (this.acknowledged !== undefined || presentation?.stream.acknowledgedByteLength ||
        presentation?.telemetry?.firstProgressiveEffectAt !== undefined) this.retired = true;
  }

  fields(since: (at?: number) => number | undefined) {
    return {
      admissionToObservedAnswerDeltaMs: since(this.delta),
      admissionToSafeWordMs: since(this.word),
      admissionToAnswerHoldMs: since(this.held),
      admissionToAnswerSendMs: since(this.sent),
      admissionToAnswerAckMs: since(this.acknowledged),
      answerHoldChars: this.holdChars,
      shownAnswerRetired: this.retired,
    };
  }
}
