import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { PrivateTurn } from '../src/agents/native-practice.ts';
import { claudeCodeExecution, type ClaudeCodeLaunch } from '../src/sandbox/native/claude-code.ts';
import { PracticeWorker, readProgress, type LinkProgress } from '../src/sandbox/native/practice-worker.ts';

const FAKE_CLI = fileURLToPath(new URL('./fixtures/claude-code/fake-cli.mjs', import.meta.url));
const placeholder = 'sk-ant-oat01-cpe-' + 'ab'.repeat(16);
const instructions = 'You answer order questions. Read only.';
const message = 'Where is order 43?';
const reads = [{ name: 'read_1_lookup', description: 'Look up an order', inputSchema: { type: 'object' } }];
const ENV_KEYS = [
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_MAX_RETRIES', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR',
  'DISABLE_AUTOUPDATER', 'ENABLE_TOOL_SEARCH', 'HOME', 'LANG', 'NODE_EXTRA_CA_CERTS', 'PATH', 'TMPDIR',
];
// The fixture's /bin/sh wrapper adds PWD and SHLVL, and macOS adds its text encoding to every process.
const WRAPPER_KEYS = new Set(['PWD', 'SHLVL', '__CF_USER_TEXT_ENCODING']);

type Report = {
  argv: string[]; env: Record<string, string>; systemPrompt: string; allowed: string[]; stdin: string;
  mcp: { method: string; status: number; body?: { error?: unknown } }[]; get: number;
  calls: unknown[]; helper?: number;
};

