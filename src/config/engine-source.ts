import { hostedRefusal } from './hosted-refusal.ts';
import { opaqueTurnRef } from '../observability/runtime-latency.ts';
import { deploymentServesManyInstallations } from './installation-scope.ts';
import { specs, type EngineId } from '../sandbox/native/engine-spec.ts';
import { bindingDigest, sourceGeneration } from '../sandbox/native/engine-source-contract.ts';
import type { TagStateStores } from '../state/tag-state-stores.ts';
import { pictureWorkspace, type PictureAuthority, authorizeEngineStart, checkEngineAuthority, type EngineStart, type ScopedEngineDecision } from './engine-authority.ts';
import type { DurableObjectState } from 'cloudflare:workers';
import type { StateRpcResult, TagStateRpc } from './state-rpc.ts';
import type { PlatformEnv } from './state-backend.ts';
import { connectionOutcome, readConnectionInTransaction, readWorkspaceConnection, sameConnectionGeneration,
  type ConnectionStore, type ConnectionView, type Vendor } from './workspace-connection-record.ts';
import { renewWorkspaceSubscription } from './workspace-renewal.ts';
import { confirmClaudeEnrollment } from './installation-admission.ts';
import { issueSource, hostedSlackSource, verifyRejection } from './engine-transport.ts';

const day = 86_400_000;
type Subject = Parameters<typeof checkEngineAuthority>[1];
type Options = { fetch?: typeof fetch; waitUntil?(task: Promise<void>): void };
type RenewalOutcome = Awaited<ReturnType<typeof renewWorkspaceSubscription>>;
const running = new Map<string, Promise<RenewalOutcome>>();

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

function logRenewal(outcome: RenewalOutcome | 'waited' | 'proceeded_on_current', turnJobId?: string) {
  console.info({ event: 'chickpea.native_engine.renewal', outcome, ...(turnJobId && { turnRef: opaqueTurnRef(turnJobId) }) });
}

function renew(store: ConnectionStore, initial: ConnectionView, options: Options, live: () => boolean,
  gate?: { by: number; turnJobId: string }) {
  const key = sourceGeneration(identity(initial));
  const ms = gate ? Math.min(45_000, gate.by - 2000 - Date.now()) : 0;
  if (gate && ms <= 0) return logRenewal('proceeded_on_current', gate.turnJobId);
  const inFlight = running.get(key);
  const comfortable = initial.expiresAt! > Date.now() + 165 * 60_000;
  if (inFlight && (!gate || comfortable)) return logRenewal('proceeded_on_current', gate?.turnJobId);
  const send: typeof fetch = (input, init) => {
    if (!live()) throw new Error('invalid_engine_authority');
    return (options.fetch ?? fetch)(input, init);
  };
  const task = inFlight ?? renewWorkspaceSubscription(store, initial, send, gate ? 'due' : 'forced')
    .catch(() => 'lost' as const).finally(() => running.delete(key));
  if (!inFlight) running.set(key, task);
  const observed = task.then(async outcome => {
    logRenewal(inFlight ? 'waited' : outcome, gate?.turnJobId);
    if (!gate || outcome !== 'busy' || comfortable) return;
    // Another isolate owns the lease. Never replay a refresh on its behalf.
    for (let remaining = ms; remaining > 0 && Date.now() < gate.by - 2000 && live(); remaining -= 250) {
      const current = readWorkspaceConnection(store, initial.vendor);
      if (!sameConnectionGeneration(current, initial) || current.accessRevision !== initial.accessRevision) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  });
  options.waitUntil?.(observed);
  if (!gate) return;
  const timeout = Promise.withResolvers<void>();
  const timer = setTimeout(timeout.resolve, ms);
  return Promise.race([observed, timeout.promise]).finally(() => clearTimeout(timer));
}

// A challenge ends this launch. Only a permanent refresh failure can retire the pair.
export function requestEngineRenewal(stores: TagStateStores, env: PlatformEnv, id: string,
  options: Options & Required<Pick<Options, 'waitUntil'>>) {
  const store = storeFor(stores, env);
  const current = () => {
    const view = subscription(store, 'codex');
    return view && bindingDigest(identity(view)) === id ? view : undefined;
  };
  const initial = current();
  if (!initial) return false;
  renew(store, initial, options, () => !!current());
  return true;
}

export async function authorizeEngineSource(stores: TagStateStores, env: PlatformEnv | undefined, subject: Subject,
  scoped = false, options: Options = {}): Promise<ScopedEngineDecision> {
  if (!env) return 'route_changed';
  if (deploymentServesManyInstallations(env)) {
    if (scoped !== true || subject.kind !== 'slack_turn' || !subject.hosted) {
      if (subject.kind === 'slack_turn' && subject.hosted?.phase === 'permit') {
        hostedRefusal('owner_permit', 'scope', subject.turnJobId, env);
      }
      return 'route_changed';
    }
    return hostedSlackSource(stores, env, subject);
  }
  if ('hosted' in subject) return 'route_changed';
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
    if (due && by) await renew(store, initial, options, live, {
      by, turnJobId: subject.kind === 'occurrence' ? subject.occurrenceId : subject.turnJobId,
    });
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
  if (request.kind === 'slack_turn' && request.hosted?.nonce && scoped && deploymentServesManyInstallations(env)) {
    return { ok: true, value: { kind: 'hosted', v: 1, nonce: request.hosted.nonce, decision } };
  }
  if (request.kind !== 'occurrence') return { ok: true, value: decision };
  return { ok: true, value: { kind: 'occurrence', v: 1,
    decision: typeof decision === 'object' && decision.kind === 'checked' ? 'turn_ended' : decision } };
}

export async function authorizeEarlySource(stores: TagStateStores, env: PlatformEnv, input: EngineStart) {
  if (deploymentServesManyInstallations(env)) return null;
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

export async function rejectEngineCredential(stores: TagStateStores, env: PlatformEnv, engine: EngineId, id: string, proof?: string) {
  const store = storeFor(stores, env);
  if (deploymentServesManyInstallations(env)) {
    if (engine !== 'claude-code' || !verifyRejection(env, id, proof)) return false;
    const used = readWorkspaceConnection(store, 'anthropic');
    if (used.method !== 'subscription' || !used.usable || bindingDigest(identity(used)) !== id ||
        !await confirmClaudeEnrollment(env)) return false;
    // The outcome transaction compares this exact binding again after the wait.
    return connectionOutcome(store, used, { kind: 'rejected' });
  }
  if (proof !== undefined) return false;
  const current = subscription(store, engine);
  if (!current || current.vendor !== 'anthropic' || bindingDigest(identity(current)) !== id) return false;
  return connectionOutcome(store, current, { kind: 'rejected' });
}

export async function authorizePicture(stores: TagStateStores, env: PlatformEnv, request: PictureAuthority) {
  if (deploymentServesManyInstallations(env) || request?.v !== 1 ||
      typeof request.requestDigest !== 'string' || !/^[a-f0-9]{64}$/.test(request.requestDigest)) return null;
  const store = storeFor(stores, env);
  const decide = () => store.db.transaction(() => {
    const workspace = pictureWorkspace(stores, request.subject);
    if (!workspace) return;
    const view = subscription(store, 'codex', readConnectionInTransaction);
    if (view?.usable && view.workspaceId === workspace && view.revision === request.selectionRevision) return view;
  });
  try {
    const initial = decide();
    if (!initial) return null;
    const source = await issueSource(store, initial, request.requestDigest);
    const final = decide();
    return final && sameConnectionGeneration(final, initial) && final.accessRevision === source.revision ? source : null;
  } catch { return null; }
}
