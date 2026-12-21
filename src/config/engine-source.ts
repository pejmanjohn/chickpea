import { deploymentServesManyInstallations } from './installation-scope.ts';
import { specs, type EngineId } from '../sandbox/native/engine-spec.ts';
import { bindingDigest, sourceGeneration } from '../sandbox/native/engine-source-contract.ts';
import type { TagStateStores } from '../state/tag-state-stores.ts';
import { authorizeEngineStart, checkEngineAuthority, type EngineStart, type ScopedEngineDecision } from './engine-authority.ts';
import type { DurableObjectState } from 'cloudflare:workers';
import type { StateRpcResult, TagStateRpc } from './state-rpc.ts';
import type { PlatformEnv } from './state-backend.ts';
import { connectionOutcome, readConnectionInTransaction, readWorkspaceConnection, sameConnectionGeneration,
  type ConnectionStore, type ConnectionView, type Vendor } from './workspace-connection-record.ts';
import { renewWorkspaceSubscription } from './workspace-renewal.ts';
import { issueSource } from './engine-transport.ts';

const day = 86_400_000;
type Subject = Parameters<typeof checkEngineAuthority>[1];
type Options = { fetch?: typeof fetch; waitUntil?(task: Promise<void>): void };
const running = new Map<string, Promise<void>>();

function storeFor(stores: TagStateStores, env: PlatformEnv): ConnectionStore {
  return { db: stores.config.db, settings: stores.settings, identity: stores.identity, env };
}

function subscription(store: ConnectionStore, engine: EngineId, read = readWorkspaceConnection) {
  if (deploymentServesManyInstallations(store.env)) return;
  const vendor = specs[engine]?.provider.slice(0, -1) as Vendor;
  const view = read(store, vendor);
  if (view.method !== 'subscription' || !view.installationId || !view.workspaceId || !view.ref ||
      !view.generation || !view.revision || !view.accessRevision || !view.endpointPolicyId ||
      !view.usable && !(view.expiresAt && view.expiresAt <= Date.now())) return;
  return view;
}

function identity(view: ConnectionView) {
  return { installationId: view.installationId, workspaceId: view.workspaceId, ref: view.ref!, provider: view.vendor,
    generation: view.generation!, selectionRevision: view.revision!, revision: view.accessRevision! };
}

// A blank receives only a comparison fence, never access.
export function engineScope(stores: TagStateStores, env: PlatformEnv, engine: EngineId) {
  const view = subscription(storeFor(stores, env), engine);
  return view ? { installation: view.installationId, connection: sourceGeneration(identity(view)) } : null;
}