function fakeLaunch(mode: string) {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-fake-claude-'));
  const reportFile = join(dir, 'report.json');
  const binary = join(dir, 'claude');
  writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_CLI}' '${mode}' '${reportFile}' "$@"\n`);
  chmodSync(binary, 0o755);
  const launch: ClaudeCodeLaunch = {
    binary, home: join(dir, 'home'), placeholder, maxModelRequests: 4,
    uid: process.getuid!(), gid: process.getgid!(), caFile: '/etc/cloudflare/certs/cloudflare-containers-ca.crt',
  };
  return {
    launch,
    report: () => existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, 'utf8')) as Report : undefined,
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function coordinator(launch: ClaudeCodeLaunch) {
  const job = {
    hostId: 'engine_a', harness: 'claude-code', model: 'anthropic/claude-sonnet-4-6', fundingId: 'owner',
    instanceId: 'instance', submissionId: randomUUID(), generation: 1, expiresAt: Date.now() + 60_000,
  };
  const worker = new PracticeWorker(job, claudeCodeExecution(launch));
  async function send(command: Record<string, unknown>) {
    return readProgress(job, await worker.receive({ job, command }));
  }
  async function until(kind: LinkProgress['kind']) {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const progress = await send({ kind: 'poll' });
      if (progress.kind === kind) return progress;
      assert.ok(Date.now() < deadline, `waiting for ${kind}, last ${JSON.stringify(progress)}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  return { send, until, async start() {
    await send({ kind: 'start', turn: { instructions, message, reads } });
    return until('model');
  } };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('a turn asks for a permit before the spawn and before each tool result, and answers from the result line', async () => {
  using fake = fakeLaunch('answer');
  process.env.CHICKPEA_ENGINE_KEY = 'daemon-only';
  const { send, until, start } = coordinator(fake.launch);
  try {
    assert.deepEqual(await start(), { kind: 'model', seq: 1 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(fake.report(), undefined, 'nothing is spawned before the first permit');

    await send({ kind: 'permit', seq: 1 });
    assert.deepEqual(await until('read'), { kind: 'read', seq: 2, name: 'read_1_lookup', args: { order: '43' }, callId: 'toolu_fake_1' });
    await send({ kind: 'result', seq: 2, output: 'shipped Tuesday' });
    assert.deepEqual(await until('model'), { kind: 'model', seq: 3 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(fake.report()!.calls, [], 'the CLI has no tool result before the second permit');

    await send({ kind: 'permit', seq: 3 });
    assert.deepEqual(await until('answer'), { kind: 'answer', text: 'Order 43: shipped Tuesday' });

    const report = fake.report()!;
    assert.deepEqual(Object.keys(report.env).filter((name) => !WRAPPER_KEYS.has(name)).sort(), ENV_KEYS,'the CLI environment is exactly the launch list');
    assert.equal(report.env.CLAUDE_CODE_OAUTH_TOKEN, placeholder);
    assert.equal(report.env.HOME, fake.launch.home);
    assert.equal(report.env.CLAUDE_CODE_MAX_RETRIES, '0');
    assert.equal(report.env.NODE_EXTRA_CA_CERTS, fake.launch.caFile);
    assert.equal(report.systemPrompt, instructions);
    assert.equal(report.stdin, message);
    assert.deepEqual(report.allowed, ['mcp__practice__read_1_lookup']);
    const flag = (name: string) => report.argv[report.argv.indexOf(name) + 1];
    assert.equal(flag('--model'), 'claude-sonnet-4-6');
    assert.equal(flag('--max-turns'), '4');
    assert.ok(!report.argv.includes('--bare') && !report.argv.includes('--system-prompt'));
    assert.deepEqual(report.mcp.map(({ method, status }) => `${method} ${status}`), [
      'server/discover 200', 'initialize 200', 'notifications/initialized 202', 'tools/list 200', 'tools/call 200',
    ]);
    assert.equal(report.get, 405);

    assert.deepEqual(await send({ kind: 'erase' }), { kind: 'erased' });
    assert.ok(!existsSync(fake.launch.home), 'erase removes the home directory');
  } finally {
    delete process.env.CHICKPEA_ENGINE_KEY;
  }
});

test('partial text comes only from top-level text deltas', async () => {
  using fake = fakeLaunch('answer');
  const execution = claudeCodeExecution(fake.launch);
  const deltas: string[] = [];
  const turn: PrivateTurn = {
    model: 'anthropic/claude-sonnet-4-6', effort: undefined, instructions, message, signal: new AbortController().signal,
    onAnswerDelta: (text) => deltas.push(text),
    reads: reads.map((read) => ({ ...read, call: async () => 'shipped' })),
  };
  let permits = 0;
  assert.equal(await execution.execute(turn, async () => ++permits), 'Order 43: shipped');
  assert.equal(permits, 2);
  assert.deepEqual(deltas, ['Let me ', 'check.', 'Order 43: ', 'shipped']);
  assert.equal(await execution.stop(), true);
  await execution.erase();
  assert.ok(!existsSync(fake.launch.home));
});

test('Stop during a read kills the whole process group, waits for exit, and erase then removes the home', async () => {
  using fake = fakeLaunch('stop-mid-read');
  const { send, until, start } = coordinator(fake.launch);
  await start();
  await send({ kind: 'permit', seq: 1 });
  assert.equal((await until('read')).kind, 'read');
  const helper = fake.report()!.helper!;
  assert.ok(alive(helper));
  assert.deepEqual(await send({ kind: 'stop' }), { kind: 'stopped' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(alive(helper), false, 'a process the CLI started is gone too');
  assert.ok(existsSync(fake.launch.home));
  assert.deepEqual(await send({ kind: 'erase' }), { kind: 'erased' });
  assert.ok(!existsSync(fake.launch.home));
});

for (const mode of ['exit-nonzero', 'is-error']) {
  test(`a CLI that ends with ${mode} gives no answer`, async () => {
    using fake = fakeLaunch(mode);
    const { send, until, start } = coordinator(fake.launch);
    await start();
    await send({ kind: 'permit', seq: 1, streamAnswer: true });
    assert.deepEqual(await until('stopped'), { kind: 'stopped' });
    assert.deepEqual(await send({ kind: 'erase' }), { kind: 'erased' });
    assert.ok(!existsSync(fake.launch.home));
  });
}

test('erase refuses while the CLI runs, and the launch refuses a fixture URL off loopback', async () => {
  using fake = fakeLaunch('stop-mid-read');
  const execution = claudeCodeExecution(fake.launch);
  const read = Promise.withResolvers<string>();
  const turn: PrivateTurn = {
    model: 'anthropic/claude-sonnet-4-6', effort: undefined, instructions, message, signal: new AbortController().signal,
    reads: reads.map((entry) => ({ ...entry, call: () => read.promise })),
  };
  const running = execution.execute(turn, async () => 1).catch(() => 'failed');
  while (!fake.report()?.helper) await new Promise((resolve) => setTimeout(resolve, 10));
  await assert.rejects(execution.erase(), /still running/);
  assert.ok(existsSync(fake.launch.home));
  assert.equal(await execution.stop(), true);
  assert.equal(await running, 'failed');
  await execution.erase();
  assert.ok(!existsSync(fake.launch.home));

  for (const url of ['https://api.example.com', 'http://10.0.0.1:80', 'http://127.0.0.1:80/v1']) {
    assert.throws(() => claudeCodeExecution({ ...fake.launch, fixtureMessagesUrl: url }), /loopback/);
  }
});

test('a model outside the anthropic route is refused before anything is created', async () => {
  using fake = fakeLaunch('answer');
  const execution = claudeCodeExecution(fake.launch);
  const turn: PrivateTurn = {
    model: 'openai/gpt-5.4', effort: undefined, instructions, message, signal: new AbortController().signal, reads: [],
  };
  await assert.rejects(execution.execute(turn, async () => 1), /Unsupported/);
  assert.ok(!existsSync(fake.launch.home));
});
