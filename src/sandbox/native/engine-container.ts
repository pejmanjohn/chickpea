import type { ExitCause } from '../../observability/engine-exit.ts';
import { REJECTED_TOOL } from '../../agents/rejected-tool.ts';
import { isBlankReply } from './engine-ending.ts';
import { linkStage, linkSubmission } from './engine-link-log.ts';
import { envelopeDigest } from './engine-source-contract.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Fetcher } from '@cloudflare/workers-types';
import * as v from 'valibot';
import { opaqueTurnRef } from '../../observability/runtime-latency.ts';
import { submissionFields, engineLog } from '../../observability/engine-log.ts';
import { engineTimingOrigin } from './engine-clock.ts';
import { containerRef, EngineTiming, emitDriverFailure, emitProcessExit, emitDaemonTiming, type TimingRefs } from './engine-timing.ts';
import { readBoundedBytes, readBoundedText } from '../../http/bounded-body.ts';
import { constantTimeTextEqual } from '../../security/constant-time.ts';
import { EXIT_TIMING_HEADER, REJECTED_TOOL_HEADER, PDF_PAGE_HEADER, THREAD_HISTORY_HEADER, CODEX_IMAGE_BYTES_HEADER, FOLLOW_UP_HEADER, daemonReply, parkedProof, pendingOperation, verifiedProcess, ENGINE_DAEMON_PORT, ENGINE_DAEMON_PROTOCOL, ENGINE_IMAGE_BYTES_HEADER, ENGINE_KEY_HEADER, ENGINE_TURN_MAX_MS, type DaemonRequest } from './daemon-protocol.ts';
import {
  engineEgressCall, engineLinkCall, type EngineEgressCall, type EngineEgressResult, type EngineLinkCall,
  type EngineJob, type EngineLinkRefusal, type EngineLinkResult, type EngineTurnRef, type Live, type OwnerRpc, type Slot,
  type Claim, type Prepare, type Spare, type EngineGrant, MAX_TURN_MODEL_REQUESTS,
} from './engine-contract.ts';
import { telemetry, type Telemetry } from './engine-telemetry.ts';
import { decodeEngine, engineSpec, specs, validPlaceholder } from './engine-spec.ts';
import type { EngineId } from './engine-driver.ts';
import type { PageResult } from './pdf-page.ts';
import { placeholder, authorizeEgress, matchesSource, refreshSource, hasModelPermit, ENGINE_GRANT_MAX_MS, launchGrant, matchesRoute, same, prepareMessage } from './engine-grant.ts';
import { type engineInstance, engineOwnerId, engineSandboxId, isOccurrenceRef } from './engine-config.ts';
import { deadline, EngineStore } from './engine-store.ts';
import { MAX_ENGINE_ANSWER_LENGTH, MAX_ENGINE_IMAGE_BYTES, MAX_ENGINE_LINK_BYTES, MAX_ENGINE_MEDIA_LINK_BYTES, readProgress } from './practice-worker.ts';

function stopGrant(grant: EngineGrant) {
  // A consumer attached while open already met the bound. A fast result
  // stopping before attach keeps its deadline even if a reader arrives.
  if (grant.consumer) delete grant.attachBy;
  delete grant.source;
  grant.session = 'stopping';
  if (grant.catalog && grant.report?.state === 'started') grant.report.state = 'unknown';
}

function foreignDeployment(slot: Slot, deploymentId?: string) {
  const stored = 'grant' in slot ? slot.grant.deploymentId : 'erased' in slot ? slot.erased?.deploymentId : undefined;
  return deploymentId && stored && stored !== deploymentId;
}

function pendingUsage(grant: EngineGrant) {
  return grant.spentSeq && (!grant.report || grant.report.state === 'started');
}

export interface EngineContainer {
  readonly running: boolean;
  readonly images: Readonly<Record<string, string>>;
  start(options: { image: string; instance: ReturnType<typeof engineInstance>; enableInternet: false;
    env: { CHICKPEA_ENGINE_KEY: string; CHICKPEA_ENGINE_PREPARE: string }; labels: { epoch: string } }): void;
  monitor?(): Promise<void>;
  inspect(): Promise<{ image: string; labels: Record<string, string> } | null>;
  interceptAllOutboundHttp(handler: Fetcher): Promise<void>;
  interceptOutboundHttps(host: '*', handler: Fetcher): Promise<void>;
  getTcpPort(port: 4319): { fetch(request: Request): Promise<Response> };
  setInactivityTimeout(ms: number): Promise<void>;
  destroy(): Promise<void>;
}

export interface EngineDeps {
  instance?: ReturnType<typeof engineInstance>;
  owner(id: string): OwnerRpc;
  cap(): number;
  spareAddress?(): string | undefined;
  fullSeat?(epoch: string): boolean;
  container: EngineContainer;
  store: EngineStore;
  containerId?: string;
  outbound(engine: EngineId): Fetcher;
  allowed(turn: EngineTurnRef): boolean;
  until: number;
  now(): number;
  wait(ms: number): Promise<void>;
  defer?(task: () => Promise<void>): void;
}

const eraseDigest = (call: EngineLinkCall) => createHash('sha256').update(JSON.stringify(call)).digest('hex');

type Release = Extract<EngineLinkCall, { op: 'release' }>;
function cleanupRoute(turn: EngineTurnRef, first: EngineGrant['first'], installationId?: string) {
  if (!('ownerMembershipId' in turn)) return matchesRoute(turn, first, installationId);
  return first.fundingId === turn.ownerMembershipId &&
    matchesRoute(turn, { ...first, fundingId: specs[decodeEngine(turn)].provider }, installationId);
}

// Reconstructed Stop knows the exact first job, even after a disconnect.
// Compare any supplied generation and installation, never infer a spend source.
function cleanupTurn(grant: EngineGrant, turn: EngineTurnRef) {
  return grant.version === 1 ? same(grant.turn, {
    installation: grant.turn.installation!, connection: grant.turn.connection!, ...turn,
  }) && !('ownerMembershipId' in turn) : same(grant.turn, turn);
}

function ownsGrant({ turn, first, opened }: Omit<Release, 'op'>, grant: EngineGrant) {
  return cleanupRoute(turn, first, grant.installationId) && opened[0] === first.submissionId && cleanupTurn(grant, turn) &&
    same(grant.first, first) && opened.includes(grant.job.submissionId);
}

function cleanupDigest({ job, consumer }: Pick<EngineGrant, 'job' | 'consumer'>) {
  return createHash('sha256').update(JSON.stringify([job, consumer])).digest('hex');
}

function observerDigest(turn: EngineTurnRef, first: EngineGrant['first'], last: string | undefined, consumer?: string) {
  // A reconstructed occurrence Stop knows the winning first job even after replacement.
  const job = isOccurrenceRef(turn.turnJobId) ? first.submissionId : last;
  const identity = turn.installation ? [turn.turnJobId, turn.instanceId, turn.flueSubmissionId,
    turn.agentId, turn.installation, turn.connection, decodeEngine(turn), turn.apiModel] : turn;
  return createHash('sha256').update(JSON.stringify([identity, first, job, consumer])).digest('hex');
}

function observations({ report, listRejected }: Pick<EngineGrant, 'report' | 'listRejected'>) {
  return { ...(report ? { report } : {}), ...(listRejected ? { listRenewal: listRejected } : {}) };
}

function observed(grant: EngineGrant) {
  const { spent, report, listRejected, turn, first, job, consumer } = grant;
  const scope = grant.version === 1 ? { deploymentId: turn.installation!, connection: turn.connection! } : {};
  return report || listRejected ? { spent, ...scope, ...(report && { report }), ...(listRejected && { listRejected }),
    observer: observerDigest(turn, first, job.submissionId, consumer) } : { spent, ...scope };
}

type Render = Extract<EngineLinkCall, { op: 'render' }>;
type Command = Exclude<EngineLinkCall, Release | Prepare | Render>;
// Check both before waiting (destruction can be slow) and inside the
// command queue (another erase may have committed while we waited).
function eraseReceipt(slot: Slot, call: Command): EngineLinkResult | undefined {
  if (call.op !== 'exchange') return;
  const { job, command } = call.request;
  if (command.kind !== 'stop' && command.kind !== 'erase') return;
  if (slot.phase === 'active' && !call.release && same(slot.grant.job, job) && (!slot.grant.consumer || slot.grant.consumer === call.consumer) &&
      (slot.grant.session === 'erased' || command.kind === 'stop' && slot.grant.stopped)) {
    const { spent } = slot.grant;
    return { ok: true, spent, ...observations(slot.grant),
      reply: { job, progress: { kind: command.kind === 'stop' ? 'stopped' : 'erased' } } };
  }
  if ((slot.phase !== 'closing' && slot.phase !== 'retired') || !slot.erased) return;
  if (!matchesCleanup(slot.erased, slot.spent, call)) return;
  const { spent } = slot.erased;
  return { ok: true, released: true, spent, ...observations(slot.erased),
    reply: { job, progress: { kind: command.kind === 'stop' ? 'stopped' : 'erased' } } };
}

type Cleanup = Extract<Command, { op: 'exchange' }>;
function matchesCleanup(proof: NonNullable<Extract<Slot, { phase: 'closing' }>['erased']>, spent: number | undefined, call: Cleanup) {
  // No reader won the attach race if the receipt has an orphan count.
  const reader = spent === undefined && call.consumer ? { consumer: call.consumer } : {};
  return call.release ? proof.digest === eraseDigest(call) : proof.cleanup === cleanupDigest({ job: call.request.job, ...reader });
}

const refuse = (reason: EngineLinkRefusal): EngineLinkResult => ({ ok: false, reason });
const deny = { allow: false } as const;
const live = (slot: Slot): slot is Live => 'key' in slot;
const POLL_HOLD_MS = 2_000;
// Leave room for destruction and a receipt read inside the caller's six seconds.
const DAEMON_CLEANUP_MS = 2_500;
const RETRY_MS = 5_000;
// Twelve retry intervals after spend authority ends. An abandoned owner
// claim and a retired turn both have a bounded storage lifetime.
const MARGIN_MS = 12 * RETRY_MS;
const BOOT_MS = 25_000;
const PROOF_MS = 20_000;

// A cold job gets its deadline only on demand. Until then the deployment
// cutoff is the last instant at which a new claim can arrive.
function collectionTime(deps: EngineDeps, fence: 'unlaunched' | 'cold' | { expiresAt: number; prior?: number }) {
  switch (fence) {
    case 'unlaunched': return Math.min(deps.until, deps.now() + 15_000);
    case 'cold': return deps.until;
    default: return Math.max(fence.prior ?? 0, fence.expiresAt + MARGIN_MS);
  }
}

export interface BlankBoot {
  phase: 'blank';
  signal?: AbortSignal;
  engine: EngineId;
  epoch: string;
  key: string;
  image: string;
  placeholder: string;
  readyBy: number;
}

type Delivery = { kind: 'claim'; body: string };

export async function within<T>(work: Promise<T>, ms: number) {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error('Engine operation timed out.')), Math.max(0, ms));
  try { return await Promise.race([work, timeout.promise]); }
  finally { clearTimeout(timer); }
}

// Join even the failing path before releasing the serialized lifecycle
// queue. A late platform mutation must not run against the next instance.
async function together<A, B>(first: Promise<A>, second: Promise<B>): Promise<[A, B]> {
  const [a, b] = await Promise.allSettled([first, second]);
  if (a.status === 'rejected') throw a.reason;
  if (b.status === 'rejected') throw b.reason;
  return [a.value, b.value];
}

class CompanionTiming extends EngineTiming {
  refs: TimingRefs;
  private readonly occurrence: boolean;
  private daemon?: number[];
  private reported = false;
  failure: ExitCause | undefined;
  started = false;
  firstRequest?: ReturnType<EngineTiming['start']>;

  received(id: string, at: number, launch = id) {
    if (!this.occurrence) this.refs.launchRef = launch;
    this.first = id;
    const start = Math.max(0, this.now() - (Date.now() - at));
    this.start('link', 'claim_received', start)('ok', undefined, start);
    this.firstRequest = this.start('provider', 'claim_to_first_request', start);
  }

