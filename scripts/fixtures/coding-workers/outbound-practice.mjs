import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { createInterface } from 'node:readline';

import { PracticeWorker } from '../../../src/sandbox/native/practice-worker.ts';
import { assertNoPracticeKey } from '../../../tests/helpers/practice-account.ts';
import { NATIVE_READ } from '../../../tests/helpers/private-practice.ts';
import { MCP_SECRET_REF, MCP_URL } from '../../../tests/helpers/test-run-lane.ts';
import { codexHost, eraseContainers, stopContainers } from './private-codex.mjs';
import { raw } from './private-orders.mjs';

export const engine = { harness: 'codex', model: 'openai/gpt-5.4', fundingId: 'fixture-cloud' };
export const shipping = 'Order 42 ships on Tuesday.';
export const firstAnswer = 'The order number is 42.';

function checkProjection(data, workspaceOutputs) {
  assertNoPracticeKey(data);
  for (const value of ['runtimePlan', 'actorMembershipId', MCP_SECRET_REF]) {
    assert.ok(!JSON.stringify(data).includes(value), 'Unexpected ' + value);
  }
  // Slack's workspace snapshot and proposal include the configured non-secret server address.
  assert.ok(!JSON.stringify(data, (key, item) => key === 'output' && workspaceOutputs?.has(item) ? null : item).includes(MCP_URL));
}

export function codexEndpoint(mount, hostId, record, options = {}) {
  if (options.completed) checkProjection(options.completed, options.workspaceOutputs);
  let job;
  let host;
  const worker = new PracticeWorker({ hostId, ...engine }, {
    execute(turn, permit) {
      const id = job.submissionId;
      host = codexHost(mount, permit, async (body, n, seq, write) => {
        checkProjection(body, options.workspaceOutputs);
        record('request');
        if (options.slack) return options.slack(body, seq, write);
        if (n === 1 || (options.proxy && !body.input.some((item) => item.type === 'function_call_output'))) {
          assert.ok(JSON.stringify(body.input).includes(options.question ?? firstAnswer));
          assert.ok(!JSON.stringify(body).includes(raw));
          if (options.proxy) return options.proxy(body, seq, write);
          return { type: 'function_call', name: NATIVE_READ, id: 'fc_read', call_id: 'call_read',
            arguments: JSON.stringify({ order: '42' }) };
        }
        assert.ok(JSON.stringify(body.input.find((item) => item.type === 'function_call_output')).includes(raw));
        if (options.proxy) return options.proxy(body, seq, write);
        assert.equal(n, 2);
        return { type: 'message', role: 'assistant', phase: 'final_answer', id: 'msg_answer',
          content: [{ type: 'output_text', text: shipping }] };
      }, id, {
        beforeStart: () => record('launch'), observe: options.proxy ? record : undefined, retries: options.retries,
        completed: options.completed,
      });
      return host.execute(turn);
    },
    async stop() {
      if (!host) return true;
      const stopped = stopContainers(job.submissionId);
      if (stopped) record('exit');
      return stopped;
    },
    async erase() {
      eraseContainers(job.submissionId);
      record('erase');
    },
  });
  return async (message) => {
    checkProjection(message, options.workspaceOutputs);
    job ??= message.job;
    const response = await worker.receive(message);
    checkProjection(response);
    return response;
  };
}

function workerProcess(mount, path) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  process.send({ publicKey: publicKey.export({ format: 'pem', type: 'spki' }) });
  let receive;
  let socket;
  process.on('message', ({ hostId }) => {
    receive ??= codexEndpoint(mount, hostId, (event) => process.send({ event }));
    const link = createConnection(path);
    socket = link;
    const lines = createInterface({ input: link });
    lines.on('line', async (line) => {
      const { id, challenge, message } = JSON.parse(line);
      const value = challenge ? sign(null, Buffer.from(challenge), privateKey).toString('base64') : await receive(message);
      if (!link.destroyed) link.write(JSON.stringify({ id, value }) + '\n');
    });
  });
  process.on('disconnect', () => socket?.destroy());
}

function channel(socket) {
  const pending = new Map();
  let sequence = 0;
  const lines = createInterface({ input: socket });
  lines.on('line', (line) => {
    const { id, value } = JSON.parse(line);
    pending.get(id)?.(value);
  });
  socket.once('close', () => {
    for (const finish of pending.values()) finish(undefined);
  });
  return (payload) => new Promise((resolve) => {
    if (socket.destroyed) return resolve(undefined);
    const id = ++sequence;
    const timeout = setTimeout(() => socket.destroy(), 6000);
    pending.set(id, (value) => {
      clearTimeout(timeout);
      pending.delete(id);
      resolve(value);
    });
    socket.write(JSON.stringify({ id, ...payload }) + '\n');
  });
}

export async function outboundHost(mount, path, placement, owner) {
  const server = createServer();
  server.listen(path);
  await once(server, 'listening');
  const child = fork(new URL(import.meta.url), ['worker', mount, path], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DO_NOT_TRACK: '1' },
  });
  const events = [];
  const commands = [];
  let socket;
  let beforeRead;
  const exited = once(child, 'exit');
  const close = async () => {
    socket?.destroy();
    server.close();
    if (child.connected) child.disconnect();
    const timer = setTimeout(() => child.kill(), 2000);
    const [status] = await exited;
    clearTimeout(timer);
    assert.equal(status, 0);
  };
  try {
    const [hello] = await once(child, 'message', { signal: AbortSignal.timeout(10_000) });
    child.on('message', ({ event }) => events.push(event));
    const hostId = placement.hosts.pair(owner, createPublicKey(hello.publicKey), Date.now() + 120_000);
    const connect = async (coordinator) => {
      const previous = socket;
      const ready = once(server, 'connection', { signal: AbortSignal.timeout(10_000) });
      child.send({ hostId });
      [socket] = await ready;
      const link = socket;
      const call = channel(link);
      const disconnect = await coordinator.hosts.connect(hostId,
        async (challenge) => Buffer.from(await call({ challenge }), 'base64'),
        async (message) => {
          commands.push(message.command.kind);
          const response = await call({ message });
          if (beforeRead && response?.progress.kind === 'read') {
            const takeover = beforeRead;
            beforeRead = undefined;
            await takeover();
          }
          return response;
        }, () => link.destroy());
      link.once('close', disconnect);
      previous?.destroy();
    };
    await connect(placement);
    return {
      hostId, events, commands, connect, close,
      beforeRead(callback) { beforeRead = callback; },
      async drop() {
        const closed = once(socket, 'close');
        socket.destroy();
        await closed;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[2] === 'worker') workerProcess(process.argv[3], process.argv[4]);
