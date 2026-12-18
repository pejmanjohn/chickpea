import * as v from 'valibot';

import { constantTimeTextEqual } from '../../security/constant-time.ts';
import type { SandboxPolicyStorage } from '../cloudflare-policy.ts';
import {
  daemonReply, ENGINE_DAEMON_PORT, ENGINE_DAEMON_PROTOCOL, ENGINE_KEY_HEADER, ENGINE_TURN_MAX_MS, enginePlaceholder,
  restoredCalls, restoredFileCheck,
  type DaemonError, type DaemonReply, type DaemonRequest,
} from './daemon-protocol.ts';
import { linkRequest } from './practice-worker.ts';

/**
 * The Sandbox object's side of a native engine: one daemon in the container,
 * and at most one grant, which lets one turn's CLI reach the model host.
 * Permits, spends and launches are counted here because the container must
 * not be able to raise any of them. Each operation reads the record and
 * writes it back with no other await in between, which the object's input
 * gate makes atomic.
 */

const ENGINE_RECORD_KEY = 'chickpea.sandbox.engine.v1';
const ENGINE_PROCESS_ID = 'chickpea-engine';
/** Fixed and without arguments, so the SDK's process log holds no content and no fixture flag. */
const ENGINE_DAEMON_COMMAND = 'node /opt/chickpea/engine/daemon.mjs';
const ENGINE_KEY_ENV = 'CHICKPEA_ENGINE_KEY';
export { ENGINE_TURN_MAX_MS };
/** A grant's life from its turn's first launch. The slack lets the last stop and usage report land. */
export const ENGINE_GRANT_MAX_MS = ENGINE_TURN_MAX_MS + 5_000;
const MAX_TURN_MODEL_REQUESTS = 32;
const MAX_TURN_LAUNCHES = 3;
const POLL_HOLD_MS = 2_000;
const DAEMON_TIMEOUT_MS = 8_000;
const DAEMON_READY = { mode: 'http', path: '/health', status: 200, timeout: 15_000, interval: 100 } as const;
const DAEMON_LINK_URL = 'http://engine-daemon/link';

const text = v.pipe(v.string(), v.nonEmpty());
const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const job = linkRequest.entries.job;

const turnRef = v.strictObject({
  turnJobId: text, instanceId: text, flueSubmissionId: text, agentId: text, ownerMembershipId: text,
  /** The model id the Messages body must name. */
  apiModel: text,
});

const report = v.strictObject({
  /** The permit that let the request through. */
  seq: v.pipe(count, v.minValue(1)),
  responseId: v.pipe(v.string(), v.maxLength(128)),
  state: v.picklist(['started', 'final']),
  usage: v.strictObject({ input: count, output: count, cacheRead: count, cacheWrite: count }),
});

const engineLinkCall = v.variant('op', [
  v.strictObject({ op: v.literal('prepare') }),
  v.strictObject({
    op: v.literal('start'), turn: turnRef,
    request: v.pipe(linkRequest, v.check(({ command }) => command.kind === 'start')),
    /** The link submission id of the launch this one replaces, in the same turn. */
    replaces: v.exactOptional(job.entries.submissionId),
    restore: v.exactOptional(restoredCalls),
    restoredFileCheck: v.exactOptional(restoredFileCheck),
  }),
  v.strictObject({
    op: v.literal('exchange'),
    request: v.pipe(linkRequest, v.check(({ command }) => command.kind !== 'start')),
  }),
  v.strictObject({ op: v.literal('release'), linkSubmissionId: job.entries.submissionId }),
]);

const engineEgressCall = v.variant('op', [
  v.strictObject({ op: v.literal('check'), placeholder: v.string() }),
  v.strictObject({ op: v.literal('spend'), placeholder: v.string(), model: v.string() }),
  v.strictObject({ op: v.literal('report'), placeholder: v.string(), report }),
]);

const grant = v.strictObject({
  turn: turnRef, job, placeholder: enginePlaceholder,
  /** Set by the turn's first launch. A replacement copies it. */
  expiresAt: count,
  launches: v.pipe(count, v.minValue(1), v.maxValue(MAX_TURN_LAUNCHES)),
  /** This launch's highest permit seq. A list would let a replayed permit count twice. */
  permittedSeq: count,
  /** `permittedSeq` at this launch's last spend. A spend needs a newer permit, so unspent permits never add up. */
  spentSeq: count,
  /** The turn's Messages requests, over all its launches. */
  spent: count,
  /** This launch's newest usage report. The coordinator reads each one before it permits the next request. */
  report: v.exactOptional(report),
});