  constructor(turn: Pick<EngineTurnRef, 'turnJobId'> & { flueSubmissionId?: string }, public first: string, origin?: ReturnType<typeof engineTimingOrigin>) {
    super(origin);
    // The first job of an occurrence is durable Stop state. Keep it out of traces.
    this.occurrence = isOccurrenceRef(turn.turnJobId);
    this.refs = { ...submissionFields(turn.flueSubmissionId), turnRef: opaqueTurnRef(turn.turnJobId)!, launchRef: this.occurrence ? randomUUID() : first };
  }

  launch(job: EngineJob, containerId?: string) {
    const hook = telemetry(job.harness);
    if (!hook) return;
    const id = job.submissionId;
    // A check spanning a replacement must not inherit the next launch's refs.
    this.refs = { ...this.refs, launchRef: this.occurrence ? randomUUID() : id };
    this.reported = false;
    this.failure = undefined;
    if (containerId) {
      try { hook.launch(this.refs, containerRef(containerId)); }
      catch { /* Timing never gates a turn. */ }
    }
  }

  observeDaemon(data: number[], hook: Telemetry | undefined) {
    emitProcessExit(this.refs, data, this.daemon);
    const failure = hook && emitDriverFailure(this.refs, data, this.daemon, hook);
    if (failure) {
      this.failure = failure;
      // Destruction may be deferred past eviction or retried by an alarm.
      emitDaemonTiming(this.refs, data);
      this.reported = true;
    }
    this.daemon = data;
  }

  unavailable(engine: string) {
    const hook = telemetry(engine);
    if (!hook || this.reported) return;
    this.reported = true;
    try {
      hook.unavailable(this.refs);
    } catch { /* Timing never gates a turn. */ }
  }

  end() {
    if (this.daemon && !this.reported) emitDaemonTiming(this.refs, this.daemon);
    delete this.daemon;
    this.flush('companion', this.refs);
  }
}

/** An older daemon sends nothing. A reply outside the fixed names and ranges logs only 'unreadable'. */
function helperFields(helper: PageResult | 'unreadable' | undefined) {
  if (helper === undefined) return {};
  if (helper === 'unreadable') return { helperOutcome: 'unreadable' };
  return { helperOutcome: helper.outcome, helperMs: helper.ms, helperBytes: helper.bytes,
    ...(helper.code === undefined ? {} : { helperCode: helper.code }), ...(helper.nr === undefined ? {} : { helperNr: helper.nr }),
    ...(helper.proof === undefined ? {} : { helperProof: helper.proof }) };
}

/** A render the companion refused before EngineState.render. Main's own lines do not reach a lane's tail. */
export function pageRefused(reason: 'invalid' | 'recover' | 'route' | 'relay') {
  engineLog('info', { ...linkSubmission(), event: 'chickpea.native_engine.page_render', process: 'companion', outcome: 'refused', reason });
}

/** What a file read asked for, as one fixed word. Never a value, a file or a page number. */
export function readRequest(args: Record<string, unknown>) {
  if (typeof args.page !== 'number') return args.page === undefined ? 'other' : 'page_invalid';
  return args.offset !== undefined ? 'page_with_offset' : args.view === true ? 'page_with_view' : 'page';
}

/** One line per file read the engine asked for, so a lane can tell a page that was never requested from one main refused. */
function pageAsked(request: ReturnType<typeof readRequest>, refs?: TimingRefs) {
  engineLog('info', { ...linkSubmission(refs), event: 'chickpea.native_engine.page_read', process: 'companion', request });
}

/** A claim that reached main without the page capability: never offered, as opposed to refused. */
export function pageWithheld(reason: 'daemon' | 'codex_images' | 'relay', refs?: TimingRefs) {
  engineLog('info', { ...linkSubmission(refs), event: 'chickpea.native_engine.page_offer', process: 'companion', outcome: 'withheld', reason });
}

export class EngineState {
  // Only this isolate can finish an in-flight preparation. A surviving
  // active session must authenticate again after eviction.
  // Process-local like the blank proof. A new boot must advertise for itself.
  private pageBoot: string | undefined;
  private pageRead: { epoch: string; seq: number; page: number; submissionId: string } | undefined;
  private readSeen: string | undefined;
  private historyBoot: string | undefined;
  private instance: { epoch: string; timing: CompanionTiming; maxImageBytes?: number; extendedImages?: boolean; followUp?: string } | undefined;
  private joined?: { epoch: string; boot: string; nonce: string };
  private pending?: { epoch: string; boot: string; message: Delivery; prediction?: Claim };
  private poll?: AbortController;
  private usageReady?: () => void;
  private continuation?: {
    spent: number; spentSeq: number; seq?: number; held?: boolean;
    permit: PromiseWithResolvers<boolean>;
  };
  private demands = new Set<EngineTurnRef>();
  private tail = Promise.resolve();
  private verified: string | undefined;
  private activating: string | undefined;

  constructor(private readonly deps: EngineDeps) {}

