import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// @ts-expect-error Executable helpers are JavaScript, shared with the verifiers.
import { bundleEngineDaemon, engineDaemonFindings, stageEngineImage } from '../scripts/lib/engine-daemon-bundle.mjs';
// @ts-expect-error Executable helpers are JavaScript, shared with the verifiers.
import { sandboxDockerfileFindings } from '../scripts/lib/source-export-policy.mjs';

const root = join(import.meta.dirname, '..');

test('staging excludes checkout files and detects changed recipe, stale bundle or checksum and extra inputs', (t) => {
  const context = stageEngineImage(root);
  t.after(() => rmSync(context, { recursive: true }));
  assert.deepEqual(readdirSync(context).sort(), ['Dockerfile', 'daemon.mjs', 'daemon.sha256', 'pdf-page.c']);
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

test('the daemon build refuses a different SDK CLI version or x64 checksum', t => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-engine-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const sdk = 'node_modules/@anthropic-ai/claude-agent-sdk';
  mkdirSync(join(dir, sdk), { recursive: true });
  const pkg = JSON.parse(readFileSync(join(root, sdk, 'package.json'), 'utf8'));
  const manifest = JSON.parse(readFileSync(join(root, sdk, 'manifest.json'), 'utf8'));
  for (const wrongVersion of [true, false]) {
    writeFileSync(join(dir, sdk, 'package.json'), JSON.stringify({ ...pkg, claudeCodeVersion: wrongVersion ? '0' : pkg.claudeCodeVersion }));
    if (!wrongVersion) manifest.platforms['linux-x64'].checksum = '0';
    writeFileSync(join(dir, sdk, 'manifest.json'), JSON.stringify(manifest));
    assert.throws(() => bundleEngineDaemon(root, dir), /SDK and pinned image CLI disagree/);
  }
});

test('the daemon build checks the CLI version used for both registry and transcripts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-engine-pin-'));
  t.after(() => rmSync(dir, { recursive: true }));
  for (const name of ['package.json', 'engine-image/Dockerfile', 'src/sandbox/native/engine-spec.ts',
    'src/sandbox/native/codex-driver.ts', 'src/sandbox/native/cli-pins.json']) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    const source = readFileSync(join(root, name), 'utf8');
    writeFileSync(join(dir, name), source.replace(/CLAUDE_VERSION = '[^']+'/, "CLAUDE_VERSION = '0'"));
  }
  assert.throws(() => bundleEngineDaemon(dir, root), /Stale engine pin in .*engine-spec/);
});
