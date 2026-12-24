import { createHash } from 'node:crypto';

/** Its own module, with no imports of ours: log code that runs in the companion Worker uses it. */
export function opaqueId(prefix: string, value: string): string {
  return `${prefix}_${createHash('sha256').update(value).digest('hex').slice(0, 40)}`;
}
