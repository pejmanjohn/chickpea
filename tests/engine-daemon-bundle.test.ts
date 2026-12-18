import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

// @ts-expect-error Executable helpers are JavaScript, shared with the verifiers.
import { engineDaemonFindings, stageEngineImage } from '../scripts/lib/engine-daemon-bundle.mjs';
// @ts-expect-error Executable helpers are JavaScript, shared with the verifiers.
import { sandboxDockerfileFindings } from '../scripts/lib/source-export-policy.mjs';

const root = join(import.meta.dirname, '..');

test('staging excludes checkout files and detects changed recipe, stale bundle or checksum and extra inputs', (t) => {
  const context = stageEngineImage(root);
  t.after(() => rmSync(context, { recursive: true }));
  assert.deepEqual(readdirSync(context).sort(), ['Dockerfile', 'daemon.mjs', 'daemon.sha256']);
  assert.deepEqual(engineDaemonFindings(root, root, context), []);
  for (const name of readdirSync(context)) {
    const path = join(context, name);
    const before = readFileSync(path);
    appendFileSync(path, 'x');
    assert.deepEqual(engineDaemonFindings(root, root, context), ['Stale engine context file: ' + name]);
    writeFileSync(path, before);
  }
  writeFileSync(join(context, 'extra'), '');
  assert.match(engineDaemonFindings(root, root, context).join(), /Unexpected/);
});

test('the coding image keeps SDK parity and cannot include the engine', () => {
  assert.deepEqual(engineDaemonFindings(root), []);
  assert.deepEqual(sandboxDockerfileFindings(new Map(['Dockerfile', 'package.json'].map(name => [name, readFileSync(join(root, name))]))), []);
});

test('a staging write failure cleans up the incomplete private context', () => {
  let context = '';
  assert.throws(() => stageEngineImage(root, (prefix: string) => {
    context = mkdtempSync(prefix);
    writeFileSync(join(context, 'daemon.mjs'), 'collision');
    return context;
  }), /EEXIST/);
  assert.ok(context);
  assert.equal(existsSync(context), false);
});
