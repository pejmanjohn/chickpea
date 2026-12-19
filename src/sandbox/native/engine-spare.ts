import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as v from 'valibot';
import { opaqueTurnRef } from '../../observability/runtime-latency.ts';
import { constantTimeTextEqual } from '../../security/constant-time.ts';
import { enginePlaceholder } from './daemon-protocol.ts';
import { engineOwnerId, engineSandboxId } from './engine-config.ts';
import type { BlankBoot, EngineDeps, EngineState } from './engine-container.ts';
import {
  engineLinkCall, engineRecord, type EngineEgressCall, type EngineLinkCall, type EngineLinkResult, type EngineTurnRef, type Prepare,
} from './engine-contract.ts';
import { placeholder } from './engine-grant.ts';
import { binding, FULL, QUIET, RETRY, slotName, ticket, type Forward, type PoolAction, type PoolEngine, type PoolOwner, type Ticket, type Vacancy } from './engine-pool.ts';
import { engineId, selected } from './engine-spec.ts';
import { KEY, type EngineStorage } from './engine-store.ts';
import { EngineTiming } from './engine-timing.ts';

const ROUTE = 'chickpea.engine.route';
const uuid = v.pipe(v.string(), v.uuid());
const prepare = engineLinkCall.options[0];
const routeSchema = v.variant('kind', [
  v.strictObject({ kind: v.literal('pending'), prepare }),
  v.strictObject({ kind: v.literal('remote'), prepare, bound: binding }),
  v.strictObject({ kind: v.literal('local') }),
  v.strictObject({
    kind: v.literal('blank'), ticket,
    boot: v.strictObject({
      phase: v.literal('blank'), engine: engineId, epoch: uuid, image: v.string(), key: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
      placeholder: enginePlaceholder, readyBy: v.pipe(v.number(), v.safeInteger()),
    }),
    proof: v.exactOptional(v.strictObject({ boot: uuid, nonce: uuid })),
  }),
  v.strictObject({ kind: v.literal('bound'), bound: binding }),
]);
type Route = v.InferOutput<typeof routeSchema>;
type Blank = Extract<Route, { kind: 'blank' }>;
interface Routing {
  storage: EngineStorage;
  owner(name: string): PoolOwner;
  engine(name: string): PoolEngine;
  here(name: string): boolean;
  eligible(turn: EngineTurnRef): boolean;
  configured(ticket: Ticket): boolean;
}
const denied = { ok: false, reason: 'no_grant' } as const;
const ok = { ok: true } as const;

// Only the initial routing decision and blank operations serialize here.
// Never hold this queue across turn I/O. Stop must bypass a held poll.
export class SpareRouter {
  private tail = Promise.resolve();
  private route: Route | undefined;
  private verified?: string;
  private readonly cancel = new AbortController();
  constructor(private readonly io: Routing, private readonly deps: EngineDeps, private readonly state: EngineState) {}