const engineRecord = v.strictObject({
  role: v.literal('engine'),
  daemon: v.exactOptional(v.strictObject({ boot: text, key: text })),
  grant: v.exactOptional(grant),
});

export type EngineTurnRef = v.InferOutput<typeof turnRef>;
export type EngineReport = v.InferOutput<typeof report>;
export type EngineLinkCall = v.InferOutput<typeof engineLinkCall>;
export type EngineEgressCall = v.InferOutput<typeof engineEgressCall>;
type EngineGrant = v.InferOutput<typeof grant>;
type EngineRecord = v.InferOutput<typeof engineRecord>;
type EngineDaemon = NonNullable<EngineRecord['daemon']>;
type EngineJob = EngineGrant['job'];

export type EngineLinkRefusal = 'role_conflict' | 'busy' | 'no_grant' | 'expired' | 'lost' | 'unavailable' | 'launch_limit';
export type EngineLinkResult =
  | { ok: true; reply?: unknown; spent?: number; report?: EngineReport }
  | { ok: false; reason: EngineLinkRefusal };
export type EngineEgressResult = { allow: true; seq: number } | { allow: false };

/** The Sandbox SDK calls the state needs, as the SDK shapes them. */
export interface EngineContainer {
  running(): boolean;
  fetch(request: Request, port: number): Promise<Response>;
  startProcess(command: string, options: { processId: string; env: Record<string, string> }): Promise<{
    waitForPort(port: number, options: typeof DAEMON_READY): Promise<void>;
  }>;
  killProcess(processId: string): Promise<void>;
}

export interface EngineSandboxDeps {
  /** Whether this deployment runs native engines at all. */
  enabled(): boolean;
  storage: SandboxPolicyStorage;
  /** `SandboxPolicyState.claimEngineHost`. False for an object that ever opened a workspace turn. */
  claimHost(): Promise<boolean>;
  container: EngineContainer;
  now(): number;
  randomBytes(length: number): Uint8Array;
}

const DAEMON_REFUSALS: Record<DaemonError, EngineLinkRefusal> = {
  busy: 'busy', foreign: 'lost', invalid: 'unavailable', internal: 'unavailable',
};
const DENY: EngineEgressResult = { allow: false };

const refuse = (reason: EngineLinkRefusal): EngineLinkResult => ({ ok: false, reason });
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

function sameJob(a: EngineJob, b: EngineJob) {
  return a.hostId === b.hostId && a.harness === b.harness && a.model === b.model && a.fundingId === b.fundingId &&
    a.instanceId === b.instanceId && a.submissionId === b.submissionId && a.expiresAt === b.expiresAt;
}

const TURN_FIELDS = Object.keys(turnRef.entries) as (keyof EngineTurnRef)[];
const sameTurn = (a: EngineTurnRef, b: EngineTurnRef) => TURN_FIELDS.every((field) => a[field] === b[field]);

export class EngineSandboxState {
  private preparing: Promise<EngineLinkResult> | undefined;

  constructor(private readonly deps: EngineSandboxDeps) {}

  async link(raw: EngineLinkCall): Promise<EngineLinkResult> {
    if (!this.deps.enabled()) return refuse('unavailable');
    const parsed = v.safeParse(engineLinkCall, raw);
    if (!parsed.success) return refuse('unavailable');
    const call = parsed.output;
    try {
      switch (call.op) {
        case 'prepare':
          // The container holds one daemon, so concurrent callers share one run.
          return await (this.preparing ??= this.prepare().finally(() => { this.preparing = undefined; }));
        case 'start': return await this.start(call);
        case 'exchange': return await this.exchange(call.request);
        case 'release': return await this.release(call.linkSubmissionId);
        default: {
          const _exhaustive: never = call;
          return _exhaustive;
        }
      }
    } catch (error) {
      console.warn(JSON.stringify({
        component: 'engine_host', event: 'link_failed', op: call.op, error: error instanceof Error ? error.name : 'unknown',
      }));
      return refuse('unavailable');
    }
  }

