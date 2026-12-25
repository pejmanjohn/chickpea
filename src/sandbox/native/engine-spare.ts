import { linkStage } from './engine-link-log.ts';
import { installationScopeOfObjectName } from '../../config/installation-scope.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as v from 'valibot';
import { opaqueTurnRef } from '../../observability/runtime-latency.ts';
import { engineLog, submissionFields } from '../../observability/engine-log.ts';
import { constantTimeTextEqual } from '../../security/constant-time.ts';
import { isSandboxDisconnect } from '../reconnect.ts';
import { enginePlaceholder } from './daemon-protocol.ts';
import { engineOwnerId, engineSandboxId, isOccurrenceRef } from './engine-config.ts';
import { pageRefused, pageWithheld, within, type BlankBoot, type EngineDeps, type EngineState } from './engine-container.ts';
import {
  engineLinkCall, linkProjection, engineRecord, type EngineEgressCall, type EngineLinkCall, type EngineLinkResult, type EngineTurnRef, type Prepare,
} from './engine-contract.ts';
import { joinThinkingBudget, splitThinkingBudget } from './engine-link-budget.ts';
import { placeholder } from './engine-grant.ts';
import { binding, FULL, QUIET, RETRY, retryDelay, slotName, ticket, type Forward, type PoolAction, type PoolEngine, type PoolOwner, type Ticket, type Vacancy } from './engine-pool.ts';
import { MAX_ENGINE_IMAGE_BYTES, readProgress } from './practice-worker.ts';
import { engineId, decodeEngine, engineSpec, specs } from './engine-spec.ts';
import { KEY, type EngineStorage } from './engine-store.ts';
import { EngineTiming } from './engine-timing.ts';

const ROUTE = 'chickpea.engine.route';
const uuid = v.pipe(v.string(), v.uuid());
const prepareSchema = v.strictObject({ ...linkProjection.options[0].entries,
  turn: linkProjection.options[4].entries.turn });
