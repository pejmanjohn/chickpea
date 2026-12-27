import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkEnginePublication } from '../../src/model-catalog/engine-schema.ts';

export function verifyEngineModels(root, source = root) {
  const path = 'catalog/engines.json';
  const base = spawnSync('git', ['show', 'origin/main:' + path], { cwd: root });
  if (base.error) throw base.error;
  if (base.status !== 0 && base.status !== 128) throw new Error(base.stderr.toString());
  checkEnginePublication(readFileSync(join(source, path)), base.status === 0 ? base.stdout : undefined);
}
