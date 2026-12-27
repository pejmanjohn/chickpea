#!/usr/bin/env node

import { verifyEngineModels } from './lib/engine-models.mjs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
verifyEngineModels(root);
const node = process.execPath;
const commands = [
  ['--import', 'tsx', 'scripts/build-model-catalog.mjs'],
  [
    'scripts/run-tests.mjs',
    'tests/engine-catalog.test.ts',
    'tests/engine-model-routing.test.ts',
    'tests/model-catalog.test.ts',
    'tests/model-catalog-refresh.test.ts',
    'tests/model-catalog-concurrency.test.ts',
    'tests/model-catalog-routing.test.ts',
    'tests/model-compat-provider.test.ts',
    'tests/workspace-routing.test.ts',
    'tests/workspace-connection.test.ts',
  ],
];

for (const args of commands) {
  const result = spawnSync(node, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
