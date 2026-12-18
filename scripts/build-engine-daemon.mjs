#!/usr/bin/env node
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { engineDaemonFindings, stageEngineImage } from './lib/engine-daemon-bundle.mjs';

const root = join(import.meta.dirname, '..');
const [option, value, ...extra] = process.argv.slice(2);
if (option !== undefined && (!['--out', '--check'].includes(option) || !value || extra.length)) {
  throw new Error('Usage: npm run engine-daemon:build -- [--out FILE | --check DIRECTORY]');
}
if (option === '--check') {
  const findings = engineDaemonFindings(root, root, value);
  if (findings.length) throw new Error(findings.join('\n'));
} else {
  const context = stageEngineImage(root);
  if (option === '--out') copyFileSync(join(context, 'daemon.mjs'), value);
  console.log(context);
}
