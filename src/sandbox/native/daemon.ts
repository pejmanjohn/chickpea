import { spawnSync } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as v from 'valibot';

import { checkImage, cleanupArgs, consumeKey, CONTAINER_CA, ENGINE_UID, SETPRIV, trustContainerCA } from './engine-bootstrap.ts';
import type { PracticeJob } from '../../state/native-practice-port.ts';
import { decodeEngine, engineIds, engineSpec } from './engine-spec.ts';
import {
  bootPreparation, EXIT_TIMING_HEADER, MAX_PAGE_PDF_BYTES, pagePdf, REJECTED_TOOL_HEADER, PDF_PAGE_HEADER, THREAD_HISTORY_HEADER, CODEX_IMAGE_BYTES_HEADER, FOLLOW_UP_HEADER, daemonRequest, ENGINE_DAEMON_PORT, ENGINE_DAEMON_PROTOCOL, ENGINE_IMAGE_BYTES_HEADER, ENGINE_KEY_HEADER, ENGINE_TURN_MAX_MS,
  type DaemonError, type DaemonHealth, type DaemonReply, type DaemonRequest, type EngineLaunch,
} from './daemon-protocol.ts';
import { engineEntry, type EngineEntry } from './engine-registry.ts';
import type { DriverLaunch, EngineRun } from './engine-driver.ts';
import { renderPage } from './pdf-renderer.ts';
import { formatPageResult, pageJpeg, PAGE_RESULT_HEADER, type PageResult } from './pdf-page.ts';
import { EngineTiming, legacyTiming } from './engine-timing.ts';
import {
  MAX_ENGINE_IMAGE_BYTES, MAX_ENGINE_LINK_BYTES, MAX_ENGINE_MEDIA_LINK_BYTES, MAX_ENGINE_RESULT_LENGTH, PracticeWorker,
  type EngineLinkRequest, type WorkerExecution,
} from './practice-worker.ts';

const followUpHeader = engineIds.flatMap(id => {
  const order = engineSpec(id)?.followUpOrder;
  return order === undefined ? [] : [{ id, order }];
}).sort((a, b) => a.order - b.order).map(({ id }) => id).join(' ');

export interface DaemonOptions {
  boot: string;
  preparation?: string;
  render?(pdf: Uint8Array, page: number, pages: number, signal: AbortSignal, report: (result: PageResult) => void): Promise<Uint8Array | undefined>;
  key: string;
  timing?: EngineTiming;
  /** Resolves only after process proof for a fresh launch. Restore proves inside execute. */
  execution(launch: EngineLaunch, entry: EngineEntry): Promise<WorkerExecution>;
}

export interface DaemonInput {
  method: string;
  path: string;
  key: string | undefined;
  body: string;
  pdf?: Uint8Array | (() => Promise<Uint8Array | undefined>);
  signal?: AbortSignal;
}

export interface DaemonOutput {
  rejectedTool?: number;
  status: number;
  jpeg?: Uint8Array;
  /** formatPageResult output for the companion's log. */
  pageResult?: string;
  body?: DaemonHealth | DaemonReply;
}

type Session = { rendering?: Promise<unknown>; job: PracticeJob; worker: PracticeWorker; last?: string; latest?: symbol; wake?: () => void };
type Reply = Awaited<ReturnType<PracticeWorker['receive']>>;

const digest = (value: string) => createHash('sha256').update(value).digest();
const settled = (kind: string) => kind === 'answer' || kind === 'stopped' || kind === 'erased';

