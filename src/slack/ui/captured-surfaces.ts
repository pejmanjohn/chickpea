import type { UiSurfaceRecord } from './surface.ts';

/**
 * A practice run's components as surfaces, carried from turn to turn in the
 * run's data: what a press settles and update_card finds (captured-card-store.ts).
 */
export const SLACK_CAPTURED_SURFACES_DATA_NAME = 'slackCapturedSurfaces';

const STATUSES = new Set<UiSurfaceRecord['status']>(['pending_delivery', 'open', 'resolved', 'superseded', 'expired', 'failed']);

/** The surfaces a turn's data part carries: the last write, each a stored record. */
export function parseCapturedSurfaces(value: unknown): UiSurfaceRecord[] {
  const entries = Array.isArray(value) ? value : value === undefined ? [] : [value];
  const last = entries.at(-1);
  if (!Array.isArray(last)) return [];
  return last.filter(isSurfaceRecord);
}

function isSurfaceRecord(value: unknown): value is UiSurfaceRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<UiSurfaceRecord>;
  return typeof record.id === 'string' && record.namespace === 'ui' && typeof record.spec === 'object' && record.spec !== null &&
    typeof record.status === 'string' && STATUSES.has(record.status) && typeof record.turnJobId === 'string' &&
    typeof record.createdAt === 'number' && typeof record.expiresAt === 'number';
}
