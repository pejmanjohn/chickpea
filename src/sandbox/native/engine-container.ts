import { randomBytes, randomUUID } from 'node:crypto';
import type { Fetcher } from '@cloudflare/workers-types';
import * as v from 'valibot';
import { opaqueTurnRef } from '../../observability/runtime-latency.ts';
import { EngineTiming, emitDaemonTiming, type TimingRefs } from './engine-timing.ts';
import { readBoundedText } from '../../http/bounded-body.ts';
import { daemonReply, ENGINE_DAEMON_PORT, ENGINE_DAEMON_PROTOCOL, ENGINE_KEY_HEADER, ENGINE_TURN_MAX_MS, type DaemonRequest } from './daemon-protocol.ts';
import {
  engineEgressCall, engineLinkCall, type EngineEgressCall, type EngineEgressResult, type EngineLinkCall,
  type EngineLinkRefusal, type EngineLinkResult, type EngineTurnRef, type Live, type OwnerRpc, type Slot, type Start,
} from './engine-contract.ts';
import { authorizeEgress, ENGINE_GRANT_MAX_MS, launchGrant, matchesRoute, same, startMessage } from './engine-grant.ts';
import { engineOwnerId } from './engine-config.ts';
import { deadline, EngineStore } from './engine-store.ts';
import { readProgress } from './practice-worker.ts';

export interface EngineContainer {
  readonly running: boolean;
  readonly images: Readonly<Record<string, string>>;
  start(options: { image: string; instance: 'standard-1'; enableInternet: false;
    env: { CHICKPEA_ENGINE_KEY: string }; labels: { epoch: string } }): void;
  inspect(): Promise<{ image: string; labels: Record<string, string> } | null>;
  interceptAllOutboundHttp(handler: Fetcher): Promise<void>;
  interceptOutboundHttps(host: '*', handler: Fetcher): Promise<void>;
  getTcpPort(port: 4319): { fetch(request: Request): Promise<Response> };
  setInactivityTimeout(ms: number): Promise<void>;
  destroy(): Promise<void>;
}

export interface EngineDeps {
  owner(id: string): OwnerRpc;
  cap(): number;
  container: EngineContainer;
  store: EngineStore;
  outbound(): Fetcher;
  allowed(turn: EngineTurnRef): boolean;
  until: number;
  now(): number;
  wait(ms: number): Promise<void>;
  defer?(task: () => Promise<void>): void;
}

type Release = Extract<EngineLinkCall, { op: 'release' }>;
type Command = Exclude<EngineLinkCall, Release>;
const refuse = (reason: EngineLinkRefusal): EngineLinkResult => ({ ok: false, reason });
const deny = { allow: false } as const;
const live = (slot: Slot): slot is Live => slot.phase === 'active' || slot.phase === 'starting';
const RETRY_MS = 5_000;
// Twelve retry intervals after spend authority ends. An abandoned owner
// claim and a retired turn both have a bounded storage lifetime.
const MARGIN_MS = 12 * RETRY_MS;

class CompanionTiming extends EngineTiming {
  readonly refs: TimingRefs;
  daemon?: number[];

  constructor(turn: EngineTurnRef, first: string) {
    super();
    this.refs = { turnRef: opaqueTurnRef(turn.turnJobId)!, launchRef: first };
  }

  end() {
    if (this.daemon) emitDaemonTiming(this.refs, this.daemon);
    delete this.daemon;
    this.flush('companion', this.refs);
  }
}

export class EngineState {
  private trace: { epoch: string; timing: CompanionTiming } | undefined;
  private tail = Promise.resolve();
  private verified: string | undefined;

  constructor(private readonly deps: EngineDeps) {}