/** Request handler of the in-container engine daemon. One session at a time, keyed by the link submission id. */
export function engineDaemon(options: DaemonOptions): (input: DaemonInput) => Promise<DaemonOutput> {
  const { boot } = options;
  const key = digest(options.key);
  let session: Session | undefined;
  let starting = Promise.resolve();
  type Park = { nonce: string; engine: string } & (
    | { kind: 'fresh'; execution: WorkerExecution }
    | { kind: 'restore'; current: Session; release(): void }
  );
  let parked: Park | undefined;

  function ok(reply: Reply): DaemonOutput {
    const body = { v: ENGINE_DAEMON_PROTOCOL, boot, ok: true, reply } as const;
    if (options.timing && settled(reply.progress.kind)) {
      const timed = { ...body, timing: options.timing.snapshot() };
      // A near-limit answer must still fit the existing response budget.
      if (Buffer.byteLength(JSON.stringify(timed)) <= 512 * 1024) return { status: 200, body: timed };
    }
    const code = reply.progress.kind === 'read' ? session?.worker.rejectedTool : undefined;
    return { status: 200, body, ...(code !== undefined && { rejectedTool: code }) };
  }
  const refuse = (error: DaemonError): DaemonOutput => ({
    status: 200, body: { v: ENGINE_DAEMON_PROTOCOL, boot, ok: false, error,
      ...(options.timing?.hasDriverObservation ? { timing: options.timing.snapshot() } : {}) },
  });

  async function receive(current: Session, request: EngineLinkRequest): Promise<Reply> {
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

  // A fresh process was proved before claim. Acknowledge acceptance
  // immediately. The worker owns SDK initialization and exposes failure via poll.
  // A restore reaches this same callback after proof and waits for claim.
  async function begin(request: EngineLinkRequest, execution: WorkerExecution, restore: boolean) {
    const { job } = request;
    const { hostId, harness, model, fundingId } = job;
    const ready = Promise.withResolvers<boolean>();
    const gate = Promise.withResolvers<void>();
    const worker = new PracticeWorker({ hostId, harness, model, fundingId }, {
      ...execution,
      async stop() {
        const stopped = await execution.stop();
        await current.rendering;
        return stopped;
      },
      async execute(turn, permit) {
        const ended = () => { ready.resolve(false); gate.resolve(); };
        turn.signal.addEventListener('abort', ended, { once: true });
        const first = options.timing?.start('cli', 'first_answer_delta');
        try {
          return await execution.execute({
            ...turn,
            onAnswerDelta(delta) {
              if (delta) first?.();
              turn.onAnswerDelta?.(delta);
            },
          }, permit);
        }
        finally { turn.signal.removeEventListener('abort', ended); ended(); }
      },
    }, {
      media: true, maxResultLength: MAX_ENGINE_RESULT_LENGTH, maxLaunchMs: ENGINE_TURN_MAX_MS,
      changed() { current.wake?.(); },
      async firstPermit() {
        ready.resolve(true);
        if (restore) await gate.promise;
      },
    });
    const current: Session = { job, worker };
    const reply = await receive(current, request);
    if (reply.progress.kind !== 'running' || (restore && !await ready.promise)) throw new Error('Launch refused.');
    current.last = JSON.stringify(reply.progress);
    return { current, release: gate.resolve, reply };
  }

  async function prepare(message: Extract<DaemonRequest, { kind: 'prepare' | 'restore' }>): Promise<DaemonOutput> {
    const { engine, launch } = message;
    if (engine !== decodeEngine(initial)) return refuse('invalid');
    let entry: EngineEntry;
    try { entry = engineEntry(engine); } catch { return refuse('invalid'); }
    if (message.kind === 'restore' && (message.request.job.harness !== engine ||
      message.request.job.generation !== 1 || Date.now() >= message.request.job.expiresAt)) return refuse('invalid');
    if (parked?.kind === 'fresh' && parked.execution.disposed?.()) {
      await parked.execution.erase();
      parked = undefined;
    }
    if (parked || (session && !await release(session, message.kind === 'restore').catch(() => false))) return refuse('busy');
    session = undefined;
    const nonce = randomUUID();
    options.timing?.beginDriver();
    const execution = await options.execution(launch, entry);
    if (message.kind === 'prepare') {
      parked = { kind: 'fresh', engine, nonce, execution };
    } else {
      // The restore adapter requests its first permit after /proc proof and
      // before writing history or opening the SDK initialization gate.
      const { current, release } = await begin(message.request, execution, true);
      parked = { kind: 'restore', engine, nonce, current, release };
    }
    return { status: 200, body: { v: ENGINE_DAEMON_PROTOCOL, boot, ok: true, reply: { kind: 'verified', nonce } } };
  }

  // The nonce selects the original, unconsumed child. Recheck its executable
  // and privileges even after a successful probe. Never infer life from boot.
  async function probe(nonce: string): Promise<DaemonOutput> {
    if (parked?.kind !== 'fresh' || parked.nonce !== nonce) return refuse('foreign');
    try {
      const { execution } = parked;
      if (!execution.verifyParked || execution.disposed?.()) return refuse('gone');
      const ageMs = await execution.verifyParked();
      if (execution.disposed?.()) return refuse('gone');
      return { status: 200, body: { v: ENGINE_DAEMON_PROTOCOL, boot, ok: true, reply: { kind: 'alive', nonce, ageMs } } };
    } catch { return refuse('gone'); }
  }

  async function claim({ request, nonce }: Extract<DaemonRequest, { kind: 'claim' }>): Promise<DaemonOutput> {
    const spare = parked;
    if (!spare || spare.nonce !== nonce) return refuse('foreign');
    if (spare.kind === 'restore') {
      if (request || Date.now() >= spare.current.job.expiresAt) return refuse('invalid');
      parked = undefined;
      session = spare.current;
      spare.release();
      return ok({ job: session.job, progress: { kind: 'running' } });
    }
    if (!request || request.job.harness !== spare.engine || request.job.generation !== 1 ||
        Date.now() >= request.job.expiresAt) return refuse('invalid');
    // Only a definite refusal before begin permits a cold replacement.
    if (!(await probe(nonce)).body?.ok) return refuse('gone');
    parked = undefined;
    const { current, reply } = await begin(request, spare.execution, false);
    session = current;
    return ok(reply);
  }

  async function command(holdMs: number, request: EngineLinkRequest): Promise<DaemonOutput> {
    const current = session;
    if (!current || current.job.submissionId !== request.job.submissionId) return refuse('foreign');
    const ticket = current.latest = Symbol();
    current.wake?.();
    const deadline = Date.now() + holdMs;
    for (;;) {
      // Subscribe before reading. A read, prefix or exit in the same
      // microtask turn must not be lost between receive and the wait.
      const changed = Promise.withResolvers<void>();
      current.wake = changed.resolve;
      try {
        const reply = await receive(current, request);
        const snapshot = JSON.stringify(reply.progress);
        const remaining = deadline - Date.now();
        if (current.latest !== ticket) return ok(reply);
        if (request.command.kind !== 'poll' || remaining <= 0 || snapshot !== current.last ||
            (reply.progress.kind !== 'running' && reply.progress.kind !== 'stopping')) {
          current.last = snapshot;
          return ok(reply);
        }
        const timer = setTimeout(changed.resolve, remaining);
        try { await changed.promise; }
        finally { clearTimeout(timer); }
        if (current.latest !== ticket) return ok(reply);
      } finally {
        if (current.latest === ticket) delete current.wake;
      }
    }
  }

  // At most one lifecycle operation is outstanding. A slow proof or
  // teardown returns a receipt. Observation never re-executes the command.
  let pending: { nonce: string; work: Promise<DaemonOutput> } | undefined;
  async function observe(operation: NonNullable<typeof pending>): Promise<DaemonOutput> {
    const tick = Promise.withResolvers<undefined>();
    const timer = setTimeout(tick.resolve, 100);
    try {
      const result = await Promise.race([operation.work, tick.promise]);
      if (!result) return { status: 200, body: { v: ENGINE_DAEMON_PROTOCOL, boot, ok: true,
        reply: { kind: 'pending', nonce: operation.nonce } } };
      if (pending === operation) pending = undefined;
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  // Boot consumes one empty launch. Only the exact keyed prepare can
  // collect its proof, including a failure. Never retry an ambiguous spawn.
  const initial = options.preparation === undefined ? undefined :
    v.parse(bootPreparation, JSON.parse(options.preparation));
  let preparing = initial && (options.timing
    ? options.timing.measure('cli', 'boot_prepare', () => dispatch(initial), result => !result.body?.ok)
    : dispatch(initial));

  async function link(body: string): Promise<DaemonOutput> {
    const large = Buffer.byteLength(body) > MAX_ENGINE_LINK_BYTES;
    let message: DaemonRequest;
    try {
      message = v.parse(daemonRequest, JSON.parse(body));
    } catch {
      return large ? { status: 413 } : refuse('invalid');
    }
    if (large && !(message.kind === 'command' && message.request.command.kind === 'result' && message.request.command.images)) {
      return { status: 413 };
    }
    if (message.kind === 'observe') return pending?.nonce === message.nonce ? observe(pending) : refuse('foreign');
    if (message.kind === 'prepare' || message.kind === 'restore' || (message.kind === 'command' &&
        (message.request.command.kind === 'stop' || message.request.command.kind === 'erase'))) {
      if (pending) return refuse('busy');
      if (initial && preparing) {
        if (message.kind !== 'prepare' || initial.engine !== message.engine ||
            initial.launch.blank !== message.launch.blank ||
            initial.launch.placeholder !== message.launch.placeholder ||
            initial.launch.maxModelRequests !== message.launch.maxModelRequests) return refuse('foreign');
        pending = { nonce: randomUUID(), work: preparing };
        preparing = undefined;
      } else {
        if (message.kind === 'prepare' && (message.launch.blank || message.launch.placeholder === initial?.launch.placeholder)) return refuse('foreign');
        pending = { nonce: randomUUID(), work: dispatch(message) };
      }
      return observe(pending);
    }
    return dispatch(message);
  }

  async function dispatch(message: Exclude<DaemonRequest, { kind: 'observe' }>): Promise<DaemonOutput> {
    if (message.kind === 'command') return command(message.holdMs, message.request).catch(() => refuse('invalid'));
    const previous = starting;
    const turn = Promise.withResolvers<void>();
    starting = turn.promise;
    await previous;
    try {
      if (message.kind === 'probe') return await probe(message.nonce);
      return await (message.kind === 'claim' ? claim(message) : prepare(message));
    } catch {
      return refuse('internal');
    } finally {
      turn.resolve();
    }
  }

  async function pageRequest(binding: string, input: DaemonInput['pdf'], interrupted?: AbortSignal): Promise<DaemonOutput> {
    const current = session;
    const [epoch, id, generation, seq, page, pages, ...extra] = binding.split('/');
    const count = Number(pages), number = Number(page);
    if (!current || current.rendering || !input || epoch !== boot || id !== current.job.submissionId ||
        generation !== String(current.job.generation) || extra.length ||
        ![seq, page, pages].every(n => n && /^[1-9]\d*$/.test(n) && Number.isSafeInteger(Number(n))) ||
        number > count || count > 100) return { status: 409 };
    const active = current.worker.claimPage(id, Number(generation), Number(seq), number);
    if (!active) return { status: 409 };
    const signal = interrupted ? AbortSignal.any([active, interrupted]) : active;
    const pdf = typeof input === 'function' ? await input() : input;
    if (!pdf) return { status: 413 };
    try {
      if (pdf.length > MAX_PAGE_PDF_BYTES) return { status: 413 };
      if (!pagePdf(pdf) || current !== session || signal.aborted) return { status: 400 };
      let reported: string | undefined;
      const report = (result: PageResult) => { reported = formatPageResult(result); };
      const running = options.render ? options.render(pdf, number, count, signal, report)
        : renderPage(pdf, number, count, signal, undefined, undefined, undefined, report);
      current.rendering = running;
      try {
        const jpeg = await running;
        const pageResult = reported ? { pageResult: reported } : {};
        if (signal.aborted || current !== session || !pageJpeg(jpeg)) {
          jpeg?.fill(0);
          return { status: 422, ...pageResult };
        }
        return { status: 200, jpeg, ...pageResult };
      } finally { delete current.rendering; }
    } finally { pdf.fill(0); }
  }

  return async ({ method, path, key: presented, body, pdf, signal }) => {
    if (method === 'GET' && path === '/health') {
      return { status: 200, body: { ok: true, boot, protocol: ENGINE_DAEMON_PROTOCOL } };
    }
    if (path !== '/link' && path !== '/page') return { status: 404 };
    if (method !== 'POST') return { status: 405 };
    if (presented === undefined || !timingSafeEqual(digest(presented), key)) return { status: 401 };
    if (path === '/page') return pageRequest(body, pdf, signal).catch(() => ({ status: 422 }));
    return link(body);
  };
}

async function readBody(req: IncomingMessage, limit: number) {
  let size = 0;
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > limit) return undefined;
    }
    return Buffer.concat(chunks, size);
  } finally {
    if (limit === MAX_PAGE_PDF_BYTES) for (const chunk of chunks) chunk.fill(0);
  }
}

