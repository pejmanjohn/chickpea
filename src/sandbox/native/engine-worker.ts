import { memberReadiness, companion } from './engine-policies.ts';
import { companionEnrollment } from '../../config/installation-admission.ts';
import { installationScopeOfObjectName } from '../../config/installation-scope.ts';
import type { DurableObjectId, Fetcher } from '@cloudflare/workers-types';
import { DurableObject, type DurableObjectState, WorkerEntrypoint } from 'cloudflare:workers';
import { companionRoutes, decodeEngine } from './engine-spec.ts';
import { requiresPayer, joinThinkingBudget } from './engine-link-budget.ts';
import { SpareRouter } from './engine-spare.ts';
import type { Forward, PoolAction, PoolEngine, PoolOwner, Vacancy } from './engine-pool.ts';
import type { EngineId } from './engine-driver.ts';
import { engineInstance, engineOwnerCap, engineOwnerId, engineSandboxId, engineUntil } from './engine-config.ts';
import { EngineState, pageRefused, pageWithheld, type EngineContainer, type EngineDeps } from './engine-container.ts';
import type { EngineEgressCall, EngineLinkCall, EngineTurnRef, EngineRpc, OwnerRpc } from './engine-contract.ts';
import { engineModelOutbound } from './engine-outbound.ts';
import { EngineStore, type EngineStorage } from './engine-store.ts';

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
  CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED?: string;
  NATIVE_ENGINE_CODEX_AUTH?: string;
  NATIVE_ENGINE_CLAUDE_TOKEN?: string;
}

function payerConfigured(call: EngineLinkCall, env: CompanionEnv, member: boolean) {
  if (call.op !== 'claim' && call.op !== 'exchange') return false;
  const payer = companion[call.request.job.harness as EngineId]?.policy.payer;
  return !!payer && (member ? payer.member(env) : payer.operator(env));
}

interface EngineContext extends DurableObjectState {
  waitUntil(promise: Promise<unknown>): void;
  container: EngineContainer;
  storage: DurableObjectState['storage'] & EngineStorage;
  exports: { EngineOutbound(options: { props: { containerId: string; engine: EngineId; installationId?: string } }): Fetcher };
}

export class NativeEngine extends DurableObject<CompanionEnv> implements EngineRpc {
  readonly #installationId: string | undefined;
  readonly #router?: SpareRouter;
  readonly #state: EngineState;

