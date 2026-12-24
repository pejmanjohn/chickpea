import * as v from 'valibot';
import { engineBound, engineEnrollment, standaloneEngineDeployment, subscriptionEngines, workspaceSubscriptionEnabled } from './installation-admission.ts';
import { isCloudflareTarget } from './runtime-target.ts';
import type { PlatformEnv } from './state-backend.ts';
import type { ConfigStore } from './store.ts';
import type { ResolvedAssignment } from './types.ts';
import type { ConnectionView, Vendor } from './workspace-connection-record.ts';
import { allowedForNewSubscription, parseEngineRoutes, specs } from '../sandbox/native/engine-spec.ts';
import { PROVIDER_KEY_IDS } from './provider-key-ids.ts';
import { credentialFundingSource, installationFunding } from './platform-funding.ts';
import { resolveActiveCatalogRoute } from '../model-catalog/catalog.ts';

import { defaults, parseRouteOverlay, registered, row, workspaceVendor, type Payer, type FrozenToolSelections, type FrozenModelRoute } from './model-route-record.ts';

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

let reportedMalformedOverlay = false;

export function routeFor(provider: string, payer: Payer, env?: PlatformEnv): FrozenModelRoute | undefined {
  let selected = defaults.find(r => r.provider === provider && r.payer === payer);
  const raw = routingEnv(env)?.CHICKPEA_MODEL_ROUTES ?? process.env.CHICKPEA_MODEL_ROUTES;
  if (raw !== undefined) {
    try {
      selected = parseRouteOverlay(raw).find(r => r.provider === provider && r.payer === payer) ?? selected;
    } catch {
      if (!reportedMalformedOverlay) console.error('[chickpea] Invalid CHICKPEA_MODEL_ROUTES ignored. Using shipped routes.');
      reportedMalformedOverlay = true;
    }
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
  if (route.payer === 'platform-credit' || (route.payer === 'workspace-key' && !expected)) {
    return view.method === 'api_key' && view.usable;
  }
  const current = connectionBinding(view);
  if (!expected || !current || current.installationId !== expected.installationId ||
      current.workspaceId !== expected.workspaceId || current.generation !== expected.generation ||
      current.selectionRevision !== expected.selectionRevision || current.ref !== expected.ref ||
      current.endpointPolicyId !== expected.endpointPolicyId) return false;
  return route.payer === 'workspace-subscription'
    ? view.method === 'subscription' && !!view.revision && (view.usable || !!view.expiresAt && view.expiresAt <= Date.now())
    : view.method === 'api_key' && view.usable;
}

export async function selectionFailure(vendor: Vendor) {
  const { ModelSelectionReadError } = await import('./installation-model-access.ts');
  return new ModelSelectionReadError(vendor);
}

export async function readSelection(config: Reader, vendor: Vendor, env?: PlatformEnv) {
  try {
    const view = await config.getModelConnection(vendor, routingEnv(env));
    if (view?.vendor === vendor && typeof view.usable === 'boolean') return view;
  } catch { /* An unreadable selection lets the job retry. */ }
  throw await selectionFailure(vendor);
}

/** The two selections already in the runner's batch, without subscription details. */
export async function freezeToolSelections(config: Reader, env?: PlatformEnv): Promise<FrozenToolSelections> {
  const select = async (vendor: Vendor) => {
    const view = await readSelection(config, vendor, env);
    if (view.method !== 'api_key' || !view.usable) return null;
    if (view.revision === null) return 'implicit' as const;
    return connectionBinding(view) ?? null;
  };
  const [anthropic, openai] = await Promise.all([select('anthropic'), select('openai')]);
  return { version: 1, anthropic, openai };
}

/** Only a positive answer for both vendors permits the pre-routing plan.
 * A missing or unreadable answer keeps the full admission. */
export async function assignmentForPlan(assignment: ResolvedAssignment,
  config: Partial<Pick<ConfigStore, 'getModelConnections'>>, env?: PlatformEnv, selections?: FrozenToolSelections): Promise<ResolvedAssignment> {
  if (assignment.modelRoute?.harness !== 'standard') return assignment;
  if (selections) {
    if (selections.anthropic !== 'implicit' || selections.openai !== 'implicit') return assignment;
  } else {
    const views = await config.getModelConnections?.(env).catch(() => undefined);
    for (const vendor of ['anthropic', 'openai'] as const) {
      const view = views?.[vendor];
      if (view?.vendor !== vendor || view.method !== 'api_key' || view.revision !== null || !view.usable) return assignment;
    }
  }
  const { modelRoute, ...plain } = assignment;
  return plain;
}

/** A tool keeps its own provider and funding, even when the reply uses another. */
export async function toolModelRoute(vendor: Vendor, selections: FrozenToolSelections, env?: PlatformEnv,
  funding?: 'customer' | 'platform') {
  const selected = selections[vendor];
  if (!selected) return;
  const platform = (funding ?? await installationFunding(env)) === 'platform';
  const route = routeFor(vendor, platform ? 'platform-credit' : 'workspace-key', env);
  if (route && !platform && selected !== 'implicit') route.connection = selected;
  return route;
}

export async function resolveModelRoute(model: string, config: Reader, env?: PlatformEnv, frozen?: FrozenModelRoute,
  grantedFunding?: 'platform' | 'customer', purpose?: 'choice' | 'occurrence' | import('../slack/types.ts').NormalizedSlackTurn) {
  const provider = model.split('/')[0]!;
  const view = workspaceVendor(provider) ? await readSelection(config, provider, env) : undefined;
  const payer = frozen?.payer ?? (view?.method === 'subscription' ? 'workspace-subscription'
    : !PROVIDER_KEY_IDS.some(id => id === provider) ? 'deployment-binding'
    : (grantedFunding ?? await installationFunding(env)) === 'platform' ? 'platform-credit' : 'workspace-key');
  const hosted = payer === 'workspace-subscription' && !standaloneEngineDeployment(env);
  if (hosted) {
    if (!env || view?.method !== 'subscription' || !workspaceVendor(provider) ||
        !view.usable && !(view.expiresAt && view.expiresAt <= Date.now()) ||
        frozen && !matchesConnection(frozen, view)) return;
    if (!purpose) {
      await workspaceSubscriptionEnabled(env, provider);
      return;
    }
    const { hostedSlackTurn, warmRefusal, currentRefusal } = await import('./hosted-engine.ts');
    const { requireInstallationScope } = await import('./installation-scope.ts');
    if (purpose !== 'choice' && purpose !== 'occurrence' && (!hostedSlackTurn(purpose) || purpose.workspaceId !== view.workspaceId) ||
        view.installationId !== requireInstallationScope(env)?.installationId ||
        await warmRefusal(env, provider) || currentRefusal(env, provider) ||
        routeFor(provider, payer, env)?.harness !== subscriptionEngines[provider]) return;
  }
  const route = frozen ?? routeFor(provider, payer, env);
  if (!route || route.provider !== provider || !validateFrozenRoute(route, env)) return;
  if (view) {
    const connection = connectionBinding(view);
    if (!frozen && connection && payer !== 'platform-credit') route.connection = connection;
    if (!matchesConnection(route, view)) return;
  }
  if (route.harness !== 'standard') {
    const { pattern, lane } = specs[route.harness];
    if (!pattern.test(model) || ((hosted || !frozen) && (!allowedForNewSubscription(model) || !resolveActiveCatalogRoute(model, lane, env)))) return;
  }
  return route;
}

export async function routeAssignment<T extends ResolvedAssignment>(assignment: T, config: Reader, env?: PlatformEnv,
  turn?: 'occurrence' | import('../slack/types.ts').NormalizedSlackTurn): Promise<T & ResolvedAssignment> {
  if (!assignment.model || assignment.modelUnavailable) return assignment;
  const { modelCredential, modelRoute, ...rest } = assignment;
  const route = await resolveModelRoute(assignment.model, config, env, modelRoute,
    modelCredential ? credentialFundingSource(modelCredential) : undefined, modelCredential ? undefined : turn);
  if (!route || route.harness !== 'standard' && route.connection && route.connection.workspaceId !== assignment.workspaceId) return { ...rest, modelUnavailable: true } as T & ResolvedAssignment;
  const incarnation = route.harness !== 'standard' && assignment.agent.credentialIncarnation;
  return { ...rest, modelRoute: { ...route, ...(incarnation ? { incarnation } : {}) },
    ...(modelCredential && route.harness === 'standard' ? { modelCredential } : {}) } as T & ResolvedAssignment;
}

export async function stateModelRoute(model: string, env?: PlatformEnv, frozen?: FrozenModelRoute,
  grantedFunding?: 'platform' | 'customer') {
  return import('./state-backend.ts')
    .then(({ getConfigStore }) => resolveModelRoute(model, getConfigStore(env), env, frozen, grantedFunding));
}

/** Worker-only calls only need the selection, never subscription material. */
export async function workerSelection(vendor: Vendor, env: PlatformEnv | undefined,
  settings?: import('./settings-store.ts').SettingsStore): Promise<ModelConnection> {
  if (!settings || env?.TAG_STATE) {
    const { getConfigStore } = await import('./state-backend.ts');
    return readSelection(getConfigStore(env), vendor, env);
  }
  try {
    const { setting, modelSelection } = await import('./workspace-connection-record.ts');
    const [raw, legacy] = await settings.getSettings([setting(vendor), 'provider.' + vendor + '.authMethod']);
    return modelSelection(vendor, raw, legacy);
  } catch { throw await selectionFailure(vendor); }
}

export async function requireStandardRoute(model: string, env?: PlatformEnv,
  settings?: import('./settings-store.ts').SettingsStore, frozen?: FrozenModelRoute) {
  const provider = model.split('/')[0]!;
  if (frozen?.provider === provider && frozen.harness === 'standard' && validateFrozenRoute(frozen, env)) return frozen;
  if (!workspaceVendor(provider)) return;
  const view = await workerSelection(provider, env, settings);
  if (view.method !== 'api_key' || !view.usable) throw (await import('./installation-model-access.ts')).providerSetupRequired(provider);
  const route = await resolveModelRoute(model, { getModelConnection: async () => view }, env);
  if (route?.harness !== 'standard') throw (await import('./installation-model-access.ts')).providerSetupRequired(provider);
  return route;
}