  async egress(raw: EngineEgressCall): Promise<EngineEgressResult> {
    if (!this.deps.enabled()) return DENY;
    const parsed = v.safeParse(engineEgressCall, raw);
    if (!parsed.success) return DENY;
    const call = parsed.output;
    const record = await this.read();
    const held = record?.grant;
    if (!record || !held || this.deps.now() >= held.expiresAt || !constantTimeTextEqual(call.placeholder, held.placeholder)) {
      return DENY;
    }
    switch (call.op) {
      case 'check':
        return { allow: true, seq: held.permittedSeq };
      case 'spend':
        if (call.model !== held.turn.apiModel || held.permittedSeq <= held.spentSeq || held.spent >= MAX_TURN_MODEL_REQUESTS) {
          return DENY;
        }
        await this.write({ ...record, grant: { ...held, spentSeq: held.permittedSeq, spent: held.spent + 1 } });
        return { allow: true, seq: held.permittedSeq };
      case 'report':
        if (held.spentSeq === 0 || call.report.seq > held.permittedSeq) return DENY;
        await this.write({ ...record, grant: { ...held, report: call.report } });
        return { allow: true, seq: call.report.seq };
      default: {
        const _exhaustive: never = call;
        return _exhaustive;
      }
    }
  }

  private async prepare(): Promise<EngineLinkResult> {
    const { container } = this.deps;
    if (!(await this.deps.claimHost())) return refuse('role_conflict');
    const known = (await this.read())?.daemon;
    if (known && container.running() && await this.probe(known.key) === known.boot) return { ok: true };
    // Read again, because a start may have written a grant while the probe waited.
    const live = (await this.read())?.grant;
    // A daemon is never replaced inside a turn, because its session would die with it.
    if (live && this.deps.now() < live.expiresAt) return refuse('busy');
    // Without a daemon on record no start writes a grant while this one is replaced, so the last write loses nothing.
    await this.write({ role: 'engine' });
    if (container.running()) await container.killProcess(ENGINE_PROCESS_ID).catch(() => {});
    const key = hex(this.deps.randomBytes(32));
    const daemon = await container.startProcess(ENGINE_DAEMON_COMMAND, { processId: ENGINE_PROCESS_ID, env: { [ENGINE_KEY_ENV]: key } });
    await daemon.waitForPort(ENGINE_DAEMON_PORT, DAEMON_READY);
    const boot = await this.probe(key);
    if (boot === undefined) return refuse('unavailable');
    await this.write({ role: 'engine', daemon: { boot, key } });
    return { ok: true };
  }

  private async start(call: Extract<EngineLinkCall, { op: 'start' }>): Promise<EngineLinkResult> {
    const { turn, request, replaces, restore, restoredFileCheck: fileCheck } = call;
    if (fileCheck && (!replaces || !restore?.length)) return refuse('unavailable');
    const record = await this.read();
    if (!record?.daemon) return refuse('unavailable');
    const now = this.deps.now();
    const held = record.grant;
    const live = held !== undefined && now < held.expiresAt;
    const opening = () => ({
      job: request.job, placeholder: 'sk-ant-oat01-cpe-' + hex(this.deps.randomBytes(16)), permittedSeq: 0, spentSeq: 0,
    });
    let granted: EngineGrant;
    if (held?.job.submissionId === request.job.submissionId) {
      if (!sameJob(held.job, request.job)) return refuse('no_grant');
      // A repeated start keeps its grant, because the daemon repeats the session it has and ignores a new launch.
      granted = held;
    } else if (replaces === undefined) {
      if (live) return refuse('busy');
      granted = { ...opening(), turn, expiresAt: Math.min(request.job.expiresAt, now + ENGINE_GRANT_MAX_MS), launches: 1, spent: 0 };
    } else {
      // A replacement continues its turn's grant and never opens one, or a turn could outlive its expiry and its counts.
      if (!held || held.job.submissionId !== replaces || !sameTurn(held.turn, turn) || request.job.expiresAt > held.job.expiresAt) {
        return refuse(live ? 'busy' : 'no_grant');
      }
      if (held.launches >= MAX_TURN_LAUNCHES) return refuse('launch_limit');
      // The replaced launch's report is left behind, because this launch's permit numbers start again.
      granted = { ...opening(), turn: held.turn, expiresAt: held.expiresAt, launches: held.launches + 1, spent: held.spent };
    }
    if (now >= granted.expiresAt) return refuse('expired');
    if (granted !== held) await this.write({ ...record, grant: granted });
    return this.forward(record.daemon, {
      v: ENGINE_DAEMON_PROTOCOL, kind: 'start', request,
      // What the turn has left, for the CLI's own cap. The daemon takes no launch of zero, and the spend count decides each request.
      launch: {
        placeholder: granted.placeholder, maxModelRequests: Math.max(1, MAX_TURN_MODEL_REQUESTS - granted.spent),
        // A replacement must wait for the previous launch to be erased.
        ...(replaces !== undefined || restore ? { restore: restore ?? [] } : {}),
        ...(fileCheck ? { fileCheck } : {}),
      },
    });
  }

