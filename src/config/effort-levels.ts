/**
 * Reasoning effort a chat-model selection may carry. Pi's `minimal` and `off`
 * are never offered: Pi reports `minimal` whenever a model's map omits it, and
 * `off` breaks models that refuse disabled thinking.
 */
export const MODEL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ModelEffort = (typeof MODEL_EFFORTS)[number];

export function isModelEffort(value: unknown): value is ModelEffort {
  return typeof value === 'string' && (MODEL_EFFORTS as readonly string[]).includes(value);
}
