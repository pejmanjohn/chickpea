import { spawnSync } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as v from 'valibot';

import { checkImage, CLAUDE_BINARY, cleanupArgs, consumeKey, CONTAINER_CA, ENGINE_UID, SETPRIV, trustContainerCA } from './engine-bootstrap.ts';
import type { PracticeJob } from '../../state/native-practice-port.ts';
import { claudeCodeExecution, type ClaudeCodeLaunch } from './claude-code.ts';
import {
  daemonRequest, ENGINE_DAEMON_PORT, ENGINE_DAEMON_PROTOCOL, ENGINE_KEY_HEADER, ENGINE_TURN_MAX_MS,
  type DaemonError, type DaemonHealth, type DaemonReply, type DaemonRequest, type EngineLaunch,
} from './daemon-protocol.ts';
import { EngineTiming } from './engine-timing.ts';
import { MAX_ENGINE_RESULT_LENGTH, PracticeWorker, type LinkRequest, type WorkerExecution } from './practice-worker.ts';

const HARNESS = 'claude-code';
const MAX_BODY = 4 * 1024 * 1024;
const HOLD_INTERVAL_MS = 10;

export interface DaemonOptions {
  boot: string;
  key: string;
  timing?: EngineTiming;
  execution(launch: EngineLaunch): WorkerExecution;
}

export interface DaemonInput {
  method: string;
  path: string;
  key: string | undefined;
  body: string;
}

export interface DaemonOutput {
  status: number;
  body?: DaemonHealth | DaemonReply;
}

type Session = { job: PracticeJob; worker: PracticeWorker; last?: string };
type Reply = Awaited<ReturnType<PracticeWorker['receive']>>;

const digest = (value: string) => createHash('sha256').update(value).digest();
const settled = (kind: string) => kind === 'answer' || kind === 'stopped' || kind === 'erased';

/** Request handler of the in-container engine daemon. One session at a time, keyed by the link submission id. */
export function engineDaemon(options: DaemonOptions): (input: DaemonInput) => Promise<DaemonOutput> {
  const { boot } = options;
  const key = digest(options.key);
  let session: Session | undefined;
  let starting = Promise.resolve();

  function ok(reply: Reply): DaemonOutput {
    const body = { v: ENGINE_DAEMON_PROTOCOL, boot, ok: true, reply } as const;
    if (options.timing && settled(reply.progress.kind)) {
      const timed = { ...body, timing: options.timing.snapshot() };
      // A near-limit answer must still fit the existing response budget.
      if (Buffer.byteLength(JSON.stringify(timed)) <= 512 * 1024) return { status: 200, body: timed };
    }
    return { status: 200, body };
  }
  const refuse = (error: DaemonError): DaemonOutput => ({ status: 200, body: { v: ENGINE_DAEMON_PROTOCOL, boot, ok: false, error } });

  async function receive(current: Session, request: LinkRequest): Promise<Reply> {
    const reply = await current.worker.receive(request);
    if (request.job.generation > current.job.generation) current.job = request.job;
    return reply;
  }

  async function release(current: Session, restoring: boolean) {
    const poll = { job: current.job, command: { kind: 'poll' as const } };
    const { progress } = await current.worker.receive(poll);
    if (progress.kind === 'erased') return true;
    if (restoring || !settled(progress.kind)) return false;
    const erase = await current.worker.receive({ job: current.job, command: { kind: 'erase' } });
    return erase.progress.kind === 'erased';
  }

  async function start(launch: EngineLaunch, request: LinkRequest): Promise<DaemonOutput> {
    const { job } = request;
    if (job.harness !== HARNESS) return refuse('invalid');
    if (session?.job.submissionId === job.submissionId) return ok(await receive(session, request));
    if (session && !await release(session, launch.restore !== undefined).catch(() => false)) return refuse('busy');
    const { hostId, harness, model, fundingId } = job;
    const worker = new PracticeWorker({ hostId, harness, model, fundingId }, options.execution(launch), {
      maxResultLength: MAX_ENGINE_RESULT_LENGTH, maxLaunchMs: ENGINE_TURN_MAX_MS,
    });
    session = { job, worker };
    return ok(await receive(session, request));
  }

  async function command(holdMs: number, request: LinkRequest): Promise<DaemonOutput> {
    const current = session;
    if (!current || current.job.submissionId !== request.job.submissionId) return refuse('foreign');
    let reply = await receive(current, request);
    if (request.command.kind === 'poll' && holdMs > 0) {
      const deadline = Date.now() + holdMs;
      while (JSON.stringify(reply.progress) === current.last && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, HOLD_INTERVAL_MS));
        reply = await receive(current, request);
      }
    }
    current.last = JSON.stringify(reply.progress);
    return ok(reply);
  }

  async function link(body: string): Promise<DaemonOutput> {
    let message: DaemonRequest;
    try {
      message = v.parse(daemonRequest, JSON.parse(body));
    } catch {
      return refuse('invalid');
    }
    if (message.kind === 'command') return command(message.holdMs, message.request).catch(() => refuse('invalid'));
    const previous = starting;
    const turn = Promise.withResolvers<void>();
    starting = turn.promise;
    await previous;
    try {
      return await start(message.launch, message.request);
    } catch {
      return refuse('internal');
    } finally {
      turn.resolve();
    }
  }

  return async ({ method, path, key: presented, body }) => {
    if (method === 'GET' && path === '/health') {
      return { status: 200, body: { ok: true, boot, protocol: ENGINE_DAEMON_PROTOCOL } };
    }
    if (path !== '/link') return { status: 404 };
    if (method !== 'POST') return { status: 405 };
    if (presented === undefined || !timingSafeEqual(digest(presented), key)) return { status: 401 };
    return link(body);
  };
}