export function serveEngineDaemon(handle: (input: DaemonInput) => Promise<DaemonOutput>, port = ENGINE_DAEMON_PORT) {
  return createServer((req, res) => {
    void (async () => {
      const header = req.headers[ENGINE_KEY_HEADER];
      if (req.url === '/page') {
        const binding = req.headers[PDF_PAGE_HEADER];
        if (typeof binding !== 'string' || req.headers['content-type'] !== 'application/pdf') return res.writeHead(400).end();
        if (Number(req.headers['content-length']) > MAX_PAGE_PDF_BYTES) return res.writeHead(413).end();
        const ended = new AbortController();
        res.once('close', () => ended.abort());
        const { status, jpeg, pageResult } = await handle({
          method: req.method ?? '', path: req.url, key: typeof header === 'string' ? header : undefined,
          body: binding, pdf: () => readBody(req, MAX_PAGE_PDF_BYTES), signal: ended.signal,
        });
        const result = pageResult ? { [PAGE_RESULT_HEADER]: pageResult } : {};
        if (!jpeg) return res.writeHead(status, result).end();
        return res.writeHead(status, { [PDF_PAGE_HEADER]: binding, 'content-type': 'image/jpeg', ...result }).end(jpeg, () => jpeg.fill(0));
      }
      const body = (await readBody(req, MAX_ENGINE_MEDIA_LINK_BYTES))?.toString('utf8');
      if (body === undefined) return res.writeHead(413).end();
      const { status, body: reply, rejectedTool } = await handle({
        method: req.method ?? '', path: req.url ?? '', key: typeof header === 'string' ? header : undefined, body,
      });
      if (reply === undefined) return res.writeHead(status).end();
      // A v6 reader drops an entire snapshot on an unknown tag. Preserve
      // its original spans and failure codes during a rolling update.
      const payload = 'timing' in reply && reply.timing && req.headers[EXIT_TIMING_HEADER] !== '1'
        ? { ...reply, timing: legacyTiming(reply.timing) } : reply;
      // Old companions validate the JSON envelope strictly and ignore HTTP headers.
      res.writeHead(status, {
        ...(rejectedTool !== undefined && { [REJECTED_TOOL_HEADER]: rejectedTool }),
        'content-type': 'application/json', [ENGINE_IMAGE_BYTES_HEADER]: MAX_ENGINE_IMAGE_BYTES,
        [CODEX_IMAGE_BYTES_HEADER]: MAX_ENGINE_IMAGE_BYTES, [FOLLOW_UP_HEADER]: followUpHeader,
        [THREAD_HISTORY_HEADER]: '1', [PDF_PAGE_HEADER]: '1',
      }).end(JSON.stringify(payload));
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
export function engineLaunches(
  homes: string,
  options: Omit<DriverLaunch, 'home' | 'binary' | keyof EngineLaunch> & { binary?: string },
): DaemonOptions['execution'] {
  const clear = () => {
    rmSync(homes, { recursive: true, force: true });
    // The CLI's user passes through to its own home and lists nothing.
    mkdirSync(homes, { recursive: true, mode: 0o711 });
  };
  clear();
  return (launch, entry) => {
    clear();
    return prepareExecution({ binary: entry.binary, ...options, ...launch, home: join(homes, randomUUID()) }, entry);
  };
}

export async function prepareExecution(launch: DriverLaunch & EngineLaunch, entry: EngineEntry): Promise<WorkerExecution> {
  if (launch.restore?.length && entry.driver.coldRestore) return entry.driver.coldRestore(launch);
  const { restore, fileCheck, ...processOnly } = launch;
  const prepared = await entry.driver.prepare(processOnly);
  if (prepared.state !== 'parked') throw new Error('Lost prepared process.');
  let run: EngineRun | undefined;
  return {
    verifyParked: () => prepared.verifyParked(),
    disposed: () => prepared.state === 'disposed',
    execute(turn, requestPermit) {
      const input = { ...turn, requestPermit, ...(restore ? { restore } : {}), ...(fileCheck ? { fileCheck } : {}) };
      run = prepared.claim(input);
      return run.result;
    },
    async stop() {
      if (run) return run.stop();
      await prepared.dispose();
      return true;
    },
    async erase() { await (run ? run.erase() : prepared.dispose()); },
    retool(reads) {
      if (!run) throw new Error('No claimed process.');
      run.retool(reads);
    },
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
  const preparation = process.env.CHICKPEA_ENGINE_PREPARE;
  delete process.env.CHICKPEA_ENGINE_PREPARE;
  if (!preparation) throw new Error('Missing engine preparation.');
  checkImage();
  const timing = new EngineTiming(true);
  const listening = timing.start('boot', 'listening', 0);
  await timing.measure('boot', 'ca_trust', trustContainerCA);
  serveEngineDaemon(engineDaemon({
    boot: randomUUID(), key, timing, preparation,
    execution: engineLaunches(ENGINE_HOMES_DIR, {
      timing, uid: ENGINE_UID, gid: ENGINE_UID, caFile: CONTAINER_CA,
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
