/**
 * Slack drops a custom status two minutes after it was set, and the status
 * registry refreshes the one a turn starts with an interval (90 s) after the
 * turn registers it. A status shown less than this long before the turn
 * started still shows when that refresh lands, so the turn need not write it
 * again at once. The 10 s left over covers the two objects' clocks and the
 * refresh's own round trip.
 */
const ADMISSION_STATUS_FRESH_MS = 20_000;

/** Whether the status the state store showed at `shownAt` (its clock), at this attempt's hand-off, is still fresh. */
export function admissionStatusFresh(shownAt: number | undefined): boolean {
  return shownAt !== undefined && Date.now() - shownAt < ADMISSION_STATUS_FRESH_MS;
}

/** Admission's status write, as the hand-off carries it to the turn's first attempt for `turn_latency`. */
export interface AdmissionStatusMark {
  /** How long the hand-off waited for the write: at most the cap. */
  sentAt?: number;
  ackAt?: number;
  waitedMs: number;
  /** When the state store recorded the status Slack acknowledged (its clock); absent when it did not show. */
  shownAt?: number;
}

/** A carried mark as the runner takes it from a hand-off: anything malformed is none. */
export function parseAdmissionStatusMark(value: unknown): AdmissionStatusMark | undefined {
  const mark = value as Partial<AdmissionStatusMark> | null | undefined;
  const time = (field: unknown): field is number =>
    typeof field === 'number' && Number.isFinite(field) && field >= 0;
  if (!mark || !time(mark.waitedMs)) return undefined;
  const times = {
    ...(time(mark.sentAt) ? { sentAt: mark.sentAt } : {}),
    ...(time(mark.ackAt) ? { ackAt: mark.ackAt } : {}),
  };
  return time(mark.shownAt)
    ? { ...times, waitedMs: mark.waitedMs, shownAt: mark.shownAt }
    : { ...times, waitedMs: mark.waitedMs };
}
