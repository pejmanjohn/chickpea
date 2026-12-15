import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

import { codexUsage, executeCodexPracticeTurn } from '../../../src/sandbox/native/codex.ts';
import { base, docker, fixtureSettings, sandboxImage } from './offline-codex.mjs';

const source = readFileSync(new URL('./private-responses.mjs', import.meta.url), 'utf8');
const label = (job) => 'chickpea.private-turn=' + job;

export function containers(job) {
  return docker('ps', '-aq', '--no-trunc', '--filter', 'label=' + label(job)).split('\n').filter(Boolean);
}

export function stopContainers(job) {
  const ids = containers(job);
  if (!ids.length) return false;
  for (const id of ids) {
    const state = docker('inspect', '-f', '{{.State.Status}}', id);
    if (state === 'created') {
      docker('rm', '-v', id);
      continue;
    }
    if (state === 'paused') docker('unpause', id);
    if (state === 'running' || state === 'paused') docker('kill', id);
    if (!['exited', 'dead'].includes(docker('inspect', '-f', '{{.State.Status}}', id))) return false;
  }
  return true;
}

export function eraseContainers(job) {
  const ids = containers(job);
  if (ids.length) docker('rm', '-v', ...ids);
}

export function codexHost(binaryMount, authorize, respond, job = randomUUID(), options = {}) {
  let fault;
  let exited = false;
  const requests = [];
  return {
    requests,
    get exited() { return exited; },
    async execute(turn) {
      const id = docker('create', ...base.slice(1), '--label', label(job), '--network', 'none', '--workdir', '/workspace',
        '-e', 'HOME=/tmp/home', '-e', 'CODEX_HOME=/tmp/home/.codex', '--mount', binaryMount,
        sandboxImage, '-e', 'setTimeout(() => {}, 90000)');
      options.beforeStart?.(id);
      docker('start', id);
      assert.equal(docker('inspect', '-f', '{{.HostConfig.NetworkMode}}', id), 'none');
      docker('exec', id, 'mkdir', '-p', '/tmp/home/.codex');
      docker('exec', id, 'test', '!', '-w', '/workspace');
      const providerId = docker('create', ...base.slice(1), '--label', label(job), '-i', '--network', 'container:' + id,
        sandboxImage, '--input-type=module', '-e', source);
      const provider = spawn('docker', ['start', '-ai', providerId]);
      provider.stderr.pipe(process.stderr, { end: false });
      provider.stdin.on('error', (error) => { if (!turn.signal.aborted) fault ??= error; });
      const write = (item) => provider.stdin.write(JSON.stringify(item) + '\n');
      const lines = createInterface({ input: provider.stdout });
      const ready = Promise.withResolvers();
      lines.once('close', () => ready.reject(new Error('Fixture provider closed.')));
      turn.signal.addEventListener('abort', () => ready.reject(turn.signal.reason), { once: true });
      lines.on('line', async (line) => {
        if (line === 'ready') return ready.resolve();
        try {
          const { request: body } = JSON.parse(line);
          requests.push(body);
          options.observe?.('attempt', requests.length);
          const permit = await authorize();
          assert.ok(permit, 'model access revoked');
          const item = await respond(body, requests.length, permit, write);
          if (item) write(item);
        } catch (error) {
          fault ??= error;
          if (!turn.signal.aborted) provider.stdin.write('deny\n');
        }
      });
      await ready.promise;
      const settings = [...fixtureSettings, 'sandbox_mode="read-only"', 'model_providers.fixture.stream_max_retries=0',
        'model_providers.fixture.request_max_retries=' + (options.retries ?? 0)];
      const child = spawn('docker', ['exec', '-i', id, '/codex/codex', 'app-server', '--listen', 'stdio://',
        ...settings.flatMap((setting) => ['-c', setting])]);
      if (options.observe) {
        createInterface({ input: child.stdout }).on('line', (line) => {
          try {
            const { method, params } = JSON.parse(line);
            if (method === 'thread/tokenUsage/updated') options.observe('usage', codexUsage(params.tokenUsage.total));
            if (method === 'item/agentMessage/delta') options.observe('delta', params.delta);
          } catch (error) {
            fault ??= error;
          }
        });
      }
      try {
        return await executeCodexPracticeTurn(child, '/workspace', turn, options.completed);
      } finally {
        if (fault) throw fault;
      }
    },
    async endExecution() {
      if (exited) return true;
      exited = stopContainers(job);
      if (exited) eraseContainers(job);
      return exited;
    },
  };
}
