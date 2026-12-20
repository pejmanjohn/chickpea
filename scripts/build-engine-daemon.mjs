#!/usr/bin/env node
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { engineDaemonFindings, engineRecipeDigest, recipeDigest, stageEngineImage } from './lib/engine-daemon-bundle.mjs';

const root = join(import.meta.dirname, '..');
const [option, value, ...extra] = process.argv.slice(2);
if (option === '--pin' && !value) {
  const helper = join(root, 'scripts/lib/engine-daemon-bundle.mjs');
  writeFileSync(helper, readFileSync(helper, 'utf8').replace(recipeDigest, engineRecipeDigest(root)));
} else if (option !== undefined && (!['--out', '--check'].includes(option) || !value || extra.length)) {
  throw new Error('Usage: npm run engine-daemon:build -- [--pin | --out FILE | --check DIRECTORY]');
} else if (option === '--check') {
  const findings = engineDaemonFindings(root, root, value);
  if (findings.length) throw new Error(findings.join('\n'));
} else {
  const context = stageEngineImage(root);
  if (option === '--out') copyFileSync(join(context, 'daemon.mjs'), value);
  console.log(context);
}
