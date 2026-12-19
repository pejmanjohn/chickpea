/** Runner clock only. Provider-side offsets live with the model step or CLI trace. */
export class AnswerMarks {
  private delta?: number;
  private word?: number;
  private held?: number;
  private sent?: number;
  private acknowledged?: number;
  private retired = false;

  constructor(private readonly holdChars?: number, private readonly now = Date.now) {}

  firstDelta() { this.delta ??= this.now(); }
  firstWord() { this.word ??= this.now(); }
  holdReached() { this.held ??= this.now(); }
  send() { this.sent ??= this.now(); }
  ack() { this.acknowledged ??= this.now(); }
  retire() { if (this.acknowledged !== undefined) this.retired = true; }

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