async function readBody(req: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function serveEngineDaemon(handle: (input: DaemonInput) => Promise<DaemonOutput>, port = ENGINE_DAEMON_PORT) {
  return createServer((req, res) => {
    void (async () => {
      const body = await readBody(req);
      if (body === undefined) return res.writeHead(413).end();
      const header = req.headers[ENGINE_KEY_HEADER];
      const { status, body: reply } = await handle({
        method: req.method ?? '', path: req.url ?? '', key: typeof header === 'string' ? header : undefined, body,
      });
      if (reply === undefined) return res.writeHead(status).end();
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  }).listen({ port, host: '::', ipv6Only: false });
}

/**
 * Where each launch gets its home. A fixed path, not the process's TMPDIR,
 * so it is never under /workspace, which the Sandbox object checkpoints.
 */
export const ENGINE_HOMES_DIR = '/tmp/chickpea-engine';

/**
 * The daemon's launches: each in a new home under `homes`. A home holds a
 * turn's prompt, so whatever an earlier boot or launch left there is removed
 * when the daemon starts and before every launch. A launch is created only
 * once the session before it is erased, so no CLI still runs in one.
 */
export function claudeCodeLaunches(
  homes: string,
  options: Omit<ClaudeCodeLaunch, 'home' | keyof EngineLaunch>,
): (launch: EngineLaunch) => WorkerExecution {
  const clear = () => {
    rmSync(homes, { recursive: true, force: true });
    // The CLI's user passes through to its own home and lists nothing.
    mkdirSync(homes, { recursive: true, mode: 0o711 });
  };
  clear();
  return (launch) => {
    clear();
    return claudeCodeExecution({ ...options, ...launch, home: join(homes, randomUUID()) });
  };
}

/**
 * An uncaught error's message can quote a request or a tool result, so the
 * process ends without printing it. Node raises an unhandled rejection as an
 * uncaught exception too.
 */
export function endQuietlyOnFatalError(target: Pick<NodeJS.Process, 'on' | 'exit'> = process) {
  target.on('uncaughtException', () => target.exit(1));
}

export function sweepEngineUser(
  platform: NodeJS.Platform, daemonUid: number | undefined, uid: number, scan: () => string[] | undefined, signal: (pids: string[]) => void,
): boolean {
  if (platform !== 'linux') throw new Error('Engine cleanup requires Linux.');
  if (uid === 0) throw new Error('Cannot sweep a root engine.');
  if (uid === daemonUid) throw new Error('Cannot sweep the daemon user.');
  if (daemonUid !== 0) throw new Error('Engine cleanup requires a root daemon.');
  for (let attempt = 0; attempt < 10; attempt++) {
    const pids = scan();
    if (!pids) continue;
    if (!pids.length) return true;
    signal(pids);
  }
  return scan()?.length === 0;
}

/**
 * Whether a `/proc/<pid>/status` text is a process of `uid` that can still run. A zombie holds no memory and no
 * descriptor and takes no signal, and an init that never reaps would keep it for the container's life.
 */
export function runsAs(status: string, uid: number): boolean {
  const owner = /^Uid:\s+(\d+)/m.exec(status)?.[1];
  if (!owner) throw new Error('Missing process owner.');
  return Number(owner) === uid && !/^State:\s+Z\b/m.test(status);
}

function engineProcesses() {
  let incomplete = false;
  const pids = readdirSync('/proc').filter((pid) => {
    if (!/^[1-9]\d*$/.test(pid)) return false;
    try {
      return runsAs(readFileSync(`/proc/${pid}/status`, 'utf8'), ENGINE_UID);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== 'ENOENT' && code !== 'ESRCH') throw error;
      // A vanished parent may have forked after the directory listing.
      incomplete = true;
      return false;
    }
  });
  return incomplete ? undefined : pids;
}

async function main() {
  endQuietlyOnFatalError();
  const key = consumeKey(process.env);
  checkImage();
  const timing = new EngineTiming(true);
  const listening = timing.start('boot', 'listening', 0);
  await timing.measure('boot', 'ca_trust', trustContainerCA);
  serveEngineDaemon(engineDaemon({
    boot: randomUUID(), key, timing,
    execution: claudeCodeLaunches(ENGINE_HOMES_DIR, {
      timing, binary: CLAUDE_BINARY, uid: ENGINE_UID, gid: ENGINE_UID, caFile: CONTAINER_CA,
      sweep() {
        checkImage();
        return sweepEngineUser(process.platform, process.getuid?.(), ENGINE_UID, engineProcesses, (pids) => {
          // Signal as the engine user so even a reused pid cannot target a root process.
          const result = spawnSync(SETPRIV, cleanupArgs(pids), {
            env: {}, stdio: 'ignore', timeout: 250, killSignal: 'SIGKILL',
          });
          if (result.error) throw result.error;
        });
      },
    }),
  })).once('listening', () => listening());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