  constructor(ctx: EngineContext, env: CompanionEnv) {
    super(ctx, env);
    const containerId = ctx.id.toString();
    const installationId = this.#installationId = installationScopeOfObjectName(ctx.id.name)?.installationId;
    const standalone = env.CHICKPEA_TENANCY === 'standalone' && !installationId ? companionRoutes(env.CHICKPEA_NATIVE_ENGINES) : [];
    const here = (name: string) => env.ENGINE.idFromName(name).toString() === containerId;
    if ((env.CHICKPEA_TENANCY === 'installation') !== !!installationId ||
        installationId && !here(ctx.id.name!)) throw new Error('Wrong engine address.');
    const routes = (engine: EngineId) => {
      const enrollment = companionEnrollment(env.CHICKPEA_TENANCY, installationId);
      if (enrollment) return enrollment.routes;
      const payer = companion[engine].policy.payer;
      return !payer || payer.operator(env) || payer.member(env) ? standalone : [];
    };
    const configured = ({ engine, owner }: { engine: EngineId; owner: string }) => {
      return routes(engine).some(r => r.engine === engine && engineOwnerId(r.ownerMembershipId, installationId) === owner);
    };
    const eligible = (turn: EngineTurnRef) => {
      const engine = decodeEngine(turn);
      return routes(engine).some(r => r.engine === engine && r.agentId === turn.agentId && r.ownerMembershipId === turn.ownerMembershipId);
    };
    const deps: EngineDeps = {
      instance: engineInstance(env.CHICKPEA_ENGINE_INSTANCE ??
        (typeof CHICKPEA_ENGINE_INSTANCE === 'undefined' ? undefined : CHICKPEA_ENGINE_INSTANCE)),
      owner: name => env.ENGINE_OWNER.getByName(name),
      cap: () => engineOwnerCap(env.CHICKPEA_ENGINE_OWNER_CAP),
      store: new EngineStore(ctx.storage, installationId), container: ctx.container,
      containerId,
      outbound: engine => ctx.exports.EngineOutbound({ props: { containerId, engine, ...(installationId ? { installationId } : {}) } }),
      until: engineUntil(env.CHICKPEA_ENGINE_UNTIL), now: Date.now,
      defer: task => ctx.waitUntil(task()),
      wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
      allowed: turn => eligible(turn) && (here(engineSandboxId(turn.turnJobId, installationId)) || !!this.#router?.allows(turn)),
      spareAddress: () => this.#router?.spareAddress(),
      fullSeat: epoch => !!this.#router?.fullSeat(epoch),
    };
    this.#state = new EngineState(deps);
    if (env.ENGINE?.getByName) this.#router = new SpareRouter({
      storage: ctx.storage, here, configured, eligible, engine: name => env.ENGINE.getByName(name),
      owner: name => env.ENGINE_OWNER.getByName(name),
    }, deps, this.#state);
    if (ctx.container?.running) ctx.blockConcurrencyWhile(() => this.#router?.restore() ?? this.#state.restoreInactivity());
  }

  async codexMemberReady(owner: string, selector: string) {
    const env = this.env;
    if (this.#installationId || env.CHICKPEA_TENANCY !== 'standalone' || engineUntil(env.CHICKPEA_ENGINE_UNTIL) <= Date.now() ||
        !companionRoutes(env.CHICKPEA_NATIVE_ENGINES).some(route => companion[route.engine].policy.payer === memberReadiness.codexMemberReady && route.ownerMembershipId === owner)) return false;
    try { return memberReadiness.codexMemberReady.ready(env, selector); }
    catch { return false; }
  }

  engineLink(input: EngineLinkCall, maxThinkingTokens?: number, member?: import('./engine-contract.ts').EngineMember, deploymentId?: string) {
    let call;
    try { call = joinThinkingBudget(input, maxThinkingTokens, member, deploymentId); }
    catch {
      if (input?.op === 'render') pageRefused('invalid');
      if (input?.op === 'claim' && !input.occurrenceReport && requiresPayer(input)) pageWithheld('relay');
      return Promise.resolve({ ok: false, reason: 'no_grant' } as const);
    }
    if (requiresPayer(call) && (this.#installationId || this.env.CHICKPEA_TENANCY !== 'standalone' ||
        !payerConfigured(call, this.env, !!member))) {
      if (call.op === 'claim' && !call.occurrenceReport) pageWithheld('relay');
      return Promise.resolve({ ok: false, reason: 'no_grant' } as const);
    }
    return (this.#router?.link(call) ?? this.#state.link(call)).catch(() => {
      // EngineState.link never throws, so a render lost here failed in the router or its relay hop.
      if ((call as EngineLinkCall | undefined)?.op === 'render') pageRefused('relay');
      return { ok: false, reason: 'unavailable' } as const;
    });
  }
  async spare(action: PoolAction | Forward | Vacancy) {
    if (action.op === 'forward' && requiresPayer(action.call) &&
        !payerConfigured(action.call, this.env, !!action.member)) {
      return { ok: false, reason: 'no_grant' } as const;
    }
    return this.#router?.spare(action) ?? { ok: false, reason: 'unavailable' } as const;
  }
  async engineEgress(call: EngineEgressCall, local = false) {
    const installationId = this.#installationId;
    if (call?.installationId !== installationId) return { allow: false } as const;
    if (local && this.#router?.startup(call)) return { allow: true, seq: 0, ...(installationId ? { installationId } : {}) } as const;
    // Outbound runs in a different invocation. Return only opaque correlation
    // with an allowed check or spend, without another RPC or storage read.
    const timing = this.#state.timingRefs;
    const result = await this.#state.egress(call);
    return result.allow && timing && this.#state.timingRefs === timing && call.op !== 'report' ? { ...result, timing } : result;
  }
  alarm() { return this.#router?.alarm() ?? this.#state.alarm(); }
}

export class EngineOutbound extends WorkerEntrypoint<CompanionEnv> {
  declare protected readonly ctx: { props: unknown };

  fetch(request: Request) {
    return engineModelOutbound(request, this.env, this.ctx.props);
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
