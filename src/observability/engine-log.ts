import { opaqueId } from '../work/opaque-id.ts';

export function submissionFields(id?: string) {
  if (typeof id !== 'string' || !id || id.length > 1024) return {};
  try {
    return { flueSubmissionRef: opaqueId('fluesubmission', id) };
  } catch { return {}; }
}

export function submissionRefFields(ref?: string) {
  return typeof ref === 'string' && /^fluesubmission_[a-f0-9]{40}$/.test(ref) ? { flueSubmissionRef: ref } : {};
}

export function engineLog(level: 'info' | 'warn' | 'log', line: object) {
  try { console[level](line); } catch { /* A broken sink cannot interrupt the turn. */ }
}
