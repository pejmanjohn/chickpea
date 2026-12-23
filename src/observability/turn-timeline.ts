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
  steering?: unknown;
  bundleHits = 0;
  bundleVersions = false;
  bundleValidated = false;
  directMessage = false;
  historyRead = false;
  namesCacheMiss = false;
  awaitedClassifier = false;

  constructor(clocks?: {
    sentAt: number;
    enteredAt: number;
    beganAt: number;
    status?: import('../slack/admission-mark.ts').AdmissionStatusMark | undefined;
  }, alarm?: number) {
    if (alarm !== undefined) this.mark('runnerAlarm', alarm);
    if (!clocks) return;
    this.mark('handoffSent', clocks.sentAt);
    this.mark('runnerAdmit', clocks.enteredAt);
    this.mark('beginReturned', clocks.beganAt);
    if (clocks.status?.sentAt !== undefined) this.mark('openingStatusSent', clocks.status.sentAt);
    if (clocks.status?.ackAt !== undefined) this.mark('openingStatusAck', clocks.status.ackAt);
  }

  mark(point: Point, at = Date.now()): void {
    if (!this.points.has(point) && Number.isFinite(at)) this.points.set(point, at);
  }

  fromAgent(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    this.steering = (value as Record<string, unknown>).steering;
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
      bundleHits: this.bundleHits,
      bundleVersions: this.bundleVersions,
      bundleValidated: this.bundleValidated,
      directMessage: this.directMessage,
      historyRead: this.historyRead,
      namesCacheMiss: this.namesCacheMiss,
      awaitedClassifier: this.awaitedClassifier,
    };
  }
}
