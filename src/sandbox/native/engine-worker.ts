import type { DurableObjectId, Fetcher } from '@cloudflare/workers-types';
import { DurableObject, type DurableObjectState, WorkerEntrypoint } from 'cloudflare:workers';
import { companionRoutes, selected, specs } from './engine-spec.ts';
import type { EngineId } from './engine-driver.ts';
import { engineInstance, engineOwnerCap, engineSandboxId, engineUntil } from './engine-config.ts';
import { EngineState, type EngineContainer } from './engine-container.ts';
import type { EngineEgressCall, EngineLinkCall, EngineRpc, OwnerRpc } from './engine-contract.ts';
import { engineModelOutbound } from './engine-outbound.ts';
import { EngineStore, type EngineStorage } from './engine-store.ts';

export { EngineOwner } from './engine-owner.ts';

// A build definition keeps the lane's runtime binding inventory unchanged.
declare const CHICKPEA_ENGINE_INSTANCE: string | undefined;

interface CompanionEnv {
  CHICKPEA_ENGINE_INSTANCE?: string;
  ENGINE_OWNER: { getByName(name: string): OwnerRpc };
  CHICKPEA_ENGINE_OWNER_CAP?: string;
  ENGINE: {
    idFromName(name: string): DurableObjectId;
    idFromString(id: string): DurableObjectId;
    get(id: DurableObjectId): EngineRpc;
  };
  CHICKPEA_ENGINE_UNTIL: string;
  CHICKPEA_NATIVE_ENGINES: string;
  CHICKPEA_TENANCY: string;
  NATIVE_ENGINE_CODEX_AUTH?: string;
  NATIVE_ENGINE_CLAUDE_TOKEN?: string;
}

interface EngineContext extends DurableObjectState {
  waitUntil(promise: Promise<unknown>): void;
  container: EngineContainer;
  storage: DurableObjectState['storage'] & EngineStorage;
  exports: { EngineOutbound(options: { props: { containerId: string; engine: EngineId } }): Fetcher };
}

export class NativeEngine extends DurableObject<CompanionEnv> implements EngineRpc {
  readonly #state: EngineState;

  constructor(ctx: EngineContext, env: CompanionEnv) {
    super(ctx, env);
    const containerId = ctx.id.toString();
    const routes = companionRoutes(env.CHICKPEA_NATIVE_ENGINES);
    this.#state = new EngineState({
      instance: engineInstance(env.CHICKPEA_ENGINE_INSTANCE ??
        (typeof CHICKPEA_ENGINE_INSTANCE === 'undefined' ? undefined : CHICKPEA_ENGINE_INSTANCE)),
      owner: name => env.ENGINE_OWNER.getByName(name),
      cap: () => engineOwnerCap(env.CHICKPEA_ENGINE_OWNER_CAP),
      store: new EngineStore(ctx.storage), container: ctx.container,
      outbound: engine => ctx.exports.EngineOutbound({ props: { containerId, engine } }),
      until: engineUntil(env.CHICKPEA_ENGINE_UNTIL), now: Date.now,
      defer: task => ctx.waitUntil(task()),
      wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
      allowed(turn) {
        const engine = selected(turn);
        // Presence only. Never load a secret into the turn state.
        const required = specs[engine].requiredBinding;
        if (required && !Object.hasOwn(env, required)) return false;
        if (env.CHICKPEA_TENANCY !== 'standalone' || !routes.some(route =>
          route.engine === engine && route.agentId === turn.agentId && route.ownerMembershipId === turn.ownerMembershipId)) return false;
        return env.ENGINE.idFromName(engineSandboxId(turn.turnJobId)).toString() === containerId;
      },
    });
    if (ctx.container?.running) ctx.blockConcurrencyWhile(() => this.#state.restoreInactivity());
  }

  engineLink(call: EngineLinkCall) { return this.#state.link(call); }
  async engineEgress(call: EngineEgressCall) {
    // Outbound runs in a different invocation. Return only opaque correlation
    // with an allowed check or spend, without another RPC or storage read.
    const timing = this.#state.timingRefs;
    const result = await this.#state.egress(call);
    return result.allow && timing && this.#state.timingRefs === timing && call.op !== 'report' ? { ...result, timing } : result;
  }
  alarm() { return this.#state.alarm(); }
}

export class EngineOutbound extends WorkerEntrypoint<CompanionEnv> {
  declare protected readonly ctx: { props: unknown };

  fetch(request: Request) {
    return engineModelOutbound(request, this.env, this.ctx.props);
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