const routeSchema = v.variant('kind', [
  v.strictObject({ kind: v.literal('pending'), prepare: prepareSchema }),
  v.strictObject({ kind: v.literal('remote'), prepare: prepareSchema, bound: binding, retireAt: v.exactOptional(v.number()) }),
  v.strictObject({ kind: v.literal('local'), readyBy: v.exactOptional(v.number()) }),
  v.strictObject({
    kind: v.literal('blank'), ticket,
    boot: v.strictObject({
      phase: v.literal('blank'), engine: engineId, epoch: uuid, image: v.string(), key: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
      placeholder: enginePlaceholder, readyBy: v.pipe(v.number(), v.safeInteger()),
    }),
    parkedAt: v.exactOptional(v.number()), droppingAt: v.exactOptional(v.number()),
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

function denyRoute(call: EngineLinkCall | undefined, reason: 'route' | 'relay') {
  if (call?.op === 'render') pageRefused(reason);
  return denied;
}

// Only the initial routing decision and blank operations serialize here.
// The initial pop is bounded. Stop bypasses a held poll and all turn commands.
export class SpareRouter {
  private tail = Promise.resolve();
  private route: Route | undefined;
  private verified?: string;
  private ageMs?: number;
  private failedProof = false;
  private recoveredRelay = false;
  private readonly cancel = new AbortController();
  constructor(private readonly io: Routing, private readonly deps: EngineDeps, private readonly state: EngineState) {}

  get submissionId() {
    return this.route && 'prepare' in this.route ? this.route.prepare.turn.flueSubmissionId : undefined;
  }

  private serial<T>(run: () => Promise<T>) {
    const result = this.tail.then(run);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  private async read() {
    if (!this.route) {
      const value = await this.io.storage.get(ROUTE);
      if (value !== undefined) {
        const route = v.parse(routeSchema, value);
        const { installationId } = this.deps.store;
        if (('prepare' in route && (route.prepare.installationId !== installationId ||
              !this.io.here(engineSandboxId(route.prepare.turn.turnJobId, installationId)))) ||
            ('bound' in route && (installationScopeOfObjectName(route.bound.ref)?.installationId !== installationId ||
              installationScopeOfObjectName(route.bound.ticket.owner)?.installationId !== installationId)) ||
            (route.kind === 'bound' && !this.io.here(slotName(route.bound.ticket))) ||
            (route.kind === 'blank' && (installationScopeOfObjectName(route.ticket.owner)?.installationId !== installationId ||
              !this.io.here(slotName(route.ticket))))) throw new Error('Wrong engine route.');
        this.route = route;
        this.recoveredRelay = this.route.kind === 'remote';
      }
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
    if (route?.kind === 'blank') {
      if (route.droppingAt === undefined) await this.deps.container.setInactivityTimeout(FULL);
      return;
    }
    return this.state.restoreInactivity();
  }

  spareAddress() { return this.route?.kind === 'bound' ? slotName(this.route.bound.ticket) : undefined; }

  fullSeat(epoch: string) { return this.route?.kind === 'bound' && this.route.bound.ticket.id === epoch; }

  allows(turn: EngineTurnRef) {
    return this.route?.kind === 'bound' && this.route.bound.ref === engineSandboxId(turn.turnJobId, this.deps.store.installationId) &&
      this.route.bound.ticket.owner === engineOwnerId(turn.installation!, this.deps.store.installationId) && this.route.bound.ticket.engine === decodeEngine(turn) &&
      this.route.bound.ticket.provider === specs[decodeEngine(turn)].provider;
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
    const ref = engineSandboxId(turn.turnJobId, this.deps.store.installationId);
    if (!turn.installation || !turn.connection || turn.installation !== prepare.deploymentId ||
        !this.io.here(ref) || !this.io.eligible(turn) || engine !== decodeEngine(turn)) return;
    if (!route) {
      if (now() >= Math.min(until, prepare.readyBy)) return;
      prepare.readyBy = Math.min(until, prepare.readyBy, now() + 15_000);
      await this.save({ kind: 'pending', prepare }, prepare.readyBy);
    }
    const timing = new EngineTiming();
    const finish = timing.start('boot', 'spare_bind');
    const owner = engineOwnerId(turn.installation, this.deps.store.installationId);
    linkStage('pop');
    const reply = await within(this.io.owner(owner).pop(owner, ref, engine, prepare.readyBy), 3000);
    const bound = reply === null ? null : v.parse(binding, reply);
    if (bound && (bound.ref !== ref || bound.ticket.owner !== owner || bound.ticket.engine !== engine || bound.ticket.provider !== specs[engine].provider ||
        bound.readyBy !== prepare.readyBy || bound.expiresAt !== bound.readyBy + FULL)) return;
    const next: Route = bound ? { kind: 'remote', prepare, bound } : { kind: 'local', readyBy: prepare.readyBy };
    // A cold fallback may start long after readyBy and outlive the first seat.
    await this.save(next, bound ? Math.max(until, bound.expiresAt) : prepare.readyBy);
    finish(bound ? 'ok' : 'refused');
    timing.start('boot', bound ? 'spare_hit' : 'spare_miss')();
    timing.flush('companion', { ...submissionFields(turn.flueSubmissionId), turnRef: opaqueTurnRef(turn.turnJobId)!, launchRef: randomUUID() });
    return next;
  }

  async link(raw: EngineLinkCall): Promise<EngineLinkResult> {
    const call = v.parse(engineLinkCall, raw);
    const { installationId } = this.deps.store;
    if (call.installationId !== installationId || installationId && (call.deploymentId ||
        'source' in call && call.source && call.source.installationId !== installationId)) return denyRoute(call, 'route');
    if (installationId) {
      const name = 'turn' in call ? engineSandboxId(call.turn.turnJobId, installationId) :
        call.op === 'render' ? call.job.hostId : call.request.job.hostId;
      if (!this.io.here(name) || call.op === 'claim' && call.request.job.hostId !== name ||
          call.op === 'release' && call.first.hostId !== name) return denyRoute(call, 'route');
    }
    if (call.op === 'prepare' && isOccurrenceRef(call.turn.turnJobId)) return denied;
    // A probe cannot select a route, pop a spare or start a cold prepare.
    // Forwarding can complete a previously committed binding at the spare.
    const route = call.op === 'render' || call.op === 'prepare' && call.probe ? await this.read() : await this.serial(() => this.choose(call));
    if (route?.kind === 'local' || (!route && call.op === 'render')) return this.state.link(call);
    if (route?.kind !== 'remote') return denyRoute(call, 'route');
    const { bound, prepare } = route;
    if (call.op === 'claim' && (call.turn.connection !== prepare.turn.connection ||
        call.turn.installation !== prepare.turn.installation || bound.ticket.provider !== specs[decodeEngine(call.turn)].provider)) return denied;
    const forward = (retry = false) => this.io.engine(slotName(bound.ticket)).spare({
      op: 'forward', pdfPage: true, history: true, followUp: true, media: true, maxImageBytes: MAX_ENGINE_IMAGE_BYTES, binding: bound, prepare,
      ...splitThinkingBudget(call),
      ...(engineSpec(bound.ticket.engine)?.pictures === 'extended' ? { codexMedia: true } : {}), ...(retry ? { retry: true } : {}),
    });
    let result: EngineLinkResult;
    // Main can replay through a reconstructed relay without the hop's
    // retry marker. Ask the daemon before resending any such tool output.
    try { result = await forward(this.recoveredRelay && call.op === 'exchange' && call.request.command.kind === 'result'); }
    catch (error) {
      // Retry this hop once from the stable turn object. Never repeat pop
      // or mint a different binding. Refusals and overload are final.
      if (call.op === 'render' || !isSandboxDisconnect(error)) throw error;
      await this.deps.wait(100);
      result = await forward(true);
    }
    if (result.ok && (result.installationId !== installationId ||
        'source' in call && call.source && (result.sourceVersion !== 1 || result.bindingDigest !== call.source.bindingDigest))) return denied;
    // Until a terminal acknowledgement a cold launch can outlive the
    // original seat. Discard alone never closes that possibility.
    const terminal = call.op === 'release' && !call.unclaimedOnly ? call.first :
      call.op === 'exchange' && result.ok && result.released ? call.release?.first : undefined;
    if (terminal && result.ok) await this.serial(async () => {
      if (this.route !== route || route.retireAt !== undefined) return;
      const retireAt = Math.max(bound.expiresAt, terminal.expiresAt + 60_000);
      // Shortening retention is best effort. The old alarm is already
      // durable and a confirmed erase must still reach the caller.
      await this.save({ ...route, retireAt }, retireAt).catch(() => {});
    });
    return result;
  }

  // A blank accepts no ordinary check, spend or report. The intercept can
  // ask separately for a local startup response. Zero never permits upload.
  startup(call: EngineEgressCall) {
    const route = this.route;
    return route?.kind === 'blank' && this.io.configured(route.ticket) && call.op === 'check' && this.deps.container.running &&
      this.deps.now() < route.boot.readyBy && constantTimeTextEqual(route.boot.placeholder, call.placeholder);
  }

  async spare(action: PoolAction | Forward | Vacancy): Promise<EngineLinkResult> {
    const { installationId } = this.deps.store;
    if (action.op === 'vacant') {
      if (action.installationId !== installationId) return denied;
      const { container, store } = this.deps;
      // The owner's independent probe can reach the durable fence even
      // while an earlier destroy blocks the alarm queue. Only physical
      // absence gets a positive vacancy reply.
      await this.state.releaseOverdue(await store.read());
      return !container.running && await container.inspect() === null ? ok : denied;
    }
    const slot = v.parse(ticket, action.op === 'forward' ? action.binding.ticket : action.ticket);
    if (installationScopeOfObjectName(slot.owner)?.installationId !== installationId || !this.io.here(slotName(slot))) {
      return action.op === 'forward' ? denyRoute(action.call, 'relay') : denied;
    }
    if (action.op === 'forward') {
      // Validation exceptions retain the input. Keep them off the relay RPC.
      const parsed = v.safeParse(engineLinkCall, joinThinkingBudget(action.call, action.maxThinkingTokens));
      if (!parsed.success || !v.is(prepareSchema, action.prepare) || parsed.output.installationId !== installationId || action.prepare.installationId !== installationId ||
          installationScopeOfObjectName(action.binding.ref)?.installationId !== installationId) return denyRoute(action.call, 'relay');
      const call = parsed.output;
      if (!slot.provider) {
        // A pre-cutover binding can reach only its existing grant or receipt.
        // Never adopt a blank or initiate a launch from an old prepare.
        const cleanup = call.op === 'release' || call.op === 'exchange' &&
          (call.request.command.kind === 'stop' || call.request.command.kind === 'erase');
        const route = await this.read();
        if (!cleanup || route?.kind !== 'bound' || !isDeepStrictEqual(route.bound, action.binding) ||
            !('ownerMembershipId' in action.prepare.turn) ||
            engineSandboxId(action.prepare.turn.turnJobId, installationId) !== route.bound.ref ||
            (call.op === 'release' ? call.first : call.request.job).hostId !== route.bound.ref ||
            (await this.deps.store.read()).phase === 'absent') return denied;
        return this.state.link(call);
      }
      if (!v.is(engineLinkCall, action.prepare)) return denyRoute(call, 'relay');
      if (call.op === 'render') {
        const route = await this.read();
        if (action.pdfPage !== true || action.retry || route?.kind !== 'bound' ||
            !isDeepStrictEqual(route.bound, action.binding)) return denyRoute(call, 'relay');
        return this.state.link(call);
      }
      if (!await this.serial(() => this.attach(action))) return denied;
      if ('turn' in call) {
        const turn = call.op === 'release' ? { installation: action.prepare.turn.installation!, ...call.turn } : call.turn;
        if (!this.allows(turn)) return denied;
      }
      if (action.retry && call.op === 'exchange' && call.request.command.kind === 'result') {
        // Ask the exact daemon before redelivering private tool output.
        const { job, command } = call.request;
        // The poll belongs to the same attached consumer as the result.
        const status = await this.state.link({ ...call, request: { job, command: { kind: 'poll' } } });
        if (!status.ok) return status;
        const progress = readProgress(job, status.reply);
        if (progress.kind !== 'read' || progress.seq !== command.seq) return status;
      }
      const result = await this.state.link(call);
      // An older relay passes claim replies through but rejects pictures on the way back.
      if (result.ok && !action.history) delete result.history;
      if (result.ok && !action.followUp) delete result.followUp;
      if (result.ok && (action.media !== true || (engineSpec(slot.engine)?.pictures === 'extended' && action.codexMedia !== true))) delete result.media;
      if (result.ok && result.pageBoot && (action.pdfPage !== true || !result.media)) {
        delete result.pageBoot;
        pageWithheld('relay', this.state.timingRefs);
      }
      if (result.ok && (!result.media || !action.maxImageBytes || action.maxImageBytes < MAX_ENGINE_IMAGE_BYTES)) {
        delete result.maxImageBytes;
      }
      return result;
    }
    if (action.op === 'drop') {
      if (await this.io.owner(slot.owner).inspectSlot(slot)) return denied;
      // A demand can interrupt a slow readiness probe or privilege proof.
      // This random slot is never refilled under the same name.
      // Also fence the gap between the filling check and the first save.
      if (!this.route || (this.route.kind === 'blank' && isDeepStrictEqual(this.route.ticket, slot))) this.cancel.abort();
    }
    return this.serial(async () => {
      const route = await this.read();
      if (route && (route.kind !== 'blank' || !isDeepStrictEqual(route.ticket, slot))) return denied;
      if (action.op === 'drop') return await this.destroy() ? ok : denied;
      if (!this.io.configured(slot)) return denied;
      if (route) {
        const proof = await this.prove(route);
        if (proof === true) return ok;
        if (proof === 'unreachable') return { ok: false, reason: 'unavailable' };
        if (route.proof && !this.verified) await this.io.owner(slot.owner).inspectSlot(slot, true);
        return denied;
      }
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
        await this.save({ ...blank, boot: { ...boot, readyBy }, proof, parkedAt: now() }, Math.min(readyBy, now() + 30_000));
        this.verified = slot.id;
        return ok;
      } catch {
        await this.destroy();
        return denied;
      }
    });
  }

  private async prove(route: Blank) {
    if (!route.proof || route.droppingAt !== undefined || this.cancel.signal.aborted) return false;
    const age = await this.state.probe(route.boot, route.proof);
    this.failedProof = typeof age !== 'number';
    if (age === undefined || this.cancel.signal.aborted) return false;
    if (age === 'unreachable') return age;
    this.ageMs = age;
    this.verified = route.ticket.id;
    return true;
  }

  private ready(route: Blank) {
    return !this.failedProof && route.droppingAt === undefined && !!route.proof && this.verified === route.ticket.id && this.deps.container.running &&
      this.deps.now() < Math.min(route.boot.readyBy, this.deps.until);
  }

  private async attach(action: Forward) {
    const bound = v.parse(binding, action.binding);
    const { ticket, ref, readyBy, expiresAt } = bound;
    const route = await this.read();
    // Eligibility now names the installed client only. The forwarded subject must still be the prepared Agent.
    if ((action.call.op === 'prepare' || action.call.op === 'claim') &&
        action.call.turn.agentId !== action.prepare.turn.agentId) return false;
    if (action.call.op === 'claim' && (action.call.turn.connection !== action.prepare.turn.connection ||
        action.call.turn.installation !== action.prepare.turn.installation || ticket.provider !== specs[ticket.engine].provider)) return false;
    if (route?.kind === 'bound') {
      if (!isDeepStrictEqual(route.bound, bound)) return false;
      // An expired, never-forwarded blank was destroyed and its seat
      // returned. A late command still belongs at this address.
      if ((await this.deps.store.read()).phase === 'absent') {
        const { turn } = v.parse(prepareSchema, action.prepare);
        if (!this.allows(turn) || !this.io.eligible(turn)) return false;
        await this.deps.store.change(record => {
          record.slot = { phase: 'cold', turn: { turnJobId: turn.turnJobId }, collectAt: this.deps.until };
        });
      }
      return true;
    }
    const prepare = v.parse(engineLinkCall, action.prepare);
    if (prepare.op !== 'prepare' || isOccurrenceRef(prepare.turn.turnJobId) || prepare.engine !== ticket.engine || decodeEngine(prepare.turn) !== ticket.engine ||
        engineOwnerId(prepare.turn.installation!, prepare.installationId) !== ticket.owner || engineSandboxId(prepare.turn.turnJobId, prepare.installationId) !== ref ||
        !this.io.eligible(prepare.turn) || route?.kind !== 'blank' || !isDeepStrictEqual(ticket, route.ticket)) return false;
    const actual = await this.io.owner(ticket.owner).inspectSlot(ticket);
    if (!isDeepStrictEqual(bound, actual)) return false;
    if (this.deps.now() >= expiresAt) return false;
    const { turn } = prepare;
    const { epoch, key, image, placeholder } = route.boot;
    const claim = { owner: ticket.owner, ref, expiresAt };
    const { installationId } = this.deps.store;
    const next: Route = { kind: 'bound', bound };
    const parked = (this.ready(route) || await this.prove(route) === true) && this.deps.now() < readyBy;
    const slot = parked ? { phase: 'parked', epoch, image, key, claim, turn, placeholder, readyBy, ...route.proof } :
      { phase: 'draining', epoch, claim, turn, retryAt: this.deps.now() + RETRY };
    await this.io.storage.transaction(async tx => {
      if (await tx.get(KEY) !== undefined) throw new Error('Already bound.');
      await tx.put(KEY, v.parse(engineRecord, { version: 2, slot, ...(installationId ? { installationId } : {}) }));
      await tx.put(ROUTE, next);
      await tx.setAlarm(parked ? readyBy : this.deps.now() + RETRY);
    });
    await this.io.storage.sync();
    this.route = next;
    this.parkedMetric(route, parked, turn.turnJobId, turn.flueSubmissionId);
    if (parked) this.state.attachBlank(epoch, turn);
    return true;
  }

  private parkedMetric(route: Blank, adopted: boolean, turnJobId = String(route.ticket.id), submissionId?: string) {
    if (route.droppingAt !== undefined) return;
    const reason = !route.proof ? 'fill_failed' : this.deps.now() >= route.boot.readyBy ? 'expired' :
      this.failedProof ? (this.verified ? 'proof_lost' : 'evicted') : 'owner_drop';
    const timing = new EngineTiming();
    if (adopted && this.ageMs !== undefined) timing.start('boot', 'spare_age')('ok', undefined, timing.now(), { ageMs: this.ageMs });
    else if (!adopted) timing.start('boot', 'spare_drop')('refused', undefined, timing.now(), { reason });
    timing.flush('companion', { ...submissionFields(submissionId), turnRef: opaqueTurnRef(turnJobId)!, launchRef: route.ticket.id });
    engineLog('info', { ...submissionFields(submissionId), event: 'chickpea.native_engine.spare_park', engine: route.ticket.engine,
      reason: adopted ? 'adopted' : reason,
      parkedMs: route.parkedAt === undefined ? null : Math.max(0, this.deps.now() - route.parkedAt) });
  }

  private async destroy(bound?: Forward['binding']) {
    const { store, container, now, until } = this.deps;
    const route = await this.read();
    if (route?.kind === 'blank') {
      const droppingAt = route.droppingAt ?? now();
      await this.save({ ...route, droppingAt }, now() + retryDelay(droppingAt, now()));
      this.parkedMetric(route, false);
    }
    try {
      if (container.running || await container.inspect()) await container.destroy();
      if (container.running || await container.inspect() !== null) throw new Error('Still present.');
    } catch {
      console.warn({ event: 'chickpea.native_engine.spare_cleanup', reason: 'destroy_unconfirmed' });
      return false;
    }
    if (bound) {
      await this.save({ kind: 'bound', bound }, until);
      await this.deps.owner(bound.ticket.owner).release(bound.ref, bound.ticket.id);
    } else {
      await store.clear();
      this.route = undefined;
    }
    return true;
  }

  async alarm() {
    let cancelling = false;
    await this.serial(async () => {
      const route = await this.read();
      const { now, until, store } = this.deps;
      if (route?.kind === 'blank') {
        await this.save(route, now() + retryDelay(route.droppingAt ?? now(), now()));
        const owner = this.io.owner(route.ticket.owner);
        // A lost heartbeat is inconclusive. Only a fresh positive proof
        // can bind, but a missed heartbeat need not restart a healthy CLI.
        const keep = this.io.configured(route.ticket) && (this.ready(route) || await this.prove(route) !== false);
        const status = await owner.inspectSlot(route.ticket, !keep);
        // A pop may already have won. Keep the drain path available for
        // that one turn, even if eviction has lost the in-memory proof.
        if (status && (typeof status === 'string' ? keep : now() < status.readyBy)) {
          const readyBy = typeof status === 'string' ? Math.min(until, now() + QUIET) : status.readyBy;
          await this.save({ ...route, boot: { ...route.boot, readyBy } }, Math.min(readyBy, now() + 30_000));
          return;
        }
        const bound = status && typeof status === 'object' ? status : undefined;
        if (!await this.destroy(bound) && bound && now() >= bound.expiresAt) {
          // Never forwarded. The full seat has expired and attach now
          // refuses it, even if release loses its acknowledgement.
          console.warn({ event: 'chickpea.native_engine.spare_cleanup', reason: 'blank_seat_expired' });
          await this.deps.owner(bound.ticket.owner).release(bound.ref, bound.ticket.id);
        }
        return;
      }
      if (route?.kind === 'pending' && now() >= route.prepare.readyBy) {
        // A lost pop cannot be recovered after the last possible seat
        // end. Keep the fence until then if configuration has changed.
        const { turn, engine, readyBy } = route.prepare;
        const end = Math.min(until, readyBy + FULL);
        if (now() >= end) {
          await store.clear();
          this.route = undefined;
          return;
        }
        if (!this.io.here(engineSandboxId(turn.turnJobId, this.deps.store.installationId)) || !this.io.eligible(turn) || engine !== decodeEngine(turn)) {
          return this.save(route, end);
        }
        await this.save(route, Math.min(end, now() + retryDelay(readyBy, now())));
        try { await this.choose(route.prepare); }
        catch { /* The durable alarm bounds retries even if the owner is down. */ }
        return;
      }
      if (route?.kind === 'bound' && (await store.read()).phase === 'absent') {
        if (now() < until) return this.save(route, until);
        await store.clear();
        this.route = undefined;
        return;
      }
      if (route?.kind === 'remote' || route?.kind === 'pending' ||
          (route?.kind === 'local' && (await store.read()).phase === 'absent')) {
        const expiry = route.kind === 'remote' ? route.retireAt ?? Math.max(until, route.bound.expiresAt) :
          route.kind === 'pending' ? route.prepare.readyBy : route.readyBy ?? until;
        if (now() < expiry) return this.save(route, expiry);
        await store.clear();
        this.route = undefined;
        return;
      }
      // A bound route is immutable through cancellation. Let forwarded
      // cleanup reach the engine queue while the alarm waits for the daemon.
      if (route?.kind === 'bound') {
        const slot = await store.read();
        if (slot.phase === 'active' && slot.grant.cancelAt) {
          cancelling = true;
          return;
        }
      }
      await this.state.alarm();
      if (route?.kind === 'bound' && (await store.read()).phase === 'absent') this.route = undefined;
    });
    if (cancelling) await this.state.alarm();
  }
}