  private serial<T>(run: () => Promise<T>) {
    const result = this.tail.then(run);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  private async read() {
    if (!this.route) {
      const value = await this.io.storage.get(ROUTE);
      if (value !== undefined) this.route = v.parse(routeSchema, value);
    }
    return this.route;
  }

  private async save(route: Route, alarm: number) {
    await this.io.storage.transaction(async tx => {
      await tx.put(ROUTE, route);
      await tx.setAlarm(alarm);
    });
    await this.io.storage.sync();
    this.route = route;
  }

  async restore() {
    const route = await this.read();
    if (route?.kind === 'blank') return this.deps.container.setInactivityTimeout(FULL);
    return this.state.restoreInactivity();
  }

  fullSeat(epoch: string) { return this.route?.kind === 'bound' && this.route.bound.ticket.id === epoch; }

  allows(turn: EngineTurnRef) {
    return this.route?.kind === 'bound' && this.route.bound.ref === engineSandboxId(turn.turnJobId) &&
      this.route.bound.ticket.owner === engineOwnerId(turn.ownerMembershipId) && this.route.bound.ticket.engine === selected(turn);
  }

  private async choose(call: EngineLinkCall) {
    const route = await this.read();
    if (route && route.kind !== 'pending') return route;
    if (!route && (call.op !== 'prepare' || (await this.deps.store.read()).phase !== 'absent')) {
      return this.route = { kind: 'local' } as const;
    }
    const prepare = route?.prepare ?? (call as Prepare);
    const { turn, engine } = prepare;
    const { now, until } = this.deps;
    const ref = engineSandboxId(turn.turnJobId);
    if (!this.io.here(ref) || !this.io.eligible(turn) || engine !== selected(turn)) return;
    if (!route) {
      if (now() >= Math.min(until, prepare.readyBy)) return;
      prepare.readyBy = Math.min(until, prepare.readyBy, now() + 15_000);
      await this.save({ kind: 'pending', prepare }, prepare.readyBy);
    }
    const timing = new EngineTiming();
    const finish = timing.start('boot', 'spare_bind');
    const owner = engineOwnerId(turn.ownerMembershipId);
    const bound = await this.io.owner(owner).pop(owner, ref, engine, prepare.readyBy);
    const next: Route = bound ? { kind: 'remote', prepare, bound } : { kind: 'local' };
    await this.save(next, Math.max(until, bound?.expiresAt ?? 0));
    finish(bound ? 'ok' : 'refused');
    timing.start('boot', bound ? 'spare_hit' : 'spare_miss')();
    timing.flush('companion', { turnRef: opaqueTurnRef(turn.turnJobId)!, launchRef: randomUUID() });
    return next;
  }

  async link(raw: EngineLinkCall): Promise<EngineLinkResult> {
    const call = v.parse(engineLinkCall, raw);
    // A probe cannot select a route, pop a spare or start a cold prepare.
    // Forwarding can complete a previously committed binding at the spare.
    const route = call.op === 'prepare' && call.probe ? await this.read() : await this.serial(() => this.choose(call));
    if (route?.kind === 'local') return this.state.link(call);
    if (route?.kind !== 'remote') return denied;
    const { bound, prepare } = route;
    return this.io.engine(slotName(bound.ticket)).spare({ op: 'forward', binding: bound, prepare, call });
  }

  // A blank accepts no ordinary check, spend or report. The intercept can
  // ask separately for a local startup response. Zero never permits upload.
  startup(call: EngineEgressCall) {
    const route = this.route;
    return route?.kind === 'blank' && call.op === 'check' && this.deps.container.running &&
      this.deps.now() < route.boot.readyBy && constantTimeTextEqual(route.boot.placeholder, call.placeholder);
  }

  async spare(action: PoolAction | Forward | Vacancy): Promise<EngineLinkResult> {
    if (action.op === 'vacant') {
      const { container } = this.deps;
      return !container.running && await container.inspect() === null ? ok : denied;
    }
    const slot = v.parse(ticket, action.op === 'forward' ? action.binding.ticket : action.ticket);
    if (!this.io.here(slotName(slot))) return denied;
    if (action.op === 'forward') {
      if (!await this.serial(() => this.attach(action))) return denied;
      const call = v.parse(engineLinkCall, action.call);
      if ('turn' in call && !this.allows(call.turn)) return denied;
      return this.state.link(call);
    }
    if (action.op === 'drop') {
      if (await this.io.owner(slot.owner).inspectSlot(slot)) return denied;
      // A demand can interrupt a slow readiness probe or privilege proof.
      // This random slot is never refilled under the same name.
      if (this.route?.kind === 'blank' && isDeepStrictEqual(this.route.ticket, slot)) this.cancel.abort();
    }
    return this.serial(async () => {
      const route = await this.read();
      if (route && (route.kind !== 'blank' || !isDeepStrictEqual(route.ticket, slot))) return denied;
      if (action.op === 'drop') return await this.destroy() ? ok : denied;
      if (!this.io.configured(slot)) return denied;
      if (route) return this.ready(route) ? ok : denied;
      if (action.op !== 'fill' || await this.io.owner(slot.owner).inspectSlot(slot) !== 'filling') return denied;
      const { container, now, until } = this.deps;
      const image = container.images.engine;
      if (now() >= until || !image || !/@sha256:[a-f0-9]{64}$/.test(image)) return denied;
      const boot: BlankBoot = {
        phase: 'blank', epoch: slot.id, image, engine: slot.engine, key: randomBytes(32).toString('hex'),
        placeholder: placeholder({ engine: slot.engine }), readyBy: Math.min(until, now() + 45_000),
      };
      const blank: Blank = { kind: 'blank', ticket: slot, boot };
      await this.save(blank, boot.readyBy);
      try {
        const { signal } = this.cancel;
        signal.throwIfAborted();
        const cancelled = Promise.withResolvers<never>();
        signal.addEventListener('abort', () => cancelled.reject(signal.reason), { once: true });
        const proof = await Promise.race([this.state.warm({ ...boot, signal }), cancelled.promise]);
        const readyBy = Math.min(until, now() + QUIET);
        await this.save({ ...blank, boot: { ...boot, readyBy }, proof }, Math.min(readyBy, now() + 30_000));
        this.verified = slot.id;
        return ok;
      } catch {
        await this.destroy();
        return denied;
      }
    });
  }

  private ready(route: Blank) {
    return !!route.proof && this.verified === route.ticket.id && this.deps.container.running &&
      this.deps.now() < Math.min(route.boot.readyBy, this.deps.until);
  }

  private async attach(action: Forward) {
    const bound = v.parse(binding, action.binding);
    const { ticket, ref, readyBy, expiresAt } = bound;
    const route = await this.read();
    if (route?.kind === 'bound') return isDeepStrictEqual(route.bound, bound);
    const prepare = v.parse(engineLinkCall, action.prepare);
    if (prepare.op !== 'prepare' || prepare.engine !== ticket.engine || selected(prepare.turn) !== ticket.engine ||
        engineOwnerId(prepare.turn.ownerMembershipId) !== ticket.owner || engineSandboxId(prepare.turn.turnJobId) !== ref ||
        !this.io.eligible(prepare.turn) || route?.kind !== 'blank' || !isDeepStrictEqual(ticket, route.ticket)) return false;
    const actual = await this.io.owner(ticket.owner).inspectSlot(ticket);
    if (!isDeepStrictEqual(bound, actual)) return false;
    const { turn } = prepare;
    const { epoch, key, image, placeholder } = route.boot;
    const claim = { owner: ticket.owner, ref, expiresAt };
    const next: Route = { kind: 'bound', bound };
    const parked = this.ready(route) && this.deps.now() < readyBy;
    const slot = parked ? { phase: 'parked', epoch, image, key, claim, turn, placeholder, readyBy, ...route.proof } :
      { phase: 'draining', epoch, claim, turn, retryAt: this.deps.now() + RETRY };
    await this.io.storage.transaction(async tx => {
      if (await tx.get(KEY) !== undefined) throw new Error('Already bound.');
      await tx.put(KEY, v.parse(engineRecord, { version: 2, slot }));
      await tx.put(ROUTE, next);
      await tx.setAlarm(parked ? readyBy : this.deps.now() + RETRY);
    });
    await this.io.storage.sync();
    this.route = next;
    if (parked) this.state.attachBlank(epoch, turn);
    return true;
  }

  private async destroy() {
    const { store, container, now } = this.deps;
    await this.io.storage.transaction(tx => tx.setAlarm(now() + RETRY));
    await this.io.storage.sync();
    if (container.running || await container.inspect()) await container.destroy();
    if (container.running || await container.inspect() !== null) return false;
    await store.clear();
    this.route = undefined;
    return true;
  }

  alarm() {
    return this.serial(async () => {
      const route = await this.read();
      const { now, until, store } = this.deps;
      if (route?.kind === 'blank') {
        await this.save(route, now() + RETRY);
        const owner = this.io.owner(route.ticket.owner);
        const healthy = this.ready(route) && this.io.configured(route.ticket);
        const status = await owner.inspectSlot(route.ticket, !healthy);
        // A pop may already have won. Keep the drain path available for
        // that one turn, even if eviction has lost the in-memory proof.
        if (status && (typeof status === 'string' ? healthy : now() < status.readyBy)) {
          const readyBy = typeof status === 'string' ? Math.min(until, now() + QUIET) : status.readyBy;
          await this.save({ ...route, boot: { ...route.boot, readyBy } }, Math.min(readyBy, now() + 30_000));
          return;
        }
        if (await this.destroy() && status && typeof status === 'object') {
          await this.deps.owner(route.ticket.owner).release(status.ref, route.ticket.id);
        }
        return;
      }
      if (route?.kind === 'remote' || route?.kind === 'pending' ||
          (route?.kind === 'local' && (await store.read()).phase === 'absent')) {
        const expiry = route.kind === 'remote' ? Math.max(until, route.bound.expiresAt) :
          route.kind === 'pending' ? route.prepare.readyBy : until;
        if (now() < expiry) return this.save(route, expiry);
        await store.clear();
        this.route = undefined;
        return;
      }
      await this.state.alarm();
      if (route?.kind === 'bound' && (await store.read()).phase === 'absent') this.route = undefined;
    });
  }
}