  private serial<T>(run: () => Promise<T>) {
    const result = this.tail.then(run);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  private valid(slot: Live) {
    const { now, until, allowed } = this.deps;
    return now() < Math.min(until, deadline(slot)) && allowed(slot.grant.turn) &&
      matchesRoute(slot.grant.turn, slot.grant.job);
  }

  private async current(epoch: string) {
    const slot = await this.deps.store.read();
    if (!live(slot) || slot.epoch !== epoch || !this.valid(slot)) throw new Error('Reservation ended.');
    return slot;
  }

  async link(raw: EngineLinkCall): Promise<EngineLinkResult> {
    let opening: CompanionTiming | undefined;
    let admitted: ReturnType<EngineTiming['start']> | undefined;
    try {
      const call = v.parse(engineLinkCall, raw);
      if (call.op === 'release') return await this.release(call);
      const { store, now, until, allowed } = this.deps;
      const { job } = call.request;
      if (call.op === 'start' && !call.replaces && this.trace?.timing.refs.launchRef !== job.submissionId) {
        opening = new CompanionTiming(call.turn, job.submissionId);
        admitted = opening.start('link', 'admission');
      }
      if (now() >= until || now() >= job.expiresAt) return refuse('expired');
      if (job.generation !== 1 || job.expiresAt > now() + ENGINE_GRANT_MAX_MS ||
          Buffer.byteLength(JSON.stringify(call)) > 4 * 1024 * 1024) return refuse('unavailable');
      if (call.op === 'start' && (!allowed(call.turn) || !matchesRoute(call.turn, job))) return refuse('no_grant');
      const slot = await store.read();
      if (slot.phase === 'retired') {
        opening = undefined; // A replay must not emit a second trace for the completed turn.
        return refuse('no_grant');
      }
      if (slot.phase === 'closing' || (call.op === 'start' && live(slot) && now() < deadline(slot) &&
        (!same(slot.grant.turn, call.turn) || (!call.replaces && !same(slot.grant.job, job))))) return refuse('busy');
      return await this.serial(() => {
        admitted?.();
        const timing = opening;
        opening = undefined;
        return this.command(call, timing);
      });
    } catch {
      admitted?.('error');
      return refuse('unavailable');
    } finally {
      if (opening) {
        admitted?.('refused');
        opening.end();
      }
    }
  }

  get timingRefs() { return this.trace?.timing.refs; }

  async egress(raw: EngineEgressCall): Promise<EngineEgressResult> {
    const { store, container } = this.deps;
    try {
      const call = v.parse(engineEgressCall, raw);
      const decide = (slot: Slot) => {
        if (slot.phase !== 'active' || this.verified !== slot.epoch || !container.running || !this.valid(slot)) return deny;
        return authorizeEgress(slot.grant, call);
      };
      if (call.op === 'check') return decide(await store.read());
      const spend = call.op === 'spend' ? this.trace?.timing.start('provider', 'spend_commit') : undefined;
      const result = await store.change(({ slot }) => decide(slot)).catch(error => {
        spend?.('error');
        throw error;
      });
      spend?.(result.allow ? 'ok' : 'refused');
      if (!result.allow) return deny;
      const slot = await store.read();
      return slot.phase === 'active' && slot.epoch === this.verified && container.running && this.valid(slot) &&
        slot.grant.session === 'open' && slot.grant.placeholder === call.placeholder ? result : deny;
    } catch {
      return deny;
    }
  }

  private async reserve(call: Start, timing: CompanionTiming) {
    const { store, container, now, until } = this.deps;
    const image = container.images.engine;
    if (!image || !/@sha256:[a-f0-9]{64}$/.test(image)) return refuse('unavailable');
    const key = randomBytes(32).toString('hex');
    const epoch = randomUUID();
    const expiresAt = Math.min(call.request.job.expiresAt, until, now() + ENGINE_TURN_MAX_MS);
    const grant = launchGrant(call, key, expiresAt);
    if (typeof grant === 'string') return refuse(grant);
    const owner = engineOwnerId(call.turn.ownerMembershipId);
    const ref = grant.first.hostId;
    const cap = this.deps.cap();
    return timing.measure('boot', 'reserve', async () => {
      // A disconnected stub is unusable. Retry on a fresh stub with the
      // identical name and end, including after a lost committed reply.
      const take = () => this.deps.owner(owner).claim(ref, expiresAt + MARGIN_MS, cap);
      const held = await take().catch(take);
      if (!held.ok) return held;
      grant.expiresAt = Math.min(expiresAt, held.expiresAt - MARGIN_MS);
      const slot: Live = {
        phase: 'starting', epoch, image, key, grant, readyBy: now() + 15_000,
        claim: { owner, ref, expiresAt: held.expiresAt },
      };
      const reserved = await store.change(record => {
        if (record.slot.phase !== 'absent' || !this.valid(slot)) return refuse('no_grant');
        record.slot = slot;
        return slot;
      });
      // A cancellation may have beaten the claim reply. No boot was issued.
      if ('ok' in reserved && !container.running && await container.inspect() === null) await this.returnClaim(slot.claim);
      return reserved;
    }, value => 'ok' in value);
  }

  private async returnClaim({ owner, ref }: Live['claim']) {
    try {
      await this.deps.owner(owner).release(ref);
    } catch {
      // Expiry in the owner is the backstop, including eviction here.
      console.warn({ event: 'chickpea.native_engine.release_unconfirmed' });
    }
  }

  private async command(call: Command, opening?: CompanionTiming): Promise<EngineLinkResult> {
    const { store, container, now } = this.deps;
    let slot = await store.read();
    if (slot.phase === 'closing') return refuse('busy');
    if (slot.phase === 'retired') return refuse('no_grant');
    if (live(slot) && !this.valid(slot)) {
      const expired = same(slot.grant.job, call.request.job);
      if (!await this.close(slot.epoch)) return refuse('busy');
      return refuse(expired ? 'expired' : 'no_grant');
    }
    let fresh = false;
    if (!live(slot)) {
      if (call.op !== 'start' || call.replaces) return refuse('no_grant');
      const timing = opening ?? new CompanionTiming(call.turn, call.request.job.submissionId);
      const reserved = await this.reserve(call, timing).catch(error => { timing.end(); throw error; });
      if ('ok' in reserved) { timing.end(); return reserved; }
      this.trace = { epoch: reserved.epoch, timing };
      slot = reserved;
      fresh = true;
    }
    const { epoch } = slot;
    if (this.trace?.epoch !== epoch) {
      this.trace = { epoch, timing: new CompanionTiming(slot.grant.turn, slot.grant.first.submissionId) };
    }
    const { timing } = this.trace;
    try {
      if (this.verified !== epoch) await this.boot(slot, fresh, timing);
      const active = await this.current(epoch);
      if (active.phase !== 'active' || !container.running) throw new Error('Lost daemon.');
      const { job, command } = call.request;
      const grant = call.op === 'start' ? launchGrant(call, active.key, active.grant.expiresAt, active.grant) : active.grant;
      if (typeof grant === 'string') return refuse(grant);
      if (!same(job, grant.job)) return refuse('no_grant');
      const message: DaemonRequest = call.op === 'start' ? startMessage(call, grant) : {
        v: ENGINE_DAEMON_PROTOCOL, kind: 'command', holdMs: command.kind === 'poll' ? 2_000 : 0, request: call.request,
      };
      if (grant !== active.grant || command.kind === 'permit' || command.kind === 'stop' || command.kind === 'erase') {
        await store.change(({ slot }) => {
          if (slot.phase !== 'active' || slot.epoch !== epoch || !this.valid(slot)) throw new Error('Lost grant.');
          if (grant !== active.grant) slot.grant = grant;
          if (command.kind === 'permit') slot.grant.permittedSeq = Math.max(slot.grant.permittedSeq, command.seq);
          if ((command.kind === 'stop' || command.kind === 'erase') && slot.grant.session === 'open') slot.grant.session = 'stopping';
        });
      }
      await this.current(epoch);
      const reply = await timing.measure('link', `daemon_${command.kind}`,
        () => this.post(active.key, message, Math.min(deadline(active), this.deps.until, now() + 8_000)),
        response => !response?.ok);
      if (!reply?.ok || reply.boot !== active.boot) throw new Error('Lost session.');
      const progress = readProgress(job, reply.reply);
      if (progress.kind === 'answer' || progress.kind === 'stopped' || progress.kind === 'erased') {
        if (reply.timing) timing.daemon = reply.timing;
        // Close the latch before returning the last spend count the coordinator can account for.
        await store.change(({ slot }) => {
          if (slot.phase !== 'active' || slot.epoch !== epoch || !same(slot.grant.job, job)) throw new Error('Lost session.');
          if (progress.kind === 'erased') slot.grant.session = 'erased';
          else if (slot.grant.session === 'open') slot.grant.session = 'stopping';
        });
      }
      const current = await this.current(epoch);
      if (!container.running || !same(current.grant.job, job)) throw new Error('Lost session.');
      const { spent, report } = current.grant;
      return { ok: true, reply: reply.reply, spent, ...(report ? { report } : {}) };
    } catch {
      await this.close(epoch);
      return refuse('lost');
    }
  }

  private async boot(slot: Live, fresh: boolean, timing: CompanionTiming) {
    const { container, store, outbound, now, wait } = this.deps;
    const { epoch, image, key } = slot;
    if (image !== container.images.engine) throw new Error('Image changed.');
    if (fresh) {
      if (container.running || await container.inspect()) throw new Error('Unclaimed instance.');
      await this.current(epoch);
      timing.sync('boot', 'container_start', () => container.start({
        image, instance: 'standard-1', enableInternet: false, env: { CHICKPEA_ENGINE_KEY: key }, labels: { epoch },
      }));
    }
    if (!container.running) throw new Error('Lost instance.');
    await timing.measure('boot', 'inactivity_timeout', () => container.setInactivityTimeout(300_000));
    const handler = outbound();
    await this.current(epoch);
    await timing.measure('boot', 'intercept_http', () => container.interceptAllOutboundHttp(handler));
    await this.current(epoch);
    await timing.measure('boot', 'intercept_https', () => container.interceptOutboundHttps('*', handler));
    const end = Math.min(deadline(slot), this.deps.until, now() + 15_000);
    const ready = timing.start('boot', 'readiness');
    let probes = 0;
    while (now() < end && container.running) {
      await this.current(epoch);
      const info = await container.inspect();
      if (!info || info.labels.epoch !== epoch || (info.image && info.image !== image)) break;
      if (info.image) {
        await this.current(epoch);
        probes++;
        const reply = await this.post(key, {}, Math.min(end, now() + 1_000));
        if (reply) {
          if (reply.ok || reply.error !== 'invalid' || !v.is(v.pipe(v.string(), v.uuid()), reply.boot) ||
              (slot.phase === 'active' && slot.boot !== reply.boot)) break;
          ready('ok', probes);
          await timing.measure('boot', 'active_commit', () => store.change(record => {
            if (!live(record.slot) || record.slot.epoch !== epoch || !this.valid(record.slot)) throw new Error('Lost startup.');
            record.slot = { phase: 'active', epoch, key, image, boot: reply.boot, grant: record.slot.grant, claim: record.slot.claim };
          }));
          this.verified = epoch;
          return;
        }
      }
      await wait(100);
    }
    ready('error', probes);
    throw new Error('Engine not ready.');
  }

  private async post(key: string, message: DaemonRequest | Record<string, never>, end: number) {
    const { container, now } = this.deps;
    const ms = end - now();
    if (ms <= 0 || !container.running) throw new Error('Engine not running.');
    const request = new Request('http://engine-daemon/link', {
      method: 'POST', headers: { 'content-type': 'application/json', [ENGINE_KEY_HEADER]: key },
      body: JSON.stringify(message), signal: AbortSignal.timeout(ms),
    });
    const response = await container.getTcpPort(ENGINE_DAEMON_PORT).fetch(request).catch(() => undefined);
    if (!response) return undefined;
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 401) throw new Error('Rejected daemon key.');
      return undefined;
    }
    const body = await readBoundedText(response, {
      maxBytes: 512 * 1024, signal: request.signal, onOversize: () => new Error('Oversized daemon reply.'),
    });
    return v.parse(daemonReply, JSON.parse(body));
  }

  private closing(slot: Extract<Slot, { phase: 'starting' | 'active' | 'closing' }>): Slot {
    const retryAt = this.deps.now() + RETRY_MS;
    if (slot.phase === 'closing') return { ...slot, retryAt };
    const { submissionId, expiresAt } = slot.grant.first;
    return { phase: 'closing', epoch: slot.epoch, retryAt, firstId: submissionId, claim: slot.claim, collectAt: expiresAt + MARGIN_MS };
  }

  private revoke(epoch?: string) {
    const finish = this.trace?.timing.start('close', 'revoke');
    return this.deps.store.change(record => {
      const { slot } = record;
      if (slot.phase === 'absent' || slot.phase === 'retired') return;
      if (epoch !== undefined && slot.epoch !== epoch) return;
      if (epoch === undefined && live(slot) && this.valid(slot)) return;
      record.slot = this.closing(slot);
      return slot.epoch;
    }).then(result => {
      if (result) finish?.();
      return result;
    });
  }

  private async release({ first, opened, turn }: Release): Promise<EngineLinkResult> {
    const { store } = this.deps;
    if (!matchesRoute(turn, first) || opened[0] !== first.submissionId) return refuse('no_grant');
    const timing = this.trace?.timing;
    const finish = timing?.refs.launchRef === first.submissionId ? timing.start('close', 'revoke') : undefined;
    const epoch = await store.change(record => {
      const { slot } = record;
      if (slot.phase === 'absent') {
        const { allowed, now, until } = this.deps;
        if (!allowed(turn) || first.expiresAt > now() + ENGINE_GRANT_MAX_MS) return undefined;
        if (now() < Math.min(until, first.expiresAt)) {
          record.slot = { phase: 'retired', firstId: first.submissionId, collectAt: first.expiresAt + MARGIN_MS };
        }
        return null;
      }
      if (slot.phase === 'closing' || slot.phase === 'retired') return slot.firstId === first.submissionId ? null : undefined;
      if (!same(slot.grant.turn, turn) || !same(slot.grant.first, first) || !opened.includes(slot.grant.job.submissionId)) return undefined;
      record.slot = this.closing(slot);
      return slot.epoch;
    });
    finish?.(epoch === undefined ? 'refused' : 'ok');
    if (epoch === undefined) return refuse('no_grant');
    // EngineStore synced the closing fence and retry alarm together. Losing
    // this first attempt to eviction is safe. Only destroy can free the slot.
    if (epoch !== null) {
      const attempt = async () => { await this.serial(() => this.destroy(epoch)); };
      if (this.deps.defer) this.deps.defer(attempt);
      else void attempt().catch(() => {}); // The alarm owns retries.
    }
    return { ok: true };
  }

  private async close(epoch: string) {
    return await this.revoke(epoch) === epoch && this.destroy(epoch);
  }

  private async destroy(epoch: string) {
    const { store, container } = this.deps;
    const slot = await store.read();
    if (slot.phase !== 'closing' || slot.epoch !== epoch) return slot.phase === 'retired';
    this.verified = undefined;
    const timing = this.trace?.epoch === epoch ? this.trace.timing : undefined;
    const finish = timing?.start('close', 'destroy');
    if (this.deps.now() >= slot.claim.expiresAt) {
      console.warn({ event: 'chickpea.native_engine.destroy_past_claim_expiry' });
    }
    try {
      if (container.running || await container.inspect()) await container.destroy();
      if (container.running || await container.inspect() !== null) return false;
      const destroyed = await store.change(record => {
        if (record.slot.phase !== 'closing' || record.slot.epoch !== epoch) return false;
        const { firstId, collectAt } = record.slot;
        record.slot = { phase: 'retired', firstId, collectAt };
        return true;
      });
      finish?.(destroyed ? 'ok' : 'error');
      if (destroyed) await this.returnClaim(slot.claim);
      return destroyed;
    } catch {
      return false;
    } finally {
      finish?.('error');
      timing?.end();
      if (this.trace?.epoch === epoch) this.trace = undefined;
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
    if (slot.phase === 'retired') {
      if (now() >= slot.collectAt) await store.clear();
      else await store.rearm();
      return;
    }
    if (slot.phase === 'closing' && now() < slot.retryAt) return store.rearm();
    const epoch = await this.revoke();
    if (epoch) await this.serial(() => this.destroy(epoch));
    else await store.rearm();
  }
}
