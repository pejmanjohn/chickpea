import '../../observability/flue-console.ts';
import { submissionFields } from '../../observability/engine-log.ts';
import { companionCall, companionFailure, linkReference, linkStage, traceCompanionLink } from './engine-link-log.ts';
import { collectPicture, deniedPicture, sendPicture } from './engine-policies.ts';
import type { PictureCall, PictureReply, PictureRpc } from './picture-contract.ts';
import { verifyRejection, verifySource } from '../../config/engine-transport-keys.ts';
import { installationScopeOfObjectName, scopeInstallationEnv } from '../../config/installation-scope.ts';
import type { DurableObjectId, Fetcher } from '@cloudflare/workers-types';
import { DurableObject, type DurableObjectState, WorkerEntrypoint } from 'cloudflare:workers';
import { companionRoutes, decodeEngine, specs } from './engine-spec.ts';
import { joinThinkingBudget } from './engine-link-budget.ts';
import { SpareRouter } from './engine-spare.ts';
import type { Forward, PoolAction, PoolEngine, PoolOwner, Vacancy } from './engine-pool.ts';
import type { EngineId } from './engine-driver.ts';
import { engineInstance, engineOwnerCap, engineSandboxId, engineUntil } from './engine-config.ts';
import { EngineState, pageRefused, type EngineContainer, type EngineDeps } from './engine-container.ts';
import type { EngineEgressCall, EngineLinkCall, EngineTurnRef, EngineRpc, OwnerRpc } from './engine-contract.ts';
import { outboundSink, recordOutbound } from './outbound-log.ts';
import { engineModelOutbound } from './engine-outbound.ts';
import { companionInstallation, EngineStore, type EngineStorage } from './engine-store.ts';

export { EngineOwner } from './engine-owner.ts';

// A build definition keeps the lane's runtime binding inventory unchanged.
declare const CHICKPEA_ENGINE_INSTANCE: string | undefined;

interface CompanionEnv {
  CHICKPEA_ENGINE_INSTANCE?: string;
  ENGINE_OWNER: { getByName(name: string): OwnerRpc & PoolOwner };
  CHICKPEA_ENGINE_OWNER_CAP?: string;
  ENGINE: {
    getByName(name: string): PoolEngine;
    idFromName(name: string): DurableObjectId;
    idFromString(id: string): DurableObjectId;
    get(id: DurableObjectId): EngineRpc;
  };
  CHICKPEA_ENGINE_UNTIL: string;
  CHICKPEA_NATIVE_ENGINES: string;
  CHICKPEA_TENANCY: string;
  CHICKPEA_ENGINE_TRANSPORT_KEY?: string;
}

interface EngineContext extends DurableObjectState {
  waitUntil(promise: Promise<unknown>): void;
  container: EngineContainer;
  storage: DurableObjectState['storage'] & EngineStorage;
  exports: { EngineOutbound(options: { props: { containerId: string; engine: EngineId; installationId?: string } }): Fetcher };
}

export class NativeEngine extends DurableObject<CompanionEnv> implements EngineRpc, PictureRpc {
  readonly #installationId: string | undefined;
  readonly #turnRef: string | undefined;
  readonly #router?: SpareRouter;
  readonly #state?: EngineState;
  readonly #unnamedStorage?: EngineStorage;
  readonly #pictures?: { storage: EngineStorage; here(name: string): boolean };

