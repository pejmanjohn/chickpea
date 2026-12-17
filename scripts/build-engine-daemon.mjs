#!/usr/bin/env node
/**
 * Bundles the in-container engine daemon and writes it into the Dockerfile's
 * generated block. The deploy builds the image from a context holding only the
 * Dockerfile, so the bundle travels inside it.
 *
 *   npm run engine-daemon:build                    # rewrite the Dockerfile block
 *   npm run engine-daemon:build -- --out FILE      # also write the bundle to FILE
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bundleEngineDaemon, engineDaemonBlock, withEngineDaemonBlock } from './lib/engine-daemon-bundle.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const out = args[0] === '--out' ? args[1] : undefined;
if (args.length && (!out || args.length !== 2)) {
  console.error('Usage: npm run engine-daemon:build -- [--out FILE]');
  process.exit(2);
}

const bundle = bundleEngineDaemon(ROOT);
const dockerfilePath = path.join(ROOT, 'Dockerfile');
const dockerfile = withEngineDaemonBlock(readFileSync(dockerfilePath, 'utf8'), engineDaemonBlock(bundle));
if (dockerfile === undefined) {
  console.error('Dockerfile needs exactly one engine daemon block between its BEGIN and END markers.');
  process.exit(1);
}
writeFileSync(dockerfilePath, dockerfile);
if (out) writeFileSync(out, bundle);
console.log(`Engine daemon: ${bundle.length} bytes.`);
