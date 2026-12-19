const required = [
  'stateReadBatch', 'planFreeze', 'memory', 'memoryLease', 'history', 'names',
  'judgmentBasis', 'managementJudgment', 'usageAdmission', 'presentationEligibility',
] as const;
const agent = ['agentEntry', 'modelRequestSent', 'modelHeaders'] as const;
type Point = typeof required[number] | typeof agent[number] |
  'handoffSent' | 'runnerAdmit' | 'runnerAlarm' | 'beginReturned' | 'titleDone' |
  'openingStatusSent' | 'openingStatusAck' | 'promptAssembled' | 'envelopeReady' |
  'stageStart' | 'stageReturn' | 'dispatchSend' | 'runnerResult' | 'presenterSend' | 'slackAck';

/** Attempt-local wall clocks. Never copy arbitrary reply metadata to the sink. */
export class TurnTimeline {
  private readonly points = new Map<Point, number>();
  directMessage = false;
  historyRead = false;
  namesCacheMiss = false;
  awaitedClassifier = false;

  mark(point: Point, at = Date.now()): void {
    if (!this.points.has(point) && Number.isFinite(at)) this.points.set(point, at);
  }

  fromAgent(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    for (const point of agent) {
      const at = (value as Record<string, unknown>)[point];
      if (typeof at === 'number') this.mark(point, at);
    }
  }

  fields(admission?: number) {
    if (admission === undefined) return {};
    const offsets: Record<string, number> = {};
    for (const [point, at] of this.points) offsets[point + 'Ms'] = at - admission;
    const inputs = required.flatMap(point => this.points.has(point) ? [this.points.get(point)!] : []);
    return {
      ...offsets,
      lastRequiredInputMs: inputs.length ? Math.max(...inputs) - admission : undefined,
      directMessage: this.directMessage,
      historyRead: this.historyRead,
      namesCacheMiss: this.namesCacheMiss,
      awaitedClassifier: this.awaitedClassifier,
    };
  }
}
