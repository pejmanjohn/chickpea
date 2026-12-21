import * as v from 'valibot';
import { engineBound, engineEnrollment } from './installation-admission.ts';
import { isCloudflareTarget } from './runtime-target.ts';
import type { PlatformEnv } from './state-backend.ts';
import type { ConfigStore } from './store.ts';
import type { ResolvedAssignment } from './types.ts';
import type { ConnectionView, Vendor } from './workspace-connection-record.ts';
import { parseEngineRoutes, specs } from '../sandbox/native/engine-spec.ts';
import { PROVIDER_KEY_IDS } from './provider-key-ids.ts';
import { installationFunding } from './platform-funding.ts';
import { resolveActiveCatalogRoute } from '../model-catalog/catalog.ts';

import { defaults, payers, registered, row, workspaceVendor, type Payer, type FrozenModelRoute } from './model-route-record.ts';

export type { Vendor };
export type ModelConnection = Omit<ConnectionView, 'envelope'>;
export { workspaceVendor, type FrozenModelRoute } from './model-route-record.ts';
type Reader = Pick<ConfigStore, 'getModelConnection'>;

let offline: PlatformEnv | undefined;
export function useOfflineEngineLaneForTests(env: PlatformEnv | undefined) {
  if (isCloudflareTarget()) throw new Error('The offline engine lane is for tests.');
  const previous = offline;
  offline = env;
  return () => { offline = previous; };
}
export function routingEnv(env?: PlatformEnv) { return env ?? offline; }
export function installedEngines(given?: PlatformEnv) {
  const env = routingEnv(given);
  if (!isCloudflareTarget() && !offline) return [];
  const enrollment = engineEnrollment(env);
  if (enrollment) return enrollment.routes;
  return engineBound(env) ? parseEngineRoutes(env.CHICKPEA_NATIVE_ENGINES) : [];
}

export function validateFrozenRoute(route: FrozenModelRoute, env?: PlatformEnv) {
  return registered(route) && (route.harness === 'standard' || installedEngines(env).some(r => r.engine === route.harness));
}

export function routeFor(provider: string, payer: Payer, env?: PlatformEnv): FrozenModelRoute | undefined {
  let selected = defaults.find(r => r.provider === provider && r.payer === payer);
  const raw = routingEnv(env)?.CHICKPEA_MODEL_ROUTES;
  if (raw !== undefined) {
    if (typeof raw !== 'string') return;
    try {
      const rows: unknown = JSON.parse(raw);
      if (!Array.isArray(rows) || rows.some(r => typeof r?.provider !== 'string' || !payers.includes(r?.payer))) return;
      const matches = rows.filter(r => r.provider === provider && r.payer === payer);
      if (matches.length > 1) return;
      if (matches.length) selected = matches[0];
    } catch { return; }
  }
  const parsed = v.safeParse(row, selected);
  if (!parsed.success) return;
  const { harness } = parsed.output;
  const route = { ...parsed.output, version: 1 as const, tableRevision: '1/' + provider + '/' + payer + '/' + harness,
    modelsPolicyId: provider + '.catalog.v1', sendPolicyId: harness + '.v1' };
  if (validateFrozenRoute(route, env)) return route;
}

function connectionBinding(view: ModelConnection) {
  const { installationId, workspaceId, ref, revision: selectionRevision, generation, endpointPolicyId } = view;
  if (installationId && workspaceId && ref && generation && endpointPolicyId) {
    return { installationId, workspaceId, ref, selectionRevision, generation, endpointPolicyId };
  }
}

export function matchesConnection(route: FrozenModelRoute, view: ModelConnection) {
  const expected = route.connection;
  if (view.vendor !== route.provider) return false;
  if (route.payer === 'platform-credit') return view.method !== 'subscription' && (view.usable ||
    (view.method === null && view.state === 'disconnected' && !view.revision));
  const current = connectionBinding(view);
  if (!expected || !current || current.installationId !== expected.installationId ||
      current.workspaceId !== expected.workspaceId || current.generation !== expected.generation ||
      current.selectionRevision !== expected.selectionRevision || current.ref !== expected.ref ||
      current.endpointPolicyId !== expected.endpointPolicyId) return false;
  return route.payer === 'workspace-subscription'
    ? view.method === 'subscription' && !!view.revision && (view.usable || !!view.expiresAt && view.expiresAt <= Date.now())
    : view.method === 'api_key' && view.usable;
}

export async function resolveModelRoute(model: string, config: Reader, env?: PlatformEnv, frozen?: FrozenModelRoute,
  grantedFunding?: 'platform' | 'customer') {
  const provider = model.split('/')[0]!;
  const view = workspaceVendor(provider)
    ? await Promise.resolve().then(() => config.getModelConnection(provider, routingEnv(env))).catch(() => undefined)
    : undefined;
  if (workspaceVendor(provider) && !view) return;
  const payer = frozen?.payer ?? (view?.method === 'subscription' ? 'workspace-subscription'
    : !PROVIDER_KEY_IDS.some(id => id === provider) ? 'deployment-binding'
    : (grantedFunding ?? await installationFunding(env)) === 'platform' ? 'platform-credit' : 'workspace-key');
  const route = frozen ?? routeFor(provider, payer, env);
  if (!route || route.provider !== provider || !validateFrozenRoute(route, env)) return;
  if (view) {
    const connection = connectionBinding(view);
    if (!frozen && connection && payer !== 'platform-credit') route.connection = connection;
    if (!matchesConnection(route, view)) return;
  }
  if (route.harness !== 'standard') {
    const { pattern, lane } = specs[route.harness];
    if (!pattern.test(model) || (!frozen && (model === 'openai/gpt-5.5' || !resolveActiveCatalogRoute(model, lane, env)))) return;
  }
  return route;
}

export async function routeAssignment<T extends ResolvedAssignment>(assignment: T, config: Reader, env?: PlatformEnv): Promise<T & ResolvedAssignment> {
  if (!assignment.model || assignment.modelUnavailable) return assignment;
  const { modelCredential, modelRoute, ...rest } = assignment;
  const route = await resolveModelRoute(assignment.model, config, env, modelRoute).catch(() => undefined);
  if (!route || route.connection && route.connection.workspaceId !== assignment.workspaceId) return { ...rest, modelUnavailable: true } as T & ResolvedAssignment;
  const incarnation = route.harness !== 'standard' && assignment.agent.credentialIncarnation;
  return { ...rest, modelRoute: { ...route, ...(incarnation ? { incarnation } : {}) },
    ...(modelCredential && route.harness === 'standard' ? { modelCredential } : {}) } as T & ResolvedAssignment;
}

export async function stateModelRoute(model: string, env?: PlatformEnv, frozen?: FrozenModelRoute,
  grantedFunding?: 'platform' | 'customer') {
  return import('./state-backend.ts')
    .then(({ getConfigStore }) => resolveModelRoute(model, getConfigStore(env), env, frozen, grantedFunding))
    .catch(() => undefined);
}

/** Worker-only calls must stop before resolving a provider with its own sign-in path. */
export async function requireStandardRoute(model: string, env?: PlatformEnv) {
  const provider = model.split('/')[0]!;
  if (!workspaceVendor(provider)) return;
  const route = await stateModelRoute(model, env);
  if (route?.harness !== 'standard') throw (await import('./installation-model-access.ts')).providerSetupRequired(provider);
  return route;
}