  constructor(ctx: EngineContext, env: CompanionEnv) {
    super(ctx, env);
    try {
      const containerId = ctx.id.toString();
      this.#turnRef = linkReference(containerId);
      const installationId = this.#installationId = env.CHICKPEA_TENANCY === 'installation'
        ? companionInstallation(ctx, env.ENGINE) : undefined;
      const routes = env.CHICKPEA_TENANCY === 'standalone' || installationId ? companionRoutes(env.CHICKPEA_NATIVE_ENGINES) : [];
      const here = (name: string) => env.ENGINE.idFromName(name).toString() === containerId;
      if (!installationId && installationScopeOfObjectName(ctx.id.name)) throw new Error('Wrong engine address.');
      if (!ctx.id.name && env.CHICKPEA_TENANCY === 'standalone') this.#unnamedStorage = ctx.storage;
      if (ctx.id.name?.startsWith('picture/v1/')) {
        this.#pictures = { storage: ctx.storage, here };
        return;
      }
      const configured = ({ engine, provider }: { engine: EngineId; provider?: string; owner: string }) => {
        return provider === specs[engine].provider && routes.some(route => route.engine === engine);
      };
      const eligible = (turn: EngineTurnRef) => !!turn.installation && (!installationId || turn.installation === installationId) &&
        routes.some(({ engine }) => engine === decodeEngine(turn) &&
          specs[engine].pattern.test(specs[engine].provider + turn.apiModel));
      const deps: EngineDeps = {
        instance: engineInstance(env.CHICKPEA_ENGINE_INSTANCE ??
          (typeof CHICKPEA_ENGINE_INSTANCE === 'undefined' ? undefined : CHICKPEA_ENGINE_INSTANCE)),
        owner: name => env.ENGINE_OWNER.getByName(name),
        cap: () => engineOwnerCap(env.CHICKPEA_ENGINE_OWNER_CAP),
        store: new EngineStore(ctx.storage, installationId), container: ctx.container,
        containerId,
        outbound: engine => ctx.exports.EngineOutbound({ props: { containerId, engine, ...(installationId ? { installationId } : {}) } }),
        until: engineUntil(env.CHICKPEA_ENGINE_UNTIL), now: Date.now,
        defer: task => ctx.waitUntil(companionCall(task)),
        wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
        allowed: turn => eligible(turn) && (here(engineSandboxId(turn.turnJobId, installationId)) || !!this.#router?.allows(turn)),
        spareAddress: () => this.#router?.spareAddress(),
        fullSeat: epoch => !!this.#router?.fullSeat(epoch),
      };
      this.#state = new EngineState(deps);
      if (!installationId && env.ENGINE?.getByName) this.#router = new SpareRouter({
        storage: ctx.storage, here, configured, eligible, engine: name => env.ENGINE.getByName(name),
        owner: name => env.ENGINE_OWNER.getByName(name),
      }, deps, this.#state);
      if (ctx.container?.running) {
        // The gate must still fail and reset the object on a failed restore.
        const restore = ctx.blockConcurrencyWhile(() => companionCall(() => this.#router?.restore() ?? this.#state!.restoreInactivity()));
        void Promise.resolve(restore).catch(() => { /* The gate already rejected. */ });
      }
    } catch (error) { throw companionFailure(error); }
  }

  async picture(call: PictureCall): Promise<PictureReply> {
    if (arguments.length !== 1 || !this.#pictures) return deniedPicture;
    const { storage, here } = this.#pictures;
    return companionCall(() => sendPicture(this.env, storage, here, call));
  }

  #transport(installationId: string) {
    return scopeInstallationEnv({
      CHICKPEA_TENANCY: this.env.CHICKPEA_TENANCY,
      CHICKPEA_ENGINE_TRANSPORT_KEY: this.env.CHICKPEA_ENGINE_TRANSPORT_KEY,
    }, { installationId });
  }

  #verified(call: EngineLinkCall) {
    const installationId = this.#installationId;
    if (!installationId) return !('source' in call) ||
      this.env.CHICKPEA_TENANCY === 'standalone' && verifySource(this.env, call.source);
    if (call.installationId !== installationId || call.op === 'prepare') return false;
    // Like the claim, a visual payload must name this installation at both boundaries.
    const command = call.op === 'exchange' ? call.request?.command : undefined;
    if ((call.op === 'render' || command?.kind === 'result' && command.images) && call.deploymentId !== installationId) return false;
    if (command?.kind === 'permit' && command.followUp !== undefined) return false;
    if (!('source' in call)) return true;
    // Reject a crossed source before schema validation hashes its binding.
    if (call.source?.installationId !== installationId ||
        call.deploymentId !== installationId || call.op === 'claim' && call.turn?.installation !== installationId) return false;
    return verifySource(this.#transport(installationId), call.source);
  }

  engineLink(input: EngineLinkCall, maxThinkingTokens?: number) {
    return companionCall(() => traceCompanionLink(this.#turnRef, input,
      () => this.#link(input, maxThinkingTokens, arguments.length),
      this.#state?.submissionRef ?? submissionFields(this.#router?.submissionId).flueSubmissionRef));
  }

  #link(input: EngineLinkCall, maxThinkingTokens: number | undefined, arity: number) {
    const call = joinThinkingBudget(input, maxThinkingTokens);
    if (!this.#state || arity > 2 || !call || !this.#verified(call)) {
      if (call?.op === 'render') pageRefused(arity > 2 || !this.#installationId ? 'invalid' : 'route');
      return Promise.resolve({ ok: false, reason: 'no_grant' } as const);
    }
    if (this.#installationId) {
      const host = 'request' in call ? call.request?.job?.hostId :
        call.op === 'render' ? call.job?.hostId : call.op === 'release' ? call.first?.hostId : undefined;
      if (!host || this.env.ENGINE.idFromName(host).toString() !== this.ctx.id.toString()) {
        if (call.op === 'render') pageRefused('route');
        return Promise.resolve({ ok: false, reason: 'no_grant' } as const);
      }
    }
    linkStage('route');
    return (this.#router?.link(call) ?? this.#state.link(call)).catch(() => {
      // EngineState.link never throws, so a render lost here failed in the router or its relay hop.
      if ((call as EngineLinkCall | undefined)?.op === 'render') pageRefused('relay');
      return { ok: false, reason: 'unavailable' } as const;
    });
  }
  spare(action: PoolAction | Forward | Vacancy) {
    return companionCall(async () => {
      if (this.#installationId) {
        if (action.op === 'forward' && action.call?.op === 'render') pageRefused('relay');
        return { ok: false, reason: 'no_grant' } as const;
      }
      if (action.op === 'forward' && ('member' in action || 'deploymentId' in action ||
          'source' in action.call && (this.env.CHICKPEA_TENANCY !== 'standalone' || !verifySource(this.env, action.call.source)))) {
        return { ok: false, reason: 'no_grant' } as const;
      }
      return this.#router?.spare(action) ?? { ok: false, reason: 'unavailable' } as const;
    });
  }
  async recordDenied(engine: string, line: unknown, installationId?: string) {
    try {
      if (this.#state && installationId === this.#installationId) recordOutbound(engine, this.ctx.id.toString(), line, undefined, this.#state.submissionRef);
    } catch { /* No retry for telemetry. */ }
  }

  async engineEgress(call: EngineEgressCall, local = false, engine?: string) {
    const before = this.#state?.submissionRef;
    const reply = await this.#egress(call, local);
    try {
      if (engine && call?.op === 'check' && this.#state && call.installationId === this.#installationId) {
        // Return a one-way byte stream on the existing check. The request and
        // its final timing aren't known until after we return the grant.
        const refs = reply.allow && 'timing' in reply ? reply.timing : undefined;
        const after = this.#state.submissionRef;
        return { ...reply, sink: outboundSink(engine, this.ctx.id.toString(), refs, !before || before === after ? after : undefined) };
      }
    } catch { /* Logging is optional. */ }
    return reply;
  }

  #egress(call: EngineEgressCall, local: boolean) {
    return companionCall(async () => {
      const installationId = this.#installationId;
      if (!this.#state || call?.installationId !== installationId) return { allow: false } as const;
      if (installationId && call.op === 'report' && call.report?.refusal?.kind === 'rejected') {
        const { id, proof } = call.report.refusal;
        if (!verifyRejection(this.#transport(installationId), id, proof)) return { allow: false } as const;
      }
      if (local && this.#router?.startup(call)) return { allow: true, seq: 0, ...(installationId ? { installationId } : {}) } as const;
      // Outbound runs in a different invocation. Return only opaque correlation
      // with an allowed check or spend, without another RPC or storage read.
      const timing = this.#state.timingRefs;
      const result = await this.#state.egress(call, local);
      return result.allow && timing && this.#state.timingRefs === timing && call.op !== 'report' ? { ...result, timing } : result;
    });
  }
  alarm() {
    return companionCall(async () => {
      if (this.#pictures) {
        await collectPicture(this.#pictures.storage);
        return;
      }
      // A wake by ID can lose the name. Only a spent picture has this marker.
      if (this.#unnamedStorage && await collectPicture(this.#unnamedStorage)) return;
      return this.#router?.alarm() ?? this.#state!.alarm();
    });
  }
}

export class EngineOutbound extends WorkerEntrypoint<CompanionEnv> {
  declare protected readonly ctx: { props: unknown; waitUntil(task: Promise<unknown>): void };

  fetch(request: Request) {
    return companionCall(() => engineModelOutbound(request, this.env, this.ctx.props, task => this.ctx.waitUntil(task)));
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
