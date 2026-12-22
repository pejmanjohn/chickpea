import { DatabaseSync } from 'node:sqlite';

import type { TurnInputSql } from '../../src/agents/turn-input.ts';
import { CLOUDFLARE_LIKE_PATTERN_BYTES } from '../../src/state/node-state-db.ts';

export function sqlStorage(path = ':memory:'): TurnInputSql & { db: DatabaseSync } {
  const db = new DatabaseSync(path);
  db.limits.likePatternLength = CLOUDFLARE_LIKE_PATTERN_BYTES;
  return {
    db,
    exec(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      if (/^\s*(SELECT|PRAGMA)/i.test(query)) {
        const rows = statement.all(...(bindings as never[])) as Record<string, unknown>[];
        return { toArray: () => rows };
      }
      statement.run(...(bindings as never[]));
      return { toArray: () => [] };
    },
  };
}