  private serial<T>(run: () => Promise<T>) {
    const result = this.tail.then(run);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  private valid(slot: Live) {
    const { now, until, allowed } = this.deps;
    if ('grant' in slot && slot.grant.version !== 1 || now() >= Math.min(until, deadline(slot))) return false;
    if ('turn' in slot) return allowed(slot.turn);
    return allowed(slot.grant.turn) && matchesRoute(slot.grant.turn, slot.grant.job, this.deps.store.installationId);
  }

  private async current(epoch: string) {
    const slot = await this.deps.store.read();
    if (!live(slot) || slot.epoch !== epoch || !this.valid(slot)) throw new Error('Reservation ended.');
    return slot;
  }

  /** A rebuilt object has lost the readiness proof, the daemon's page capability and the pending read. */
  private async recoverPage(call: Render) {
    const slot = await this.deps.store.read();
    // A consumed read leaves the proof and capability in place, so a replay never reaches the daemon here.
    if (foreignDeployment(slot, call.deploymentId) || slot.phase !== 'active' || !same(call.job, slot.grant.job) || (this.verified === slot.epoch && this.pageBoot)) return;
    // Ask the daemon again, as the relay does before redelivering a result. render() still checks the whole binding.
    await this.link({ op: 'exchange', ...(call.deploymentId ? { deploymentId: call.deploymentId } : {}), ...(call.installationId ? { installationId: call.installationId } : {}), ...(call.consumer ? { consumer: call.consumer } : {}),
      request: { job: call.job, command: { kind: 'poll' } } });
  }

  private async render(call: Render): Promise<EngineLinkResult> {
    const start = Date.now();
    let reason: 'state' | 'read' | 'daemon' | 'output' | undefined = 'state';
    let status: number | undefined;
    let bytes = 0;
    let helper: PageResult | 'unreadable' | undefined;
    try {
      const result = await this.renderBound(call, (next, code) => { reason = next; status = code; }, size => { bytes = size; },
        parsed => { helper = parsed; });
      if (result.ok) reason = undefined;
      return result;
    } finally {
      engineLog('info', { ...linkSubmission(this.timingRefs), event: 'chickpea.native_engine.page_render', process: 'companion', outcome: reason ? 'refused' : 'ok',
        ...(reason ? { reason } : {}), ...(status ? { status } : {}), ms: Date.now() - start, bytes, ...helperFields(helper) });
    }
  }

  private async renderBound(call: Render, failed: (reason: 'state' | 'read' | 'daemon' | 'output', status?: number) => void,
    received: (bytes: number) => void, helper: (result: PageResult | 'unreadable' | undefined) => void): Promise<EngineLinkResult> {
    const { store, container, now, until } = this.deps;
    const { job, boot, seq, page, pages, pdf } = call;
    const ready = (slot: Slot) => !foreignDeployment(slot, call.deploymentId) && slot.phase === 'active' && this.verified === slot.epoch &&
      this.pageBoot === boot && slot.boot === boot && container.running && this.valid(slot) &&
      same(job, slot.grant.job) && slot.grant.session === 'open' && !slot.grant.cancelAt &&
      !slot.grant.report?.refusal && !slot.grant.listRejected && (!slot.grant.attachBy || slot.grant.consumer) &&
      call.consumer === slot.grant.consumer && !isOccurrenceRef(slot.grant.turn.turnJobId);
    const slot = await store.read();
    if (slot.phase !== 'active' || !ready(slot)) return refuse('no_grant');
    failed('read');
    if (this.pageRead?.epoch !== slot.epoch || this.pageRead.submissionId !== job.submissionId ||
        this.pageRead.seq !== seq || this.pageRead.page !== page) return refuse('no_grant');
    this.pageRead = undefined;
    failed('daemon');
    const binding = [boot, job.submissionId, job.generation, seq, page, pages].join('/');
    const abort = this.poll = new AbortController();
    try {
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(Math.min(8000, until - now(), deadline(slot) - now()))]);
      const response = await container.getTcpPort(ENGINE_DAEMON_PORT).fetch(new Request('http://engine-daemon/page', {
        method: 'POST', signal, body: pdf as Uint8Array<ArrayBuffer>,
        headers: { 'content-type': 'application/pdf', [ENGINE_KEY_HEADER]: slot.key, [PDF_PAGE_HEADER]: binding },
      }));
      const { pageJpeg, PAGE_RESULT_HEADER, parsePageResult } = await import('./pdf-page.ts');
      // The helper's own result, for this log only. Never part of the reply.
      helper(parsePageResult(response.headers.get(PAGE_RESULT_HEADER)));
      if (response.status !== 200 || response.headers.get(PDF_PAGE_HEADER) !== binding ||
          response.headers.get('content-type') !== 'image/jpeg') {
        failed('daemon', response.status);
        await response.body?.cancel();
        return refuse('unavailable');
      }
      failed('output');
      const jpeg = await readBoundedBytes(response, { signal, maxBytes: MAX_ENGINE_IMAGE_BYTES,
        onOversize: () => new Error('Oversized page.') });
      received(jpeg.length);
      if (!pageJpeg(jpeg) || !ready(await store.read()) || signal.aborted) return refuse('lost');
      return { ok: true, pageBoot: boot, seq, jpeg };
    } finally {
      if (this.poll === abort) delete this.poll;
    }
  }

  async link(raw: EngineLinkCall): Promise<EngineLinkResult> {
    const { installationId } = this.deps.store;
    if (raw?.installationId !== installationId || installationId && (
        raw.op === 'prepare' || raw.deploymentId !== undefined && raw.deploymentId !== installationId ||
        'source' in raw && raw.source?.installationId !== installationId ||
        'turn' in raw && raw.turn?.installation !== undefined && raw.turn.installation !== installationId)) {
      if (raw?.op === 'render') pageRefused('invalid');
      return refuse('no_grant');
    }
    const result = await this.dispatch(raw);
    return result.ok && installationId ? { ...result, installationId } : result;
  }

  private async dispatch(raw: EngineLinkCall): Promise<EngineLinkResult> {
    let demand: EngineTurnRef | undefined;
    let opening: CompanionTiming | undefined;
    let admitted: ReturnType<EngineTiming['start']> | undefined;
    let page: 'invalid' | 'recover' | undefined = (raw as EngineLinkCall | undefined)?.op === 'render' ? 'invalid' : undefined;
    try {
      const origin = engineTimingOrigin();
      const at = origin.anchorMs;
      const call = v.parse(engineLinkCall, raw);
      if (call.op === 'release') return await this.release(call);
      if (call.op === 'render') {
        page = 'recover';
        await this.recoverPage(call);
        page = undefined;
        return await this.serial(() => this.render(call));
      }
      if (call.op === 'exchange' && call.release && call.request.command.kind !== 'erase') return refuse('no_grant');
      const { store, now, until, allowed } = this.deps;
      if (call.op !== 'prepare' && call.source) {
        const { source } = call;
        if (source.authorizedAt > now() + 1000 || source.authorizedAt + 15_000 <= now() ||
            source.expiresAt !== null && source.expiresAt <= now() ||
            engineSpec(call.request.job.harness)?.provider !== source.provider + '/') return refuse('no_grant');
      }
      const visual = call.op === 'exchange' && call.request.command.kind === 'result' && call.request.command.images;
      if (Buffer.byteLength(JSON.stringify(call)) > (visual ? MAX_ENGINE_MEDIA_LINK_BYTES : MAX_ENGINE_LINK_BYTES)) return refuse('unavailable');
      if (call.op === 'prepare') {
        if (isOccurrenceRef(call.turn.turnJobId) || call.engine !== decodeEngine(call.turn) || !allowed(call.turn) ||
            (!call.probe && call.readyBy <= now()) || now() >= until) return refuse('no_grant');
        if (call.probe) {
          const slot = await store.read();
          return slot.phase === 'parked' && this.readyBlank(slot, call.turn) &&
            typeof await this.probe(slot, slot) === 'number' ? { ok: true, found: 'parked' } : refuse('no_grant');
        }
        call.readyBy = Math.min(call.readyBy, now() + 15_000);
        return await this.serial(() => this.prepare(call, origin));
      }
      const { job } = call.request;
      if (call.op === 'claim' && !call.replaces && this.instance?.timing.first !== job.submissionId) {
        opening = new CompanionTiming(call.turn, job.submissionId);
        admitted = opening.start('link', 'admission');
      }
      // An exact terminal replay only acknowledges an already committed
      // erase. It cannot reopen a session, even across the job deadline.
      const terminal = call.op === 'exchange' && (call.request.command.kind === 'stop' || call.request.command.kind === 'erase') ? await store.read() : undefined;
      if (terminal) {
        if (foreignDeployment(terminal, call.deploymentId)) return refuse('no_grant');
        const receipt = eraseReceipt(terminal, call);
        if (receipt) return receipt;
        if (call.op === 'exchange' && terminal.phase === 'closing' && terminal.pendingErase &&
            matchesCleanup(terminal.pendingErase, terminal.spent, call)) {
          await this.serial(() => this.destroy(terminal.epoch));
          return eraseReceipt(await store.read(), call) ?? { ok: false, reason: 'lost', pendingCleanup: true };
        }
      }
      if (now() >= until || now() >= job.expiresAt) return refuse('expired');
      if (job.generation !== 1 || job.expiresAt > now() + ENGINE_GRANT_MAX_MS) return refuse('unavailable');
      if (call.op === 'claim' && (!allowed(call.turn) || !matchesRoute(call.turn, job, call.installationId))) return refuse('no_grant');
      if (call.op === 'claim') {
        const scheduled = isOccurrenceRef(call.turn.turnJobId);
        if (call.request.command.turn.history && (scheduled || call.attachBy !== undefined)) return refuse('no_grant');
        if (scheduled !== (call.occurrenceReport === 1) || (scheduled && call.attachBy !== undefined)) return refuse('no_grant');
        if (call.consumer && !call.attachBy || call.attachBy !== undefined &&
            (call.replaces || call.attachBy <= now() || call.attachBy > now() + 15_000 || call.attachBy > job.expiresAt)) return refuse('no_grant');
        demand = call.turn;
        this.demands.add(demand);
      }
      const slot = terminal ?? await store.read();
      if (foreignDeployment(slot, call.deploymentId)) return refuse('no_grant');
      if ('grant' in slot && slot.grant.version !== 1 && !terminal) return refuse('no_grant');
      if (slot.phase === 'retired') {
        opening = undefined; // A replay must not emit a second trace for the completed turn.
        return refuse('no_grant');
      }
      if (slot.phase === 'closing') return refuse('busy');
      if (call.op === 'exchange' && 'grant' in slot && slot.grant.consumer && slot.grant.consumer !== call.consumer) {
        return refuse('no_grant');
      }
      if (call.op === 'exchange' && call.request.command.kind === 'stop' && 'grant' in slot && same(slot.grant.job, job)) {
        this.poll?.abort();
        // A Stop must fence spending even behind a pending boot or held poll.
        await store.change(record => {
          const current = record.slot;
          if (!('grant' in current) || !same(current.grant.job, job) ||
              current.grant.consumer && current.grant.consumer !== call.consumer) return;
          if (current.phase !== 'active') record.slot = this.closing(current);
          else if (current.grant.session === 'open') stopGrant(current.grant);
        });
      }
      let joined = false;
      if (call.op === 'claim') {
        if ('turn' in slot && slot.turn.turnJobId !== call.turn.turnJobId) return refuse('busy');
        if ((slot.phase === 'preparing' || slot.phase === 'parked') &&
            (slot.turn.installation !== call.turn.installation || slot.turn.connection !== call.turn.connection)) return refuse('no_grant');
        if ('grant' in slot && now() < deadline(slot) &&
            (!same(slot.grant.turn, call.turn) || (!call.replaces && !same(slot.grant.job, job)))) return refuse('busy');
        // Record the winner before waiting on the boot queue. An alarm
        // racing this mutation can drain only an unclaimed launch.
        if (call.attachBy && slot.phase !== 'active' && !this.readyBlank(slot, call.turn)) return refuse('no_grant');
        if (slot.phase === 'preparing' && this.instance?.epoch === slot.epoch) {
          joined = await store.change(record => {
            const current = record.slot;
            if (current.phase !== 'preparing' || current.epoch !== slot.epoch || !this.valid(current)) return false;
            const grant = this.adopt(current, call);
            if (typeof grant === 'string') return false;
            record.slot = this.binding(current, grant);
            return true;
          });
        }
      }
      const result = await this.serial(() => {
        admitted?.();
        const timing = opening;
        opening = undefined;
        return this.command(call, at, joined, timing, slot.phase === 'parked' ? slot.epoch : undefined);
      });
      if (result.ok && call.source) {
        result.sourceVersion = 1;
        result.bindingDigest = call.source.bindingDigest;
      }
      if (call.op !== 'claim' || !result.ok) return result;
      if (call.occurrenceReport) result.occurrenceReport = 1;
      const pageBoot = this.pageBoot;
      // Earlier v5 daemons advertise only the original picture limit.
      const pictures = engineSpec(decodeEngine(call.turn))?.pictures;
      if (!pictures) return result;
      if (pictures === 'extended' && !this.instance?.extendedImages) {
        if (!call.occurrenceReport) pageWithheld(pageBoot ? 'codex_images' : 'daemon', this.timingRefs);
        return result;
      }
      if (!pageBoot && !call.occurrenceReport) pageWithheld('daemon', this.timingRefs);
      return { ...result, media: true, ...(pageBoot && !call.occurrenceReport ? { pageBoot } : {}), ...(this.instance?.maxImageBytes ? { maxImageBytes: this.instance.maxImageBytes } : {}) };
    } catch {
      if (page) pageRefused(page);
      admitted?.('error');
      return refuse('unavailable');
    } finally {
      if (demand) this.demands.delete(demand);
      if (opening) {
        admitted?.('refused');
        opening.end();
      }
    }
  }

  private lostEpoch?: string;

  // monitor() also settles after exit. Calling it on a live container would
  // pin the object in memory. Never wait on telemetry before revocation.
  private gone(epoch: string, refs: TimingRefs, level: 'info' | 'warn' = 'warn') {
    const { container, defer } = this.deps;
    if (container.running) return false;
    if (this.lostEpoch === epoch) return true;
    this.lostEpoch = epoch;
    const report = async () => {
      let exitClass = 'unknown';
      try {
        if (container.monitor) {
          await within(container.monitor(), 1_000);
          exitClass = 'zero';
        }
      } catch (error) {
        if (error instanceof Error && 'exitCode' in error) {
          const code = error.exitCode;
          if (typeof code === 'number' && Number.isSafeInteger(code) && code > 0) exitClass = code === 1 ? 'one' : 'other';
        }
      }
      engineLog(level, { event: 'chickpea.native_engine.container_exit', ...refs, exitClass });
    };
    try {
      if (defer) defer(report);
      else void report();
    } catch { /* A detached context cannot extend its lifetime. */ }
    return true;
  }

  private restoredRef: string | undefined;
  get timingRefs() { return this.instance?.timing.refs; }
  get submissionRef() { return this.instance ? this.timingRefs?.flueSubmissionRef : this.restoredRef; }

  private async reattach(slot: Extract<Slot, { phase: 'active' }>, timing: CompanionTiming, by = Infinity) {
    // The durable commit can precede delivery of claim. A matching
    // daemon boot alone does not prove that it consumed this launch.
    await this.boot(slot, undefined, timing, by);
    const attached = await this.post(slot.key, {
      v: ENGINE_DAEMON_PROTOCOL, kind: 'command', holdMs: 0,
      request: { job: slot.grant.job, command: { kind: 'attach' } },
    }, Math.min(by, deadline(slot), this.deps.now() + 8_000));
    if (!attached?.ok || attached.boot !== slot.boot || readProgress(slot.grant.job, attached.reply).kind !== 'attached') {
      throw new Error('Lost claimed session.');
    }
    this.verified = slot.epoch;
  }

  private finishContinuation(allowed = false) {
    this.continuation?.permit.resolve(allowed);
    delete this.continuation;
  }

  async egress(raw: EngineEgressCall, local = true): Promise<EngineEgressResult> {
    const { store, container } = this.deps;
    try {
      const call = v.parse(engineEgressCall, raw);
      if (call.installationId !== store.installationId) return deny;
      // Hosted outbound can wake a fresh isolate before main reconnects.
      // Prove the running session without replaying a launch or a permit.
      const installationId = store.installationId;
      if (installationId && !this.instance && (call.op === 'check' || call.op === 'spend')) {
        await this.serial(async () => {
          if (this.instance) return;
          const slot = await store.read();
          if (slot.phase !== 'active' || !this.valid(slot) ||
              slot.grant.session !== 'open' || !constantTimeTextEqual(slot.grant.placeholder, call.placeholder)) return;
          const timing = new CompanionTiming(slot.grant.turn, slot.grant.first.submissionId);
          try {
            await this.reattach(slot, timing, this.deps.now() + 8_000);
            this.instance = { epoch: slot.epoch, timing };
          } catch {
            this.gone(slot.epoch, timing.refs);
            timing.end();
            // A Stop can already be queued behind this proof. Preserve the
            // exact job's cleanup receipt only after confirmed destruction.
            await this.destroyForCleanup(slot.epoch, {
              op: 'exchange', installationId,
              request: { job: slot.grant.job, command: { kind: 'stop' } },
            });
          }
        });
      }
      const decide = (slot: Slot): EngineEgressResult => {
        if (!live(slot) || !validPlaceholder(decodeEngine('turn' in slot ? slot.turn : slot.grant.turn), call.placeholder)) return deny;
        const local = { allow: true, seq: 0, ...(call.installationId ? { installationId: call.installationId } : {}) } as const;
        // Startup GETs are local only. Zero cannot authorize a POST.
        // The active row can be readable while activate still awaits storage.sync().
        const startup = slot.phase !== 'active' || (this.activating === slot.epoch && slot.grant.session === 'open');
        if (call.op === 'check' && startup && this.instance?.epoch === slot.epoch && container.running && this.valid(slot) &&
            constantTimeTextEqual('turn' in slot ? slot.placeholder : slot.grant.placeholder, call.placeholder)) return local;
        if (slot.phase === 'active' && slot.grant.version !== 1 && call.op === 'report') {
          return authorizeEgress(slot.grant, call, this.deps.now(), slot.epoch);
        }
        if (slot.phase !== 'active' || !container.running || !this.valid(slot)) return deny;
        // A client may refresh the catalog during tools. Even after eviction the
        // durable grant can identify a local read, never authorize a forward.
        if (call.op === 'check' && slot.grant.catalog &&
            (!hasModelPermit(slot.grant) || slot.grant.modelsRead && this.verified !== slot.epoch)) {
          return authorizeEgress(slot.grant, call).allow ? local : deny;
        }
        if (call.op !== 'report' && this.verified !== slot.epoch) return deny;
        const result = authorizeEgress(slot.grant, call, this.deps.now(), slot.epoch);
        if (!result.allow) return result;
        return result;
      };
      if (call.op === 'check') {
        const slot = await store.read();
        const result = decide(slot);
        // A retry can arrive before the driver asks for its permit. Hold
        // one POST only. The normal spend still consumes the permit.
        const wait = this.continuation;
        if (local || !result.allow || !wait || slot.phase !== 'active') return result;
        if (wait.held) return deny;
        wait.held = true;
        if (!await within(wait.permit.promise, 15_000)) return deny;
        const current = await this.current(slot.epoch);
        if (current.phase !== 'active' || current.grant.spent !== wait.spent) return deny;
        return decide(current);
      }
      const spend = call.op === 'spend' ? this.instance?.timing.start('provider', 'spend_commit') : undefined;
      const result = await store.change(({ slot }) => decide(slot)).catch(error => {
        spend?.('error');
        throw error;
      });
      spend?.(result.allow ? 'ok' : 'refused');
      if (!result.allow) return result;
      if (call.op === 'spend') this.instance?.timing.firstRequest?.();
      const slot = await store.read();
      if (call.op === 'report' && call.report.state === 'final' && call.report.ending &&
          slot.phase === 'active' && !this.continuation && slot.grant.permittedSeq === call.report.seq) {
        const { stop, blocks } = call.report.ending;
        if (slot.grant.catalog ? blocks.includes('unknown_tool') : isBlankReply(stop, blocks.some(block => block !== 'thinking'))) {
          this.continuation = { spent: slot.grant.spent, spentSeq: call.report.seq, permit: Promise.withResolvers<boolean>() };
        }
      }
      if (call.op === 'report' && call.report.state !== 'started') this.usageReady?.();
      if (call.op === 'spend' && (slot.phase !== 'active' ||
          slot.grant.spentSeq !== call.seq || slot.grant.permittedSeq !== call.seq ||
          !slot.grant.source || !result.source || envelopeDigest(slot.grant.source) !== envelopeDigest(result.source))) return deny;
      if (call.op === 'models' && (slot.phase !== 'active' || !slot.grant.modelsRead || !hasModelPermit(slot.grant) ||
          slot.grant.permittedSeq !== call.seq || slot.grant.report?.refusal ||
          slot.grant.listRejected || (result.source ? !slot.grant.source || slot.epoch !== result.listEpoch ||
            envelopeDigest(slot.grant.source) !== envelopeDigest(result.source) : !!slot.grant.source))) return deny;
      if (slot.phase === 'active' && slot.grant.version !== 1 && call.op === 'report' &&
          slot.grant.deploymentId === call.deploymentId && slot.grant.placeholder === call.placeholder) return result;
      return slot.phase === 'active' && (call.op === 'report' || slot.epoch === this.verified) && container.running && this.valid(slot) &&
        slot.grant.session === 'open' && constantTimeTextEqual(slot.grant.placeholder, call.placeholder) ? result : deny;
    } catch {
      return deny;
    }
  }

  private binding(slot: Live, grant: EngineGrant): Extract<Live, { phase: 'binding' }> {
    const { epoch, image, key, claim } = slot;
    return { phase: 'binding', epoch, image, key, claim, grant, readyBy: this.deps.now() + BOOT_MS + PROOF_MS };
  }

  private adopt(slot: Spare, call: Claim) {
    if (!same(slot.turn, call.turn)) return 'busy';
    const end = Math.min(call.request.job.expiresAt, this.deps.until, this.deps.now() + ENGINE_TURN_MAX_MS);
    const grant = launchGrant(call, slot.key, end);
    if (typeof grant !== 'string') grant.placeholder = slot.placeholder;
    return grant;
  }

  private async reserve(call: Claim | Prepare, timing: CompanionTiming, prior: 'absent' | 'cold') {
    const { store, container, now, until } = this.deps;
    const image = container.images.engine;
    if (!image || !/@sha256:[a-f0-9]{64}$/.test(image)) return refuse('unavailable');
    const key = randomBytes(32).toString('hex');
    const epoch = randomUUID();
    const expiresAt = Math.min(until, call.op === 'prepare' ? call.readyBy :
      Math.min(call.request.job.expiresAt, now() + ENGINE_TURN_MAX_MS));
    const grant = call.op === 'claim' ? launchGrant(call, key, expiresAt) : undefined;
    if (typeof grant === 'string') return refuse(grant);
    const owner = engineOwnerId(call.turn.installation!, call.installationId);
    const ref = engineSandboxId(call.turn.turnJobId, call.installationId);

    return timing.measure('boot', 'reserve', async () => {
      const requested = { owner, ref, expiresAt: expiresAt + MARGIN_MS };
      const held = await this.take(requested, epoch, expiresAt, prior).catch(async error => {
        // The owner may have committed before the reply timed out. This
        // epoch has not launched anything and cannot own a different turn.
        if (store.installationId) await this.returnClaim(requested, epoch);
        throw error;
      });
      if (!held.ok) return held;
      const claim = { owner, ref, expiresAt: held.expiresAt };
      const base = { epoch, image, key, claim };
      let slot: Live;
      if (grant) {
        grant.expiresAt = Math.min(expiresAt, held.expiresAt - MARGIN_MS);
        slot = { ...base, phase: 'binding', grant, readyBy: now() + BOOT_MS + PROOF_MS };
      } else {
        if (call.op !== 'prepare') throw new Error('Missing grant.');
        slot = { ...base, phase: 'preparing', turn: call.turn, readyBy: Math.min(until, call.readyBy),
          placeholder: placeholder(call.turn) };
      }
      const reserved = await store.change(record => {
        // A discard can arrive while the owner RPC is outstanding. It fences
        // a late prepare, never a demand that is already reserving cold.
        const current = record.slot;
        const cancelled = current.phase === 'cold' && current.unlaunched && current.turn.turnJobId === call.turn.turnJobId;
        if ((current.phase !== prior && !(grant && cancelled)) || !this.valid(slot)) return refuse('no_grant');
        if (grant && current.phase === 'cold' && !cancelled) grant.launches = 2;
        record.slot = slot;
        return slot;
      }).catch(async error => {
        if (!container.running && await container.inspect() === null) await this.returnClaim(claim, epoch);
        throw error;
      });
      if ('ok' in reserved && !container.running && await container.inspect() === null) await this.returnClaim(claim, epoch);
      return reserved;
    }, value => 'ok' in value);
  }

  private async take({ owner, ref, expiresAt }: Live['claim'], epoch: string, end: number, phase: Slot['phase']) {
    const { now, store, cap } = this.deps;
    const take = () => within(this.deps.owner(owner).claim(ref, expiresAt, cap(), epoch, this.deps.spareAddress?.()), Math.min(3000, end - now()));
    linkStage('take', 1);
    try { return await take(); }
    catch (error) {
      const slot = await store.read();
      if (slot.phase !== phase || ('epoch' in slot && slot.epoch !== epoch) || now() >= end) throw error;
      linkStage('take', 2);
      return take();
    }
  }

  private async returnClaim({ owner, ref }: Live['claim'], epoch: string) {
    const release = () => within(this.deps.owner(owner).release(ref, epoch), 1000);
    try {
      await release().catch(release);
      return true;
    } catch {
      // Standalone owners probe on expiry. Hosted teardown keeps its alarm.
      engineLog('warn', { ...linkSubmission(this.timingRefs), event: 'chickpea.native_engine.release_unconfirmed' });
      return false;
    }
  }

  private async bootFence(slot: Live | BlankBoot) {
    if (slot.phase !== 'blank') return this.current(slot.epoch);
    slot.signal?.throwIfAborted();
    // Blank lifecycle operations run serially. They have no turn or grant.
    if (this.deps.now() >= Math.min(slot.readyBy, this.deps.until)) throw new Error('Blank expired.');
    return slot;
  }

  async warm(slot: BlankBoot) {
    const timing = new CompanionTiming({ turnJobId: slot.epoch }, slot.epoch);
    const finish = timing.start('boot', 'spare_refill');
    const message = {
      v: ENGINE_DAEMON_PROTOCOL, kind: 'prepare', engine: slot.engine,
      launch: { blank: true, placeholder: slot.placeholder, maxModelRequests: MAX_TURN_MODEL_REQUESTS },
    } as const;
    try {
      const boot = await this.boot(slot, message, timing);
      const proof = await this.prove(slot, boot, message, timing);
      finish();
      return proof;
    } finally {
      finish('error');
      if (timing.started) this.gone(slot.epoch, timing.refs);
      timing.end();
    }
  }

  private readyBlank(slot: Slot, turn: EngineTurnRef) {
    return slot.phase === 'parked' && this.deps.fullSeat?.(slot.epoch) && this.instance?.epoch === slot.epoch &&
      this.deps.container.running && this.valid(slot) && same(slot.turn, turn);
  }

  async probe(slot: BlankBoot | Extract<Live, { phase: 'parked' }>, proof: { boot: string; nonce: string }) {
    const { container, now, until } = this.deps;
    const end = Math.min(slot.readyBy, until, now() + 1500);
    try {
      if (!container.running || slot.image !== container.images.engine) return;
      const info = await within(container.inspect(), end - now());
      if (info?.labels.epoch !== slot.epoch || info.image !== slot.image) return;
      const reply = await this.post(slot.key, { v: ENGINE_DAEMON_PROTOCOL, kind: 'probe', nonce: proof.nonce }, end);
      if (!reply) return 'unreachable' as const;
      const hook = telemetry(slot.phase === 'blank' ? slot.engine : decodeEngine(slot.turn));
      if (reply.boot === proof.boot && reply.timing && hook) {
        if (this.instance?.epoch === slot.epoch) this.instance.timing.observeDaemon(reply.timing, hook);
        else {
          const refs = { turnRef: opaqueTurnRef(slot.epoch)!, launchRef: slot.epoch };
          emitProcessExit(refs, reply.timing);
          emitDriverFailure(refs, reply.timing, undefined, hook);
          emitDaemonTiming(refs, reply.timing);
        }
      }
      if (!reply.ok || reply.boot !== proof.boot || !container.running || now() >= end) return;
      const result = v.parse(parkedProof, reply.reply);
      if (result.nonce === proof.nonce) return result.ageMs;
    } catch { /* No proof, no adoption. */ }
    finally {
      if (!container.running) this.gone(slot.epoch, this.instance?.epoch === slot.epoch ? this.instance.timing.refs :
        { turnRef: opaqueTurnRef(slot.epoch)!, launchRef: slot.epoch }, 'info');
    }
  }

  attachBlank(epoch: string, turn: EngineTurnRef) {
    this.instance = { epoch, timing: new CompanionTiming(turn, randomUUID()) };
  }

  private async prove(slot: Live | BlankBoot, boot: string, message: DaemonRequest, timing: CompanionTiming) {
    const end = this.deps.now() + PROOF_MS;
    const reply = await timing.measure('link', message.kind === 'restore' ? 'daemon_restore' : 'daemon_prepare',
      () => this.observe(slot, boot, message, end, slot.phase === 'blank' ? slot.signal : undefined), result => !result?.ok);
    if (reply?.boot === boot && reply.timing) timing.observeDaemon(reply.timing, 'engine' in message ? telemetry(message.engine) : undefined);
    if (!reply?.ok || reply.boot !== boot) throw new Error('Unverified process.');
    const { nonce } = v.parse(verifiedProcess, reply.reply);
    timing.start('boot', 'parked_verified')();
    return { boot, nonce };
  }

  private prepared(boot: string): EngineLinkResult {
    return this.historyBoot === boot ? { ok: true, history: true } : { ok: true };
  }

  private async prepare(call: Prepare, origin: ReturnType<typeof engineTimingOrigin>): Promise<EngineLinkResult> {
    const { store } = this.deps;
    const before = await store.read();
    if (before.phase !== 'absent') {
      // A stale pool hit already consumed the speculative launch. Begin
      // cleanup at admission so demand need not wait for the alarm.
      if (before.phase === 'draining' && this.deps.fullSeat?.(before.epoch) && same(before.turn, call.turn)) {
        this.scheduleDestroy(before.epoch);
      }
      return before.phase === 'parked' && this.instance?.epoch === before.epoch && this.valid(before) &&
        same(before.turn, call.turn)
        ? this.prepared(before.boot) : refuse('busy');
    }
    const timing = new CompanionTiming(call.turn, randomUUID(), origin);
    timing.start('boot', 'prepare_ingress', 0)();
    timing.start('boot', 'prepare_requested')();
    const parked = timing.start('boot', 'prepare_to_parked', 0);
    const slot = await this.reserve(call, timing, 'absent');
    if ('ok' in slot) { parked('refused'); timing.end(); return slot; }
    if (slot.phase !== 'preparing') throw new Error('Unexpected reservation.');
    const { epoch } = slot;
    this.instance = { timing, epoch };
    try {
      const message = {
        v: ENGINE_DAEMON_PROTOCOL, kind: 'prepare', engine: call.engine,
        launch: { placeholder: slot.placeholder, maxModelRequests: MAX_TURN_MODEL_REQUESTS },
      } as const;
      const boot = await this.boot(slot, message, timing);
      const proof = await this.prove(slot, boot, message, timing);
      parked();
      const joined = await store.change(record => {
        const current = record.slot;
        if (!live(current) || current.epoch !== epoch || !this.valid(current)) throw new Error('Preparation ended.');
        if (current.phase === 'binding') return true;
        if (current.phase !== 'preparing') throw new Error('Lost preparation.');
        record.slot = { ...current, phase: 'parked', ...proof };
        return false;
      });
      if (joined) this.joined = { epoch, ...proof };
      return this.prepared(proof.boot);
    } catch {
      parked('error');
      if (timing.started) this.gone(epoch, timing.refs);
      timing.unavailable(call.engine);
      // No input has been delivered. A joined demand may still use its
      // cold launch after confirmed destruction. Never undo a Stop fence.
      await store.change(record => {
        const current = record.slot;
        if (current.phase === 'binding' && current.epoch === epoch) {
          record.slot = { phase: 'draining', epoch, turn: current.grant.turn, claim: current.claim, retryAt: this.deps.now() + RETRY_MS };
        }
      });
      await this.close(epoch);
      return refuse('lost');
    }
  }

  private async activate(slot: Live, grant: EngineGrant, boot: string, timing: CompanionTiming) {
    const { epoch, key, image, claim } = slot;
    this.verified = undefined;
    this.activating = epoch;
    try {
      const committed = await timing.measure('boot', 'active_commit', () => this.deps.store.change(record => {
        const current = record.slot;
        if (slot.phase === 'parked' && current.phase === 'draining' && current.epoch === epoch) return false;
        if (!live(current) || current.epoch !== epoch || current.phase !== slot.phase) throw new Error('Lost binding.');
        if (!this.valid(current)) return false;
        record.slot = { phase: 'active', epoch, key, image, claim, grant: { ...grant, permittedSeq: 1 }, boot };
        return true;
      }));
      if (committed) this.verified = epoch;
      return committed;
    } finally {
      this.activating = undefined;
    }
  }

  private async promote(slot: Live, grant: EngineGrant, timing: CompanionTiming) {
    // A bound blank already owns the full seat and inactivity interval.
    if (this.deps.fullSeat?.(slot.epoch)) {
      grant.expiresAt = Math.min(grant.expiresAt, slot.claim.expiresAt - MARGIN_MS);
      if (grant.expiresAt <= this.deps.now()) throw new Error('Expired seat.');
      return;
    }
    const claim = { ...slot.claim, expiresAt: grant.expiresAt + MARGIN_MS };
    const [held] = await together(
      timing.measure('boot', 'owner_promotion', () => this.take(claim, slot.epoch, deadline(slot), slot.phase), result => !result.ok),
      timing.measure('boot', 'idle_promotion', () => this.deps.container.setInactivityTimeout(ENGINE_TURN_MAX_MS + MARGIN_MS)),
    );
    if (!held.ok || held.expiresAt < claim.expiresAt) throw new Error('Owner reservation lost.');
    slot.claim.expiresAt = held.expiresAt;
  }

  private async bind(
    call: Claim, slot: Live, timing: CompanionTiming, at: number, joined: boolean, fresh: boolean,
  ): Promise<Delivery | EngineLinkResult> {
    const { store } = this.deps;
    const { epoch } = slot;
    const { job } = call.request;
    let proof: { nonce: string; boot: string };
    let grant: EngineGrant;
    if (slot.phase === 'parked') {
      const adopted = this.adopt(slot, call);
      if (typeof adopted === 'string') return refuse(adopted);
      grant = adopted;
      proof = slot;
    } else if (slot.phase === 'binding' && joined && this.joined?.epoch === epoch) {
      proof = this.joined;
      delete this.joined;
      grant = slot.grant;
    } else {
      let boot: string;
      let preparation: DaemonRequest;
      if (slot.phase === 'active') {
        const next = launchGrant(call, slot.key, slot.grant.expiresAt, slot.grant);
        if (typeof next === 'string') return refuse(next);
        if (next === slot.grant) {
          let sourceRevision = next.source?.revision;
          if (call.consumer) {
            const accepted = await store.change(({ slot: current }) => {
              if (current.phase !== 'active' || current.epoch !== epoch || !this.valid(current) ||
                  !same(current.grant.job, job) || current.grant.cancelAt || current.grant.session === 'erased' ||
                  current.grant.consumer && current.grant.consumer !== call.consumer) return false;
              // A reserved catalog read owns its seal through sync and any
              // challenge. Skip a rewrap, but honor an actual access rotation.
              if (!current.grant.consumer && call.source && current.grant.source && !current.grant.spentSeq &&
                  (!current.grant.modelsRead || call.source.bindingDigest !== current.grant.bindingDigest) &&
                  !refreshSource(current.grant, call.source, next.source!.revision)) return false;
              current.grant.consumer = call.consumer!;
              sourceRevision = current.grant.source?.revision;
              return true;
            });
            if (!accepted) return refuse('no_grant');
          }
          // An exact retry is status only. Never send the projection twice.
          return { ok: true, ...(sourceRevision ? { sourceRevision } : {}), spent: next.spent, ...(next.report ? { report: next.report } : {}), reply: { job, progress: { kind: 'running' } } };
        }
        grant = next;
        boot = slot.boot;
        preparation = prepareMessage(call, grant);
        const binding = this.binding(slot, grant);
        await store.change(record => {
          if (record.slot.phase !== 'active' || record.slot.epoch !== epoch ||
              record.slot.grant.cancelAt || record.slot.grant.session !== 'erased' || !this.valid(record.slot)) throw new Error('Lost predecessor.');
          record.slot = binding;
        });
        slot = binding;
        timing.launch(job, this.deps.containerId);
      } else {
        if (!fresh || slot.phase !== 'binding') throw new Error('Lost boot.');
        grant = slot.grant;
        preparation = prepareMessage(call, grant);
        if (preparation.kind !== 'prepare') throw new Error('Unexpected initial restore.');
        boot = await this.boot(slot, preparation, timing);
      }
      timing.start('boot', 'prepare_requested')();
      proof = await this.prove(slot, boot, preparation, timing);
    }
    if (!same(grant.job, job)) throw new Error('Lost claim.');
    timing.received(grant.first.submissionId, at, telemetry(job.harness) ? job.submissionId : grant.first.submissionId);
    if (!call.replaces) timing.launch(job, this.deps.containerId);
    // Serialize the potentially large projection during the owner RPC.
    // No daemon I/O until promotion, activation, sync and the final fence.
    const [, body] = await together(
      slot.phase === 'parked' || joined ? this.promote(slot, grant, timing) : Promise.resolve(),
      Promise.resolve().then(() => timing.sync('link', 'claim_encode', () => JSON.stringify({
        v: ENGINE_DAEMON_PROTOCOL, kind: 'claim', nonce: proof.nonce, firstPermit: 1,
        ...(!call.restore?.length ? { request: call.request } : {}),
      } satisfies Extract<DaemonRequest, { kind: 'claim' }>))),
    );
    const message: Delivery = { kind: 'claim', body };
    if (slot.phase !== 'parked') {
      // Only this isolate holds the projection and verified nonce. Losing it
      // fails closed, never reconstructs or replays a launch from storage.
      await store.change(record => {
        const current = record.slot;
        if (current.phase !== 'binding' || current.epoch !== epoch || !this.valid(current)) throw new Error('Lost proof.');
        current.claim = slot.claim;
        current.readyBy = this.deps.now() + 20_000;
      });
      this.pending = { epoch, boot: proof.boot, message, ...(joined ? { prediction: call } : {}) };
      return { ok: true, found: joined ? 'booting' : 'none', spent: grant.spent, reply: { job, progress: { kind: 'model', seq: 1 } } };
    }
    if (!await this.activate(slot, grant, proof.boot, timing)) {
      if (!await this.close(epoch)) throw new Error('Expired binding.');
      return this.command(call, at, false);
    }
    return message;
  }

  private async command(
    call: Command, at: number, joined: boolean, opening?: CompanionTiming, parkedAtArrival?: string,
    fallback: 'prediction_lost' | 'gone' | 'proof_lost' = 'prediction_lost',
    cleanupBy = Infinity,
  ): Promise<EngineLinkResult> {
    const { store, container, now } = this.deps;
    const { job, command } = call.request;
    let slot = await store.read();
    if (foreignDeployment(slot, call.deploymentId)) return refuse('no_grant');
    const receipt = eraseReceipt(slot, call);
    if (receipt) return receipt;
    if (slot.phase === 'closing') return refuse('busy');
    if (slot.phase === 'retired') return refuse('no_grant');
    // Recheck inside the queue. An eviction, discard or expiry cannot turn a hit into a cold start.
    if (call.op === 'claim' && call.attachBy && (call.attachBy <= now() ||
        (slot.phase !== 'active' && (!this.readyBlank(slot, call.turn) || slot.phase !== 'parked' ||
          slot.epoch !== parkedAtArrival)))) return refuse('no_grant');
    // Only an authorized first claim of this same job can replace a bad prediction.
    // A cold slot retains the launch charge, but its predicted route is no longer binding.
    if ('turn' in slot && (call.op !== 'claim' || call.replaces || slot.turn.turnJobId !== call.turn.turnJobId)) return refuse('no_grant');
    if (slot.phase === 'cold' && !slot.unlaunched && call.op === 'claim') {
      opening ??= new CompanionTiming(call.turn, job.submissionId);
      opening.start('boot', 'claim_fallback')('refused', undefined, opening.now(), { reason: fallback });
    }
    if (call.op === 'claim' && 'turn' in slot && 'connection' in slot.turn &&
        (slot.turn.connection !== call.turn.connection || slot.turn.installation !== call.turn.installation)) return refuse('no_grant');
    if (slot.phase === 'draining' || slot.phase === 'preparing' ||
        (slot.phase === 'parked' && (call.op !== 'claim' || !same(slot.turn, call.turn) ||
          !this.valid(slot) || this.instance?.epoch !== slot.epoch || typeof await this.probe(slot, slot) !== 'number'))) {
      if (!await this.close(slot.epoch)) return refuse('busy');
      return this.command(call, at, false, opening, undefined, slot.phase === 'parked' ? 'proof_lost' : 'prediction_lost');
    }
    if ('grant' in slot && !this.valid(slot)) {
      const expired = same(slot.grant.job, job);
      // A removed route cannot authorize a daemon restart. Prove cleanup by destruction.
      if ((store.installationId || slot.grant.version !== 1) && call.op === 'exchange' && (command.kind === 'stop' || command.kind === 'erase')) {
        if (!expired || slot.grant.consumer && slot.grant.consumer !== call.consumer ||
            call.release && !ownsGrant(call.release, slot.grant)) return refuse('no_grant');
        return this.destroyForCleanup(slot.epoch, call);
      }
      if (!await this.close(slot.epoch)) return refuse('busy');
      return refuse(expired ? 'expired' : 'no_grant');
    }
    let fresh = false;
    if (!live(slot)) {
      if (call.op !== 'claim' || call.replaces) return refuse('no_grant');
      const timing = opening ?? new CompanionTiming(call.turn, job.submissionId);
      const reserved = await this.reserve(call, timing, slot.phase).catch(error => { timing.end(); throw error; });
      if ('ok' in reserved) { timing.end(); return reserved; }
      this.instance = { epoch: reserved.epoch, timing };
      slot = reserved;
      fresh = true;
      joined = false;
    }
    const { epoch } = slot;
    // If reservation or proof completed while this claim waited in the
    // queue it joined a boot, even if the slot looks parked by now.
    if (slot.phase === 'parked' && parkedAtArrival !== epoch && call.op === 'claim') {
      const grant = this.adopt(slot, call);
      if (typeof grant === 'string') return refuse(grant);
      const binding = this.binding(slot, grant);
      const won = await store.change(record => {
        if (record.slot.phase !== 'parked' || record.slot.epoch !== epoch || !this.valid(record.slot)) return false;
        record.slot = binding;
        return true;
      });
      if (!won) return this.command(call, at, false, opening);
      this.joined = { epoch, boot: slot.boot, nonce: slot.nonce };
      slot = binding;
      joined = true;
    }
    const pending = this.pending;
    if (slot.phase === 'binding' && this.instance?.epoch === epoch && !fresh && !joined) {
      if (pending?.epoch !== epoch || !same(slot.grant.job, job)) return refuse('busy');
      if (call.op === 'claim' && launchGrant(call, slot.key, slot.grant.expiresAt, slot.grant) === slot.grant) {
        return { ok: true, spent: slot.grant.spent, reply: { job, progress: { kind: 'model', seq: 1 } } };
      }
      if (command.kind !== 'permit' || command.seq !== 1) return refuse('no_grant');
    }
    if (this.instance?.epoch !== epoch) {
      if (!('grant' in slot)) return refuse('lost');
      const timing = new CompanionTiming(slot.grant.turn, slot.grant.first.submissionId);
      timing.launch(slot.grant.job, this.deps.containerId);
      this.instance = { epoch, timing };
    }
    const { timing } = this.instance;
    const poll = command.kind === 'poll' ? new AbortController() : undefined;
    if (poll) this.poll = poll;
    try {
      let message: DaemonRequest | Delivery;
      if (slot.phase === 'active' && this.verified !== epoch) await this.reattach(slot, timing);
      if (slot.phase === 'binding' && call.op === 'exchange' && pending?.epoch === epoch &&
          command.kind === 'permit' && command.seq === 1 && same(slot.grant.job, job)) {
        if (!refreshSource(slot.grant, call.source, call.expectedRevision)) return refuse('no_grant');
        delete this.pending;
        if (!await this.activate(slot, slot.grant, pending.boot, timing)) throw new Error('Expired permit.');
        message = pending.message;
      } else if (call.op === 'claim') {
        const bound = await this.bind(call, slot, timing, at, joined, fresh);
        if ('ok' in bound) return bound;
        message = bound;
      } else {
        if (slot.phase !== 'active' || !same(job, slot.grant.job)) return refuse('no_grant');
        if (slot.grant.consumer && slot.grant.consumer !== call.consumer) return refuse('no_grant');
        if ((slot.grant.report?.refusal || slot.grant.listRejected) && (command.kind === 'permit' || command.kind === 'result')) return refuse('no_grant');
        if (slot.grant.cancelAt && command.kind !== 'stop' && command.kind !== 'erase') return refuse('no_grant');
        if (slot.grant.attachBy && !slot.grant.consumer && command.kind !== 'stop' && command.kind !== 'erase') return refuse('no_grant');
        if (call.release && (!ownsGrant(call.release, slot.grant) || slot.grant.session !== 'stopping')) return refuse('no_grant');
        if (command.kind === 'permit' && !matchesSource(slot.grant, call.source)) return refuse('no_grant');
        if (command.kind === 'permit' && command.seq === 1 && slot.grant.permittedSeq === 1 && slot.grant.session === 'open') {
          // Reconnection may replay the confirmation after a lost reply. It
          // can only read status, never change credit or send a second claim.
          const { spent, report, source } = slot.grant;
          return { ok: true, spent, ...(source ? { sourceRevision: source.revision } : {}), ...(report ? { report } : {}), reply: { job, progress: { kind: 'running' } } };
        }
        if ((command.kind === 'permit' || command.kind === 'result') && command.seq === 1) return refuse('no_grant');
        message = { v: ENGINE_DAEMON_PROTOCOL, kind: 'command', holdMs: command.kind === 'poll' ? POLL_HOLD_MS : 0, request: call.request };
        if (command.kind === 'permit' || (slot.grant.session === 'open' && (command.kind === 'stop' || command.kind === 'erase'))) {
          await store.change(({ slot }) => {
            if (slot.phase !== 'active' || slot.epoch !== epoch || !this.valid(slot)) throw new Error('Lost grant.');
            if (command.kind === 'permit' && (slot.grant.report?.refusal || slot.grant.listRejected)) throw new Error('Lost grant.');
            if (command.kind === 'permit' && slot.grant.session === 'open') {
              // Replays have no new credit and must not extend the original spend window.
              if (command.seq > slot.grant.permittedSeq && !refreshSource(slot.grant, call.source, call.expectedRevision)) throw new Error('Lost grant.');
              slot.grant.permittedSeq = Math.max(slot.grant.permittedSeq, command.seq);
            }
            else if (slot.grant.session === 'open') stopGrant(slot.grant);
          });
        }
      }
      const active = await this.current(epoch);
      if (active.phase !== 'active' || !container.running ||
          (message.kind === 'claim' && active.grant.session !== 'open')) throw new Error('Lost daemon.');
      if (message.kind === 'command' && active.grant.session !== 'open') message.holdMs = 0;
      const cleanup = command.kind === 'stop' || command.kind === 'erase';
      let reply = await timing.measure('link', message.kind === 'claim' ? 'daemon_claim' : `daemon_${command.kind}`,
        () => this.observe(active, active.boot, message, Math.min(cleanupBy, now() + (cleanup ? DAEMON_CLEANUP_MS : 8_000)), poll?.signal),
        response => !response?.ok);
      if (reply?.boot === active.boot && reply.timing) timing.observeDaemon(reply.timing, telemetry(job.harness));
      if (poll?.signal.aborted) return refuse('no_grant');
      // Only this boot can attest that it rejected the exact first claim
      // before begin. A timeout remains ambiguous and goes to status below.
      const prediction = slot.phase === 'parked' && call.op === 'claim' ? call :
        pending?.epoch === epoch ? pending.prediction : undefined;
      if (prediction && message.kind === 'claim' && reply?.ok === false && reply.boot === active.boot && reply.error === 'gone') {
        const draining = await store.change(record => {
          const current = record.slot;
          if (current.phase !== 'active' || current.epoch !== epoch || current.grant.session !== 'open' ||
              current.grant.launches !== 1 || current.grant.spent || !same(current.grant.first, job)) return false;
          record.slot = { phase: 'draining', epoch, claim: current.claim, turn: current.grant.turn, retryAt: now() + RETRY_MS };
          return true;
        });
        if (!draining || !await this.destroy(epoch)) return refuse('busy');
        const cold = await this.command(prediction, at, false, undefined, undefined, 'gone');
        if (!cold.ok || call.op === 'claim') return cold;
        // A joined prediction already received permit one. Finish that
        // exchange on the new boot without asking the caller to grant twice.
        return this.command(call, at, false);
      }
      if (!reply && (message.kind === 'claim' || command.kind === 'permit')) {
        // The daemon may have accepted the permit before its reply was
        // lost. Recover from its exact session without replaying input.
        reply = await this.post(active.key, { v: ENGINE_DAEMON_PROTOCOL, kind: 'command', holdMs: 0,
          request: { job, command: { kind: 'poll' } } }, Math.min(deadline(active), this.deps.until, now() + 8_000));
        if (reply?.boot === active.boot && reply.timing) timing.observeDaemon(reply.timing, telemetry(job.harness));
      }
      if (!reply?.ok || reply.boot !== active.boot) throw new Error('Lost session.');
      const progress = readProgress(job, reply.reply);
      const wait = this.continuation;
      if (wait && command.kind === 'permit' && command.seq > wait.spentSeq) {
        this.finishContinuation(command.seq === wait.seq && progress.kind === 'running');
      } else if (cleanup || progress.kind === 'answer' || progress.kind === 'stopped') this.finishContinuation();
      if (progress.kind === 'stopped' && active.grant.session === 'open') timing.unavailable(job.harness);
      if (progress.kind === 'read') {
        await store.change(({ slot }) => {
          if (slot.phase !== 'active' || slot.epoch !== epoch || !same(slot.grant.job, job)) throw new Error('Lost session.');
          const grant = slot.grant;
          if (grant.permittedSeq > grant.spentSeq) grant.closedSeq = grant.permittedSeq;
        });
      }
      if (progress.kind === 'answer' || progress.kind === 'stopped' || progress.kind === 'erased') {
        if (call.op === 'exchange' && call.release && progress.kind === 'erased') {
          // The answer already fenced spend. After a confirmed erase, go
          // straight to closing with the same ownership proof as release.
          const proof = call.release;
          const grant = await timing.measure('close', 'revoke', () => store.change(record => {
            const current = record.slot;
            if (current.phase !== 'active' || current.epoch !== epoch || !this.valid(current) || !container.running ||
                !same(current.grant.job, job) || current.grant.session !== 'stopping' || !ownsGrant(proof, current.grant)) {
              throw new Error('Lost session.');
            }
            record.slot = this.closing(current);
            if (record.slot.phase === 'closing') {
              record.slot.erased = { digest: eraseDigest(call), cleanup: cleanupDigest(current.grant), ...observed(current.grant) };
            }
            return current.grant;
          }));
          this.scheduleDestroy(epoch);
          return { ok: true, released: true, reply: reply.reply, spent: grant.spent, ...observations(grant) };
        }
        // Close the latch before returning the last spend count the coordinator can account for.
        await store.change(({ slot }) => {
          if (slot.phase !== 'active' || slot.epoch !== epoch || !same(slot.grant.job, job)) throw new Error('Lost session.');
          if (progress.kind === 'stopped') slot.grant.stopped = true;
          delete slot.grant.source;
          if (progress.kind === 'erased') slot.grant.session = 'erased';
          else if (slot.grant.session === 'open') stopGrant(slot.grant);
        });
      }
      // Register before reading so a final report cannot race the wait.
      // Only a poll may hold the serial queue, and Stop interrupts it.
      const usage = poll && progress.kind === 'read' ? Promise.withResolvers<void>() : undefined;
      if (usage) this.usageReady = usage.resolve;
      let current = await this.current(epoch);
      if (usage && poll && current.phase === 'active' && pendingUsage(current.grant)) {
        poll.signal.throwIfAborted();
        poll.signal.addEventListener('abort', () => usage.resolve(), { once: true });
        const timer = setTimeout(usage.resolve, Math.min(POLL_HOLD_MS, deadline(current) - now()));
        try { await usage.promise; }
        finally { clearTimeout(timer); }
        poll.signal.throwIfAborted();
        current = await this.current(epoch);
      }
      if (current.phase !== 'active' || !container.running || !same(current.grant.job, job)) throw new Error('Lost session.');
      const { spent, source } = current.grant;
      // A retry can carry a newer rewrap than the revision accepted on first delivery.
      const accepted = command.kind === 'permit' && source ? { sourceRevision: source.revision } : {};
      if (progress.kind === 'read' && pendingUsage(current.grant)) {
        // The CLI can start a tool before the stream's final usage delta.
        // Keep the read pending at the daemon until accounting catches up.
        return { ok: true, spent, ...accepted, reply: { job, progress: { kind: 'running' } } };
      }
      if (this.continuation && progress.kind === 'read') {
        if (progress.name === REJECTED_TOOL) this.continuation.seq = progress.seq + 1;
        else this.finishContinuation();
      }
      if (progress.kind === 'read' && progress.name === 'read_slack_file') {
        // A poll can report the same pending read again.
        const seen = [epoch, job.submissionId, progress.seq].join('/');
        if (this.readSeen !== seen) pageAsked(readRequest(progress.args), this.timingRefs);
        this.readSeen = seen;
      }
      this.pageRead = progress.kind === 'read' && progress.name === 'read_slack_file' &&
        typeof progress.args.page === 'number' && progress.args.offset === undefined && progress.args.view !== true
        ? { epoch, seq: progress.seq, page: progress.args.page, submissionId: job.submissionId } : undefined;
      const found = joined ? 'booting' : slot.phase === 'parked' ? 'parked' : 'none';
      // The runner owns no observation, including when a recovered daemon ACK contains a result.
      if (call.op === 'claim' && call.attachBy && !call.consumer) return { ok: true, found };
      const followUp = progress.kind === 'model' && progress.seq > 1 && this.instance?.followUp?.split(' ').includes(job.harness);
      return { ok: true, ...accepted, ...(call.op === 'claim' && !call.replaces ? { found } : {}), reply: reply.reply, spent,
        ...(progress.kind === 'stopped' && !cleanup && timing.failure && { failure: timing.failure }),
        ...(progress.kind === 'read' && progress.name === REJECTED_TOOL && reply.rejectedTool !== undefined
          && { rejectedTool: reply.rejectedTool }),
        ...(followUp ? { followUp: true } : {}), ...observations(current.grant) };
    } catch {
      if (poll?.signal.aborted) return refuse('no_grant');
      const gone = (timing.started || slot.phase === 'active' || slot.phase === 'parked') && this.gone(epoch, timing.refs);
      if (command.kind !== 'stop' && command.kind !== 'erase') timing.unavailable(job.harness);
      // A lost cleanup reply is ambiguous. The synced cancellation alarm
      // can retry these idempotent commands without reopening spend.
      if (slot.phase === 'active' && slot.grant.cancelAt && container.running &&
          (command.kind === 'stop' || command.kind === 'erase')) return refuse('lost');
      if (call.op === 'exchange' && (command.kind === 'stop' || command.kind === 'erase')) {
        return this.destroyForCleanup(epoch, call);
      }
      // A failed claim will not take the seat after destruction.
      if (call.op === 'claim') this.demands.delete(call.turn);
      const failure = gone ? 'engine_container_gone' : timing.failure;
      await this.close(epoch);
      return { ok: false, reason: 'lost', ...(failure && { failure }) };
    } finally {
      delete this.usageReady;
      if (poll) delete this.poll;
    }
  }

  async restoreInactivity() {
    const slot = await this.deps.store.read().catch(() => undefined);
    // Legacy slots are cleanup-only and must still be able to run their alarm.
    if (!slot || slot.phase === 'closing' || slot.phase === 'draining') return;
    // The first poll after eviction has no turn of its own. Reuse the
    // existing inactivity read without reattaching or granting anything.
    if (slot.phase === 'active') this.restoredRef = submissionFields(slot.grant.turn.flueSubmissionId).flueSubmissionRef;
    await this.deps.container.setInactivityTimeout('grant' in slot || ('epoch' in slot && this.deps.fullSeat?.(slot.epoch)) ? ENGINE_TURN_MAX_MS + MARGIN_MS : 30_000);
  }

  private async boot(slot: Live | BlankBoot, initial: Extract<DaemonRequest, { kind: 'prepare' }> | undefined, timing: CompanionTiming, by = Infinity) {
    linkStage('boot');
    const { container, outbound } = this.deps;
    const { epoch, image, key } = slot;
    if (image !== container.images.engine) throw new Error('Image changed.');
    if (initial && (container.running || await container.inspect())) throw new Error('Unclaimed instance.');
    if (!initial && !container.running) throw new Error('Lost instance.');
    await this.bootFence(slot);
    const handler = outbound(slot.phase === 'blank' ? slot.engine : decodeEngine('turn' in slot ? slot.turn : slot.grant.turn));
    // The entrypoint may spawn immediately. Both routes must be installed
    // before start, with general Internet access still disabled.
    // Both registrations always target this object's handler. A late
    // completion cannot start a container or change its destination.
    await within(together(
      timing.measure('boot', 'intercept_http', () => container.interceptAllOutboundHttp(handler)),
      timing.measure('boot', 'intercept_https', () => container.interceptOutboundHttps('*', handler)),
    ), by === Infinity ? 5_000 : Math.min(5_000, by - this.deps.now()));
    await this.bootFence(slot);
    if (initial) {
      if (slot.phase === 'blank') slot.signal?.throwIfAborted();
      const instance = this.deps.instance ?? 'standard-1';
      timing.sync('boot', 'container_start', () => container.start({
        image, instance, enableInternet: false,
        env: { CHICKPEA_ENGINE_KEY: key, CHICKPEA_ENGINE_PREPARE: JSON.stringify(initial) }, labels: { epoch },
      }), typeof instance === 'string' ? instance : 'custom-4-2');
    }
    timing.started = true;
    if (!container.running) throw new Error('Lost instance.');
    const [, boot] = await together(
      timing.measure('boot', 'inactivity_timeout', () => {
        const timeout = container.setInactivityTimeout(slot.phase === 'blank' || 'grant' in slot ? ENGINE_TURN_MAX_MS + MARGIN_MS : 30_000);
        return by === Infinity ? timeout : within(timeout, by - this.deps.now());
      }),
      this.readiness(slot, timing, by),
    );
    return boot;
  }

  private async readiness(slot: Live | BlankBoot, timing: CompanionTiming, by: number) {
    const { container, now, wait } = this.deps;
    const { epoch, image, key } = slot;
    const end = Math.min(by, this.deps.until, now() + BOOT_MS);
    const ready = timing.start('boot', 'readiness');
    let probes = 0;
    let retry: ReturnType<EngineTiming['start']> | undefined;
    let retries = 0;
    while (now() < end && container.running) {
      const attempted = now();
      await this.bootFence(slot);
      const info = by === Infinity ? await container.inspect() : await within(container.inspect(), end - now());
      if (!info || info.labels.epoch !== epoch || (info.image && info.image !== image)) break;
      if (info.image) {
        await this.bootFence(slot);
        probes++;
        const reply = await this.post(key, {}, Math.min(end, now() + 1_000), slot.phase === 'blank' ? slot.signal : undefined);
        if (reply) {
          if (reply.ok || reply.error !== 'invalid' || !v.is(v.pipe(v.string(), v.uuid()), reply.boot) ||
              (slot.phase === 'active' && slot.boot !== reply.boot)) break;
          retry?.('ok', retries);
          ready('ok', probes);
          return reply.boot;
        }
      }
      retry ??= timing.start('boot', 'readiness_retry');
      retries++;
      // A slow probe already paid the retry interval.
      const pause = Math.min(end, attempted + 100) - now();
      if (pause > 0) await wait(pause);
    }
    retry?.('error', retries);
    ready('error', probes);
    throw new Error('Engine not ready.');
  }

  private async observe(slot: Live | BlankBoot, boot: string, message: DaemonRequest | Delivery, end: number, signal?: AbortSignal) {
    for (;;) {
      // command() just read and checked the active session, with no
      // intervening await. Pending receipts still need a fresh fence.
      const current = slot.phase === 'active' && (message.kind === 'command' || message.kind === 'claim')
        ? slot : await this.bootFence(slot);
      // Do not bake the speculative deadline into a request already in
      // flight when demand joins. Recheck the durable fence on every receipt.
      const limit = current.phase === 'blank' ? current.readyBy : current.phase === 'preparing' ? end : deadline(current);
      const reply = await this.post(slot.key, message, Math.min(end, limit, this.deps.until), signal);
      if (!reply?.ok || reply.boot !== boot || !v.is(pendingOperation, reply.reply)) return reply;
      message = { v: ENGINE_DAEMON_PROTOCOL, kind: 'observe', nonce: reply.reply.nonce };
    }
  }

  private async post(key: string, message: DaemonRequest | Delivery | Record<string, never>, end: number, signal?: AbortSignal) {
    const { container, now } = this.deps;
    const ms = end - now();
    if (ms <= 0 || !container.running) throw new Error('Engine not running.');
    const request = new Request('http://engine-daemon/link', {
      method: 'POST', headers: { 'content-type': 'application/json', [ENGINE_KEY_HEADER]: key, [EXIT_TIMING_HEADER]: '1' },
      body: 'body' in message ? message.body : JSON.stringify(message),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms),
    });
    const instance = this.instance;
    const response = await container.getTcpPort(ENGINE_DAEMON_PORT).fetch(request).catch(() => undefined);
    if (!response) return undefined;
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 401) throw new Error('Rejected daemon key.');
      return undefined;
    }
    // A terminal answer can cost six JSON bytes per UTF-16 unit.
    const progress = message.kind === 'claim' || message.kind === 'observe' ||
      (message.kind === 'command' && message.request.command.kind !== 'attach');
    const body = await readBoundedText(response, {
      maxBytes: 512 * 1024 + (progress ? 6 * MAX_ENGINE_ANSWER_LENGTH : 0),
      signal: request.signal, onOversize: () => new Error('Oversized daemon reply.'),
    });
    const reply = v.parse(daemonReply, JSON.parse(body));
    this.pageBoot = response.headers.get(PDF_PAGE_HEADER) === '1' ? reply.boot : undefined;
    if (response.headers.get(THREAD_HISTORY_HEADER) === '1') this.historyBoot = reply.boot;
    if (instance) instance.followUp = response.headers.get(FOLLOW_UP_HEADER) ?? '';
    if (instance && Number(response.headers.get(ENGINE_IMAGE_BYTES_HEADER)) >= MAX_ENGINE_IMAGE_BYTES) {
      instance.maxImageBytes = MAX_ENGINE_IMAGE_BYTES;
    }
    if (instance && Number(response.headers.get(CODEX_IMAGE_BYTES_HEADER)) >= MAX_ENGINE_IMAGE_BYTES) {
      instance.extendedImages = true;
    }
    const code = response.headers.get(REJECTED_TOOL_HEADER);
    return { ...reply, ...(code && /^-?\d{1,6}$/.test(code) && { rejectedTool: Number(code) }) };
  }

  private closing(slot: Extract<Slot, { epoch: string }>, stop?: Release['first']): Slot {
    const now = this.deps.now();
    const retrySince = 'retrySince' in slot ? slot.retrySince ?? now : now;
    const retryAt = now + (now - retrySince >= MARGIN_MS ? MARGIN_MS : RETRY_MS);
    if (slot.phase === 'closing' || (slot.phase === 'draining' && !stop)) return { ...slot, retryAt, retrySince };
    if ('turn' in slot) {
      const { epoch, claim, turn } = slot;
      return stop ? { phase: 'closing', epoch, claim, firstId: stop.submissionId, retryAt, retrySince,
        collectAt: collectionTime(this.deps, { expiresAt: stop.expiresAt, prior: claim.expiresAt }) }
        : { phase: 'draining', epoch, claim, turn, retryAt, retrySince };
    }
    const { submissionId, expiresAt } = slot.grant.first;
    return { phase: 'closing', epoch: slot.epoch, retryAt, retrySince, firstId: submissionId, claim: slot.claim,
      ...(slot.grant.attachBy && !slot.grant.consumer ? { spent: slot.grant.spent } : {}),
      // A nonterminal erase can beat cancellation to the daemon. Confirm
      // cleanup on retry without inventing a terminal release proof.
      ...(slot.grant.session === 'erased' && slot.grant.stopped ? { erased: {
        cleanup: cleanupDigest(slot.grant), ...observed(slot.grant),
      } } : slot.grant.report || slot.grant.listRejected ? {
        // Lost CLI. Keep the report without either proof that could acknowledge erase.
        erased: observed(slot.grant),
      } : {}),
      collectAt: collectionTime(this.deps, { expiresAt }) };
  }

  private async destroyForCleanup(epoch: string, call: Cleanup): Promise<EngineLinkResult> {
    await this.revoke(epoch, call);
    await this.destroy(epoch);
    return eraseReceipt(await this.deps.store.read(), call) ?? { ok: false, reason: 'lost', pendingCleanup: true };
  }

  private revoke(epoch?: string, cleanup?: Cleanup) {
    const finish = this.instance?.timing.start('close', 'revoke');
    return this.deps.store.change(record => {
      const { slot } = record;
      if (!('epoch' in slot)) return;
      if (epoch !== undefined && slot.epoch !== epoch) return;
      if (epoch === undefined && live(slot) && this.valid(slot)) return;
      record.slot = this.closing(slot);
      // Losing the daemon reply proves nothing. Only retirement after a
      // negative platform inspection can promote this exact cleanup receipt.
      if (cleanup && slot.phase === 'active' && record.slot.phase === 'closing' &&
          same(slot.grant.job, cleanup.request.job) &&
          (slot.grant.session === 'stopping' || (this.deps.store.installationId || slot.grant.version !== 1) && !cleanup.release) &&
          (!slot.grant.consumer || slot.grant.consumer === cleanup.consumer) &&
          (!cleanup.release || ownsGrant(cleanup.release, slot.grant))) {
        record.slot.pendingErase = { cleanup: cleanupDigest(slot.grant), ...observed(slot.grant),
          ...(cleanup.release ? { digest: eraseDigest(cleanup) } : {}) };
      }
      return slot.epoch;
    }).then(result => {
      if (result) { this.poll?.abort(); finish?.(); }
      return result;
    });
  }

  // The runner and Flue may both own a Stop. Fence before joining the
  // queue, then read the same confirmations as the consumer on retries.
  private async cancel(grant: EngineGrant): Promise<EngineLinkResult> {
    const { first, job, consumer, turn } = grant;
    const opened = [...new Set([first.submissionId, job.submissionId])];
    const send = (kind: 'stop' | 'erase', by?: number) => this.command({
      op: 'exchange', ...(grant.deploymentId ? { deploymentId: grant.deploymentId } : {}), ...(grant.installationId ? { installationId: grant.installationId } : {}), ...(consumer ? { consumer } : {}),
      ...(kind === 'erase' ? { release: { turn, first, opened } } : {}),
      request: { job, command: { kind } },
    }, this.deps.now(), false, undefined, undefined, undefined, by);
    return this.serial(async () => {
      // Only re-enter release on a terminal or erased slot. A live
      // cancellation would queue behind itself and never finish.
      const slot = await this.deps.store.read();
      if (slot.phase === 'closing' || slot.phase === 'retired' ||
          slot.phase === 'active' && slot.grant.session === 'erased') {
        return this.release({ op: 'release', turn, first, opened });
      }
      const { now } = this.deps;
      const by = now() + DAEMON_CLEANUP_MS;
      for (;;) {
        const stopped = await send('stop', by);
        if (!stopped.ok) return refuse('lost');
        const { kind } = readProgress(job, stopped.reply);
        if (kind === 'stopped') break;
        if (kind !== 'stopping' || now() + 250 >= by) return refuse('lost');
        await this.deps.wait(250);
      }
      const erased = await send('erase');
      if (!erased.ok || !erased.released) return refuse('lost');
      return consumer ? { ok: true, ...(erased.listRenewal ? { listRenewal: erased.listRenewal } : {}) }
        : { ok: true, spent: erased.spent!, ...(erased.report && { report: erased.report }), ...(erased.listRenewal && { listRenewal: erased.listRenewal }) };
    });
  }

  private async release({ deploymentId, first, opened, turn, unclaimedOnly, consumer, unattachedOnly, stop }: Release): Promise<EngineLinkResult> {
    const { store } = this.deps;
    if (!cleanupRoute(turn, first, store.installationId) || opened[0] !== first.submissionId) return refuse('no_grant');
    const timing = this.instance?.timing;
    const start = timing?.first === first.submissionId ? timing.now() : undefined;
    // Only orphaned requests lack a Flue recorder. Preserve the count through
    // destruction so a lost release reply can be retried by the same job.
    let spent: number | undefined;
    let orphan: ReturnType<typeof observations> | undefined;
    const epoch = await store.change(record => {
      spent = orphan = undefined;
      const { slot } = record;
      if (foreignDeployment(slot, deploymentId)) return undefined;
      if (slot.phase === 'absent') {
        if ('ownerMembershipId' in turn) return undefined;
        const { allowed, now, until } = this.deps;
        if (!allowed(turn) || first.expiresAt > now() + ENGINE_GRANT_MAX_MS) return undefined;
        if (now() < Math.min(until, first.expiresAt)) {
          record.slot = unclaimedOnly
            ? { phase: 'cold', turn: { turnJobId: turn.turnJobId }, unlaunched: true, collectAt: collectionTime(this.deps, 'unlaunched') }
            : { phase: 'retired', firstId: first.submissionId, collectAt: collectionTime(this.deps, first) };
        }
        return null;
      }
      // Compare and revoke in the same transaction as claim adoption. A late
      // discard has no authority over binding, active or terminal records.
      if (unclaimedOnly) {
        if (!('turn' in slot) || slot.turn.turnJobId !== turn.turnJobId ||
            slot.phase === 'cold' || slot.phase === 'draining') return null;
        record.slot = this.closing(slot);
        return slot.epoch;
      }
      if (slot.phase === 'closing' || slot.phase === 'retired') {
        if (slot.firstId !== first.submissionId) return undefined;
        const receipt = slot.erased;
        if (receipt?.deploymentId && ('ownerMembershipId' in turn ||
            turn.installation && turn.installation !== receipt.deploymentId ||
            turn.connection && turn.connection !== receipt.connection)) return undefined;
        const observer = receipt?.deploymentId ? { ...turn, installation: receipt.deploymentId, connection: receipt.connection! } : turn;
        spent = slot.spent;
        if (slot.erased && (slot.erased.observer
          ? slot.erased.observer === observerDigest(observer, first, opened.at(-1), consumer)
          : isOccurrenceRef(turn.turnJobId))) {
          spent = slot.erased.spent;
          orphan = observations(slot.erased);
        } else if (spent && !slot.erased?.observer && slot.erased?.cleanup === cleanupDigest({ job: first })) {
          orphan = observations(slot.erased);
        }
        return null;
      }
      if ('turn' in slot) {
        if (slot.turn.turnJobId !== turn.turnJobId || first.expiresAt > this.deps.now() + ENGINE_GRANT_MAX_MS) return undefined;
        if (slot.phase === 'cold') {
          record.slot = { phase: 'retired', firstId: first.submissionId,
            collectAt: collectionTime(this.deps, { expiresAt: first.expiresAt, prior: Math.min(slot.collectAt, this.deps.until) }) };
          return null;
        }
        record.slot = this.closing(slot, first);
        return slot.epoch;
      }
      if (unattachedOnly && slot.grant.consumer) return null;
      if (consumer && slot.grant.consumer && slot.grant.consumer !== consumer) return undefined;
      // The runner knows only launch one. An exact Stop for that turn
      // covers its successor too. A plain predecessor release never does.
      if (!ownsGrant({ turn, first, opened }, slot.grant) &&
          !(stop && !consumer && same(slot.grant.first, first) && cleanupTurn(slot.grant, turn))) return undefined;
      if ((stop || slot.grant.cancelAt) && slot.phase === 'active' && this.valid(slot) && slot.grant.session !== 'erased') {
        if (slot.grant.session === 'open') stopGrant(slot.grant);
        slot.grant.cancelAt ??= this.deps.now() + RETRY_MS;
        return slot.grant;
      }
      if (isOccurrenceRef(turn.turnJobId) || (slot.grant.report || slot.grant.listRejected) && slot.grant.session !== 'erased' &&
          slot.grant.consumer === consumer && slot.grant.job.submissionId === opened.at(-1)) {
        spent = slot.grant.spent;
        orphan = observations(slot.grant);
      } else if (slot.grant.attachBy && !slot.grant.consumer) spent = slot.grant.spent;
      record.slot = this.closing(slot);
      return slot.epoch;
    });
    if (epoch && typeof epoch !== 'string') {
      this.poll?.abort();
      return this.cancel(epoch);
    }
    if (epoch && start !== undefined) timing?.start('close', 'revoke', start)();
    if (epoch === undefined) return refuse('no_grant');
    // EngineStore synced the closing fence and retry alarm together. Losing
    // this first attempt to eviction is safe. The alarm owns bounded cleanup.
    if (epoch !== null) this.scheduleDestroy(epoch);
    return spent === undefined ? { ok: true } : { ok: true, spent, ...orphan };
  }

  private scheduleDestroy(epoch: string) {
    this.poll?.abort();
    const attempt = async () => {
      try { await this.serial(() => this.destroy(epoch)); }
      catch { /* The synced alarm owns retries, including failed reads. */ }
    };
    if (this.deps.defer) this.deps.defer(attempt);
    else void attempt();
  }

  private async close(epoch: string) {
    return await this.revoke(epoch) === epoch && this.destroy(epoch);
  }

  private async destroy(epoch: string) {
    const { store, container } = this.deps;
    const slot = await store.read();
    if ((slot.phase !== 'closing' && slot.phase !== 'draining') || slot.epoch !== epoch) return slot.phase === 'retired';
    this.verified = undefined;
    this.finishContinuation();
    delete this.joined;
    delete this.pending;
    const timing = this.instance?.epoch === epoch ? this.instance.timing : undefined;
    const finish = timing?.start('close', 'destroy');
    let destroyed = false;
    if (this.deps.now() >= slot.claim.expiresAt) {
      engineLog('warn', { ...linkSubmission(timing?.refs), event: 'chickpea.native_engine.destroy_past_claim_expiry' });
    }
    try {
      // A cleanup receipt needs an explicit destroy before the absence checks.
      const needsProof = slot.phase === 'closing' && slot.pendingErase;
      if (needsProof || container.running || await container.inspect()) {
        await container.destroy();
      }
      if (container.running) return false;
      // Inspection can still be stalled after a failed proof. Keep the
      // closing fence and retry by alarm until absence is confirmed.
      const info = store.installationId && needsProof
        ? await within(container.inspect(), 1_000) : await container.inspect();
      if (info !== null) return false;
      // Hosted owners cannot probe vacancy. Keep the closing fence and
      // retry alarm until the owner acknowledges this exact epoch.
      if (store.installationId && !slot.seatReturned && !await this.returnClaim(slot.claim, epoch)) return false;
      const outcome = await store.change(record => {
        if (record.slot.phase === 'draining' && record.slot.epoch === epoch) {
          record.slot = { phase: 'cold', turn: { turnJobId: record.slot.turn.turnJobId },
            collectAt: collectionTime(this.deps, 'cold') };
          return 'cold' as const;
        }
        if (record.slot.phase !== 'closing' || record.slot.epoch !== epoch) return false;
        const { firstId, collectAt, pendingErase, spent } = record.slot;
        const erased = pendingErase ?? record.slot.erased;
        record.slot = { phase: 'retired', firstId, collectAt, ...(erased ? { erased } : {}), ...(spent === undefined ? {} : { spent }) };
        return true;
      });
      destroyed = !!outcome;
      finish?.(destroyed ? 'ok' : 'error');
      // Keep the seat through a same-owner cold fallback. The new epoch
      // replaces it atomically even when another turn is waiting at cap.
      const transferring = outcome === 'cold' && slot.phase === 'draining' && [...this.demands].some(turn =>
        turn.turnJobId === slot.turn.turnJobId && engineOwnerId(turn.installation!, store.installationId) === slot.claim.owner);
      if (!store.installationId && destroyed && !transferring && !slot.seatReturned) await this.returnClaim(slot.claim, epoch);
      return destroyed;
    } catch {
      return false;
    } finally {
      finish?.('error');
      if (destroyed) {
        timing?.end();
        if (this.instance?.epoch === epoch) { this.instance = undefined; this.restoredRef = undefined; }
      }
    }
  }

  async releaseOverdue(slot: Slot) {
    // Only the synced non-spendable fence starts this clock. Never infer
    // revocation from a lease timeout or a failed physical inspection.
    // Return by epoch before waiting on a potentially stalled destroy.
    if ((slot.phase === 'closing' || slot.phase === 'draining') &&
        !slot.seatReturned && slot.retrySince !== undefined && this.deps.now() - slot.retrySince >= ENGINE_TURN_MAX_MS + MARGIN_MS &&
        await this.returnClaim(slot.claim, slot.epoch)) {
      const { epoch } = slot;
      engineLog('warn', { ...linkSubmission(this.timingRefs), event: 'chickpea.native_engine.turn_cleanup', reason: 'revoked_seat_expired' });
      await this.deps.store.change(({ slot }) => {
        if ((slot.phase === 'closing' || slot.phase === 'draining') && slot.epoch === epoch) slot.seatReturned = true;
      });
    }
  }

  async alarm() {
    const { store, container, now } = this.deps;
    if (await store.legacyCleanup(now() + RETRY_MS)) {
      if (container.running || await container.inspect()) await container.destroy();
      if (!container.running && await container.inspect() === null) await store.clear();
      return;
    }
    const slot = await store.read();
    if (slot.phase === 'absent') return;
    if (!container.running && (slot.phase === 'active' || slot.phase === 'parked')) {
      this.gone(slot.epoch, this.instance?.epoch === slot.epoch ? this.instance.timing.refs :
        new CompanionTiming(slot.phase === 'active' ? slot.grant.turn : slot.turn, randomUUID()).refs,
        slot.phase === 'parked' ? 'info' : 'warn');
    }
    if (slot.phase === 'retired' || slot.phase === 'cold') {
      if (now() >= slot.collectAt) await this.serial(async () => {
        const current = await store.read();
        if ((current.phase === 'retired' || current.phase === 'cold') && now() >= current.collectAt) await store.clear();
      });
      else await store.rearm();
      return;
    }
    if ((slot.phase === 'draining' || slot.phase === 'closing') && now() < slot.retryAt) return store.rearm();
    if (slot.phase === 'active' && slot.grant.cancelAt && this.valid(slot)) {
      await store.change(({ slot }) => {
        if (slot.phase === 'active' && slot.grant.cancelAt) slot.grant.cancelAt = now() + RETRY_MS;
      });
      const retry = await this.cancel(slot.grant);
      // A dead daemon cannot confirm process exit. Destroy the whole
      // instance after the retry. Its own alarm confirms physical absence.
      if (!retry.ok) await this.serial(() => this.close(slot.epoch));
      return;
    }
    const epoch = await this.revoke();
    await this.releaseOverdue(slot);
    if (epoch) await this.serial(() => this.destroy(epoch));
    else await store.rearm();
  }
}
