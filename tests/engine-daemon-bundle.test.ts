import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// @ts-expect-error Executable helpers are JavaScript, shared with the verifiers.
import { bundleEngineDaemon, engineDaemonFindings } from '../scripts/lib/engine-daemon-bundle.mjs';
// @ts-expect-error Executable helpers are JavaScript, shared with the verifiers.
import { sandboxDockerfileFindings } from '../scripts/lib/source-export-policy.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');

test('the committed Dockerfile carries a fresh build of the engine daemon', () => {
  assert.deepEqual(engineDaemonFindings(dockerfile, root, root), []);
  assert.ok(bundleEngineDaemon(root).equals(bundleEngineDaemon(root)), 'two builds give the same bytes');
});

test('a block that differs from a fresh build by one character, or a missing or repeated block, is a finding', () => {
  const at = dockerfile.indexOf("printf %s \\\n'") + 20;
  const edited = dockerfile.slice(0, at) + (dockerfile[at] === 'A' ? 'B' : 'A') + dockerfile.slice(at + 1);
  assert.match(engineDaemonFindings(edited, root, root).join(), /differs from a fresh build/);
  const block = dockerfile.slice(dockerfile.indexOf('# BEGIN engine daemon'), dockerfile.indexOf('# END engine daemon') + 19);
  assert.match(engineDaemonFindings(dockerfile.replace(block, ''), root, root).join(), /exactly one/);
  assert.match(engineDaemonFindings(dockerfile + '\n' + block + '\n', root, root).join(), /exactly one/);
});

test('the generated block keeps the sandbox base image rule satisfied', () => {
  const packageJson = readFileSync(new URL('../package.json', import.meta.url));
  assert.deepEqual(sandboxDockerfileFindings(new Map([['Dockerfile', Buffer.from(dockerfile)], ['package.json', packageJson]])), []);
});
