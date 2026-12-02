/**
 * What makes two practice asks the same, once the question itself is gone:
 * its digest. Admission computes it (mcp-v5/test-runs.ts,
 * mcp-v5/schedule-preview.ts); the state store only compares it, so Worker
 * startup never loads this.
 */
import { createHash } from 'node:crypto';

/**
 * The question's digest, so a key or a repeat can match an ask after the
 * question itself is gone. Salted with the installation's organization; it is
 * erased with the question.
 */
export function practiceQuestionDigest(organizationId: string, question: string): string {
  return createHash('sha256').update(`chickpea-practice-question:v1:${organizationId}:${question}`).digest('hex');
}

/**
 * A schedule preview's: one ask per schedule version, so a second preview
 * while one is going, or moments after it answered, reads that one, and an
 * edit to the schedule asks anew. Salted apart from every question's.
 */
export function schedulePreviewDigest(organizationId: string, scheduleId: string, version: number): string {
  return createHash('sha256').update(`chickpea-schedule-preview:v1:${organizationId}:${scheduleId}:${version}`).digest('hex');
}