  private async exchange(request: Extract<EngineLinkCall, { op: 'exchange' }>['request']): Promise<EngineLinkResult> {
    const record = await this.read();
    const held = record?.grant;
    if (!record?.daemon || !held || !sameJob(held.job, request.job)) return refuse('no_grant');
    if (this.deps.now() >= held.expiresAt) return refuse('expired');
    const { command } = request;
    // Stored before the daemon sees it, or the CLI's request could arrive first. A replay is forwarded and opens nothing.
    if (command.kind === 'permit' && command.seq > held.permittedSeq) {
      await this.write({ ...record, grant: { ...held, permittedSeq: command.seq } });
    }
    return this.forward(record.daemon, {
      v: ENGINE_DAEMON_PROTOCOL, kind: 'command', holdMs: command.kind === 'poll' ? POLL_HOLD_MS : 0, request,
    });
  }

  private async release(linkSubmissionId: string): Promise<EngineLinkResult> {
    const record = await this.read();
    if (record?.grant?.job.submissionId === linkSubmissionId) {
      await this.write({ role: 'engine', ...(record.daemon ? { daemon: record.daemon } : {}) });
    }
    return { ok: true };
  }

  private async forward(daemon: EngineDaemon, message: DaemonRequest): Promise<EngineLinkResult> {
    // A fetch to a stopped container starts a new one, with no daemon in it.
    if (!this.deps.container.running()) return refuse('lost');
    const reply = await this.post(daemon.key, message);
    if (reply?.boot !== daemon.boot) return refuse('lost');
    if (!reply.ok) return refuse(DAEMON_REFUSALS[reply.error]);
    const current = (await this.read())?.grant;
    if (current?.job.submissionId !== message.request.job.submissionId) return refuse('no_grant');
    return { ok: true, reply: reply.reply, spent: current.spent, ...(current.report ? { report: current.report } : {}) };
  }

  /** The boot of the daemon that accepts `key`. A link request it cannot parse costs it nothing and proves the key. */
  private async probe(key: string): Promise<string | undefined> {
    const reply = await this.post(key, {});
    return reply?.ok === false && reply.error === 'invalid' ? reply.boot : undefined;
  }

  private async post(key: string, message: DaemonRequest | Record<string, never>): Promise<DaemonReply | undefined> {
    try {
      const response = await this.deps.container.fetch(new Request(DAEMON_LINK_URL, {
        method: 'POST', headers: { 'content-type': 'application/json', [ENGINE_KEY_HEADER]: key },
        body: JSON.stringify(message), signal: AbortSignal.timeout(DAEMON_TIMEOUT_MS),
      }), ENGINE_DAEMON_PORT);
      if (response.status !== 200) {
        await response.body?.cancel();
        return undefined;
      }
      const reply = v.safeParse(daemonReply, await response.json());
      return reply.success ? reply.output : undefined;
    } catch {
      return undefined;
    }
  }

  private async read(): Promise<EngineRecord | undefined> {
    const stored = await this.deps.storage.get<unknown>(ENGINE_RECORD_KEY);
    if (stored === undefined) return undefined;
    const record = v.safeParse(engineRecord, stored);
    // A record this build cannot read still marks the object, with no daemon and no grant.
    return record.success ? record.output : { role: 'engine' };
  }

  private write(record: EngineRecord): Promise<void> {
    return this.deps.storage.put(ENGINE_RECORD_KEY, record);
  }
}
