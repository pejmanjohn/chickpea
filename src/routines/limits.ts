export const ROUTINE_LIMITS = {
  activeDeployment: 100,
  activeChannel: 20,
  // A five-minute routine consumes 288 starts/day. Keep a per-routine ceiling
  // while leaving enough deployment headroom for that routine to coexist with
  // ordinary hourly and daily work.
  scheduledStartsPerRoutinePerDay: 300,
  scheduledStartsPerDay: 600,
  runNowStartsPerDay: 10,
  totalStartsRollingDay: 610,
  startsPerRollingFifteenMinutes: 8,
  reservationLookaheadMs: 48 * 60 * 60 * 1_000,
  dueClaimsPerHeartbeat: 25,
  concurrentDeploymentRuns: 4,
  concurrentRunsPerRoutine: 1,
  // Event triggers and their runs, counted apart from schedules so neither uses the other's room.
  activeEventTriggers: 50,
  activeEventTriggersPerChannel: 10,
  concurrentEventRuns: 2,
  eventStartsPerRollingFifteenMinutes: 4,
  minimumIntervalMs: 5 * 60 * 1_000,
  admissionGraceMs: 15 * 60 * 1_000,
  admissionLeaseMs: 2 * 60 * 1_000,
  deliveryLeaseMs: 2 * 60 * 1_000,
  observationLeaseMs: 90 * 1_000,
  observationRenewMs: 30 * 1_000,
  deliveryRecoveryWindowMs: 5 * 60 * 1_000,
  maxDeliveryAttempts: 3,
  repeatedRecoveryThreshold: 3,
  recoveryEventRetentionMs: 30 * 24 * 60 * 60 * 1_000,
  operatorIncidentRetentionMs: 90 * 24 * 60 * 60 * 1_000,
  recoveryDeliveryUnknownAfterMs: 24 * 60 * 60 * 1_000,
  deliveryRateLimitMaxRetries: 1,
  deliveryRateLimitMaxRetryAfterMs: 30 * 1_000,
  // A brake on a run gone wrong, not a design cap. Paced at Slack's per-channel
  // post rate, ten posts take about ten seconds of the two-minute delivery lease.
  maxPostsPerRun: 10,
  postSpacingMs: 1_000,
  confirmationTtlMs: 15 * 60 * 1_000,
  confirmationPurgeDelayMs: 24 * 60 * 60 * 1_000,
  occurrenceDeadlineMs: 15 * 60 * 1_000,
  scheduleActionRetentionMs: 30 * 24 * 60 * 60 * 1_000,
  metadataRetentionMs: 365 * 24 * 60 * 60 * 1_000,
  maxNameCodePoints: 80,
  maxNameBytes: 320,
  maxDescriptionCodePoints: 280,
  maxDescriptionBytes: 1_120,
  maxTaskBytes: 8_192,
  maxSourceRequestBytes: 8_192,
  maxChangeKeyBytes: 1_024,
  maxPublicErrorBytes: 512,
} as const;

/** Body-free operator contract shared by Admin and documentation. */
export function routineOperatorLimits(): Record<string, number> {
  return {
    activeDeployment: ROUTINE_LIMITS.activeDeployment,
    activeChannel: ROUTINE_LIMITS.activeChannel,
    scheduledStartsPerRoutinePerDay: ROUTINE_LIMITS.scheduledStartsPerRoutinePerDay,
    scheduledStartsPerDay: ROUTINE_LIMITS.scheduledStartsPerDay,
    runNowStartsPerDay: ROUTINE_LIMITS.runNowStartsPerDay,
    totalStartsRollingDay: ROUTINE_LIMITS.totalStartsRollingDay,
    startsPerRollingFifteenMinutes: ROUTINE_LIMITS.startsPerRollingFifteenMinutes,
    reservationLookaheadHours: ROUTINE_LIMITS.reservationLookaheadMs / (60 * 60 * 1_000),
    concurrentDeploymentRuns: ROUTINE_LIMITS.concurrentDeploymentRuns,
    concurrentRunsPerRoutine: ROUTINE_LIMITS.concurrentRunsPerRoutine,
    minimumIntervalMinutes: ROUTINE_LIMITS.minimumIntervalMs / 60_000,
    admissionGraceMinutes: ROUTINE_LIMITS.admissionGraceMs / 60_000,
    occurrenceDeadlineMinutes: ROUTINE_LIMITS.occurrenceDeadlineMs / 60_000,
    retentionDays: ROUTINE_LIMITS.metadataRetentionMs / (24 * 60 * 60 * 1_000),
  };
}