async function renew(store: ConnectionStore, initial: ConnectionView, by: number, options: Options, live: () => boolean) {
  const key = sourceGeneration(identity(initial));
  const timeout = Promise.withResolvers<void>();
  const ms = Math.min(45_000, by - 2000 - Date.now());
  if (ms <= 0) return;
  const timer = setTimeout(timeout.resolve, ms);
  try {
    let task = running.get(key);
    if (task && initial.expiresAt! > Date.now() + 165 * 60_000) return;
    if (!task) {
      const send: typeof fetch = (input, init) => {
        if (!live()) throw new Error('invalid_engine_authority');
        return (options.fetch ?? fetch)(input, init);
      };
      task = renewWorkspaceSubscription(store, initial, send).then(async outcome => {
        if (outcome !== 'busy' || initial.expiresAt! > Date.now() + 165 * 60_000) return;
        // Another isolate owns the lease. Never replay a refresh on its behalf.
        for (let remaining = ms; remaining > 0 && Date.now() < by - 2000 && live(); remaining -= 250) {
          const current = readWorkspaceConnection(store, initial.vendor);
          if (!sameConnectionGeneration(current, initial) || current.accessRevision !== initial.accessRevision) break;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      }).finally(() => running.delete(key));
      running.set(key, task);
      options.waitUntil?.(task);
    }
    await Promise.race([task, timeout.promise]);
  } finally { clearTimeout(timer); }
}

export async function authorizeEngineSource(stores: TagStateStores, env: PlatformEnv | undefined, subject: Subject,
  _scoped = true, options: Options = {}): Promise<ScopedEngineDecision> {
  if (!env || deploymentServesManyInstallations(env)) return 'route_changed';
  const store = storeFor(stores, env);
  const decide = () => store.db.transaction(() => {
    let view: ConnectionView | undefined;
    const decision = checkEngineAuthority(stores, subject, env, (_, engine) => !!(view = subscription(store, engine, readConnectionInTransaction)));
    return decision === 'allowed' ? view ?? 'route_changed' : decision;
  });
  try {
    const initial = decide();
    if (typeof initial === 'string') return initial;
    const by = !('early' in subject) && subject.claimBy;
    const live = () => {
      const current = decide();
      return typeof current !== 'string' && sameConnectionGeneration(current, initial);
    };
    const due = by && initial.expiresAt && initial.expiresAt <= Date.now() + day;
    if (by && (!Number.isSafeInteger(by) || by <= Date.now())) return 'turn_ended';
    if (due && by) await renew(store, initial, by, options, live);
    const current = decide();
    if (typeof current === 'string') return current;
    if (!sameConnectionGeneration(current, initial) || !current.usable ||
        due && current.expiresAt! <= Date.now() + 300_000) return 'route_changed';
    const source = await issueSource(store, current);
    if (by && Date.now() >= by) return 'turn_ended';
    const final = decide();
    if (typeof final === 'string') return final;
    return final.usable && sameConnectionGeneration(final, initial) && final.accessRevision === source.revision
      ? { kind: 'workspace', source } : 'route_changed';
  } catch { return 'route_changed'; }
}

export async function engineAuthorityReply(call: <T>(fn: (stores: TagStateStores) => T) => StateRpcResult<T>,
  env: PlatformEnv, request: Subject, scoped: true | undefined, ctx: DurableObjectState,
): ReturnType<TagStateRpc['engineAuthority']> {
  const state = ctx as DurableObjectState & { waitUntil(task: Promise<void>): void };
  const result = call(stores => stores);
  if (!result.ok) return result;
  const decision = await authorizeEngineSource(result.value, env, request, scoped, { waitUntil: task => state.waitUntil(task) });
  return { ok: true, value: request.kind === 'occurrence' ? { kind: 'occurrence', v: 1, decision } : decision };
}

export async function authorizeEarlySource(stores: TagStateStores, env: PlatformEnv, input: EngineStart) {
  if (input.ordinary) return authorizeEngineStart(stores, env, input);
  const store = storeFor(stores, env);
  let deferred = false;
  const decide = () => {
    let view: ConnectionView | undefined;
    const early = authorizeEngineStart(stores, env, input, (_, engine, staged) => {
      view = subscription(store, engine, readConnectionInTransaction);
      if (view?.expiresAt && !staged && view.expiresAt <= Date.now() + day) deferred = true;
      return !deferred && !!view?.usable;
    });
    return early && view ? { early, view } : null;
  };
  const start = decide();
  if (deferred) return { defer: true } as const;
  if (!start) return null;
  const source = await issueSource(store, start.view);
  const live = decide();
  if (!live || !sameConnectionGeneration(live.view, start.view) || live.view.accessRevision !== source.revision) return null;
  return { early: start.early, source };
}

export async function rejectEngineCredential(stores: TagStateStores, env: PlatformEnv, engine: EngineId, id: string) {
  const store = storeFor(stores, env);
  const current = subscription(store, engine);
  if (!current || bindingDigest(identity(current)) !== id) return false;
  if (current.expiresAt && current.expiresAt <= Date.now()) {
    await renewWorkspaceSubscription(store, current);
    return false;
  }
  return connectionOutcome(store, current, { kind: 'rejected' });
}
