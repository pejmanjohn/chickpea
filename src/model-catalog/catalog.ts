import type { Model } from '@earendil-works/pi-ai';
import { getBuiltinModel } from './pi-builtin-models.ts';

import { installationSnapshots, type CatalogEnv } from './snapshots.ts';
import {
  ANTHROPIC_COMPAT_PROVIDER_ID,
  OPENAI_PLATFORM_COMPAT_PROVIDER_ID,
  registerCapturedModelCompatibilityProvider,
  resetCapturedModelCompatibilityProvidersForTests,
} from '../model-compat/provider.ts';
import { API_KEY_PICKER_FIRST } from './api-key-choices.ts';
import {
  BUNDLED_MODEL_CATALOG,
  isPiNativeModel,
  materializeCatalogModel,
} from './bundled.ts';
import { revisionedAlias } from './provider-alias.ts';
import {
  externalEntryToInternal,
  type ModelCatalogDocumentV1,
} from './schema.ts';
import type { ModelAuthLane, ModelCatalogEntry } from './types.ts';

export interface HostedModelCatalogCandidate {
  document: ModelCatalogDocumentV1;
  sha256: string;
}

export interface ActiveModelCatalogSnapshot {
  source: 'bundled' | 'hosted';
  revision: number;
  sha256: string;
  entries: readonly ModelCatalogEntry[];
}

export interface ActiveModelCatalogRoute {
  source: 'pi_native' | 'catalog';
  snapshot: ActiveModelCatalogSnapshot;
  canonicalModel: string;
  lane: ModelAuthLane;
  modelSpecifier: string;
  model: Model<string>;
}

export type ModelCatalogActivationResult =
  | { status: 'activated'; snapshot: ActiveModelCatalogSnapshot }
  | { status: 'restart_required'; snapshot: ActiveModelCatalogSnapshot };

interface InternalSnapshot extends ActiveModelCatalogSnapshot {
  models: ReadonlyMap<string, ReadonlyMap<ModelAuthLane, Model<string>>>;
  aliases: Partial<Record<'anthropic' | 'openai', string>>;
}

const MAX_HOSTED_ACTIVATIONS = 16;
const BUNDLED_HASH = 'bundled-v1';
// Hosted documents registered as revisioned aliases in this isolate. The
// aliases are credential-free and named after their document, so every
// installation that activates the same document shares them.
const activatedHostedIdentities = new Set<string>();
const bundledApiKeys = new Set<string>([...API_KEY_PICKER_FIRST.anthropic, ...API_KEY_PICKER_FIRST.openai]);
const bundledSnapshot = buildSnapshot('bundled', 0, BUNDLED_HASH, BUNDLED_MODEL_CATALOG);
const activeSnapshots = installationSnapshots(bundledSnapshot);
const { get: activeSnapshotFor, set: setActiveSnapshot, requireSnapshotKey } = activeSnapshots;

export function activateBundledModelCatalog(env?: CatalogEnv): ActiveModelCatalogSnapshot {
  setActiveSnapshot(requireSnapshotKey(env), bundledSnapshot);
  return publicSnapshot(bundledSnapshot);
}

/**
 * Activate a hosted document for `env`'s installation. An isolate registers
 * at most MAX_HOSTED_ACTIVATIONS distinct documents; past that a new one is
 * `restart_required` and the installation keeps its current snapshot, which
 * for an installation new to this isolate is the bundled catalog.
 */
export function activateModelCatalog(
  candidate: HostedModelCatalogCandidate,
  env?: CatalogEnv,
): ModelCatalogActivationResult {
  if (!/^[a-f0-9]{64}$/.test(candidate.sha256)) {
    throw new Error('Hosted model catalog hash is invalid.');
  }
  const key = requireSnapshotKey(env);
  const activeSnapshot = activeSnapshotFor(env);
  if (activeSnapshot.source === 'hosted') {
    if (candidate.document.revision < activeSnapshot.revision) {
      return { status: 'activated', snapshot: publicSnapshot(activeSnapshot) };
    }
    if (candidate.document.revision === activeSnapshot.revision) {
      if (candidate.sha256 !== activeSnapshot.sha256) {
        throw new Error('Hosted model catalog revision is equivocal.');
      }
      return { status: 'activated', snapshot: publicSnapshot(activeSnapshot) };
    }
  }
  const identity = `${candidate.document.revision}:${candidate.sha256}`;
  if (!activatedHostedIdentities.has(identity) &&
      activatedHostedIdentities.size >= MAX_HOSTED_ACTIVATIONS) {
    return { status: 'restart_required', snapshot: publicSnapshot(activeSnapshot) };
  }

  const snapshot = buildSnapshot(
    'hosted',
    candidate.document.revision,
    candidate.sha256,
    candidate.document.entries.map(externalEntryToInternal),
  );
  const aliases: InternalSnapshot['aliases'] = {};
  for (const provider of ['openai', 'anthropic'] as const) {
    const lane = provider === 'openai' ? 'openai_api_key' : 'anthropic_api_key';
    const models = [...snapshot.models.entries()].flatMap(([canonical, lanes]) => {
      if (bundledApiKeys.has(canonical) || !canonical.startsWith(`${provider}/`) || isPiNativeModel(canonical)) return [];
      const model = lanes.get(lane);
      return model ? [model] : [];
    });
    const registered = registerCapturedModelCompatibilityProvider({
      provider,
      revision: candidate.document.revision,
      sha256: candidate.sha256,
      models,
    });
    if (registered) aliases[provider] = registered.providerId;
  }
  const activated: InternalSnapshot = Object.freeze({ ...snapshot, aliases: Object.freeze(aliases) });
  activatedHostedIdentities.add(identity);
  setActiveSnapshot(key, activated);
  return { status: 'activated', snapshot: publicSnapshot(activated) };
}

export function activeModelCatalogSnapshot(env?: CatalogEnv): ActiveModelCatalogSnapshot {
  return publicSnapshot(activeSnapshotFor(env));
}

/** Materialized models admitted by the active snapshot for Settings/pickers.
 * This reports catalog compatibility, not vendor-account availability. */
export function listActiveCatalogModels(lane: ModelAuthLane, env?: CatalogEnv): Model<string>[] {
  const first = lane === 'openai_subscription' ? []
    : API_KEY_PICKER_FIRST[lane === 'openai_api_key' ? 'openai' : 'anthropic'];
  const choices = first.flatMap((id) => {
    const route = resolveActiveCatalogRoute(id, lane, env);
    return route ? [route.model] : [];
  });
  const remaining = [...activeSnapshotFor(env).models].flatMap(([id, lanes]) => {
    if (lane !== 'openai_subscription' && bundledApiKeys.has(id)) return [];
    const model = lanes.get(lane);
    return model ? [structuredClone(model)] : [];
  });
  return [...choices, ...remaining];
}

/** Runtime-only read. This function never performs refresh or network work. */
export function resolveActiveCatalogRoute(
  canonicalModel: string,
  lane: ModelAuthLane,
  env?: CatalogEnv,
): ActiveModelCatalogRoute | undefined {
  if (!laneMatchesCanonicalProvider(canonicalModel, lane)) return undefined;
  // Keep the bundled alias and provenance across hosted refreshes. A run
  // must never freeze an app-only profile under a hosted document's hash.
  const activeSnapshot = lane !== 'openai_subscription' && bundledApiKeys.has(canonicalModel)
    ? bundledSnapshot : activeSnapshotFor(env);
  if (lane !== 'openai_subscription' && isPiNativeModel(canonicalModel)) {
    const model = readPiNativeModel(canonicalModel);
    if (!model) return undefined;
    return {
      source: 'pi_native',
      snapshot: publicSnapshot(activeSnapshot),
      canonicalModel,
      lane,
      modelSpecifier: canonicalModel,
      model,
    };
  }
  const model = activeSnapshot.models.get(canonicalModel)?.get(lane);
  if (!model) return undefined;
  let modelSpecifier: string;
  if (lane === 'openai_subscription') {
    const providerId = activeSnapshot.source === 'hosted'
      ? revisionedAlias(
        'openaiSubscription',
        activeSnapshot.revision,
        activeSnapshot.sha256,
      ).providerId
      : 'openai-subscription';
    modelSpecifier = `${providerId}/${model.id}`;
  } else {
    const provider = lane === 'openai_api_key' ? 'openai' : 'anthropic';
    const alias = compatibilityAlias(activeSnapshot, provider);
    if (!alias) return undefined;
    modelSpecifier = `${alias}/${model.id}`;
  }
  return {
    source: 'catalog',
    snapshot: publicSnapshot(activeSnapshot),
    canonicalModel,
    lane,
    modelSpecifier,
    model: structuredClone(model),
  };
}

function compatibilityAlias(
  snapshot: InternalSnapshot,
  provider: 'anthropic' | 'openai',
): string | undefined {
  if (snapshot.source === 'hosted') return snapshot.aliases[provider];
  return provider === 'openai'
    ? OPENAI_PLATFORM_COMPAT_PROVIDER_ID
    : ANTHROPIC_COMPAT_PROVIDER_ID;
}

export function resetModelCatalogActivationForTests(): void {
  activatedHostedIdentities.clear();
  resetCapturedModelCompatibilityProvidersForTests();
  activeSnapshots.clear();
}

function buildSnapshot(
  source: 'bundled' | 'hosted',
  revision: number,
  sha256: string,
  entries: readonly ModelCatalogEntry[],
): InternalSnapshot {
  const clonedEntries = entries.map(cloneEntry);
  const models = new Map<string, ReadonlyMap<ModelAuthLane, Model<string>>>();
  for (const entry of clonedEntries) {
    const lanes = new Map<ModelAuthLane, Model<string>>();
    for (const lane of Object.keys(entry.lanes) as ModelAuthLane[]) {
      lanes.set(lane, Object.freeze(materializeCatalogModel(entry, lane)));
    }
    models.set(entry.id, lanes);
  }
  return Object.freeze({
    source,
    revision,
    sha256,
    entries: Object.freeze(clonedEntries.map((entry) => Object.freeze(entry))),
    models,
    aliases: Object.freeze({}),
  });
}

function publicSnapshot(snapshot: InternalSnapshot): ActiveModelCatalogSnapshot {
  return {
    source: snapshot.source,
    revision: snapshot.revision,
    sha256: snapshot.sha256,
    entries: snapshot.entries,
  };
}

function laneMatchesCanonicalProvider(canonicalModel: string, lane: ModelAuthLane): boolean {
  return lane === 'anthropic_api_key'
    ? canonicalModel.startsWith('anthropic/')
    : canonicalModel.startsWith('openai/');
}

function readPiNativeModel(canonicalModel: string): Model<string> | undefined {
  const slash = canonicalModel.indexOf('/');
  if (slash <= 0) return undefined;
  const readBuiltin = getBuiltinModel as unknown as (
    provider: string,
    modelId: string,
  ) => Model<string> | undefined;
  const model = readBuiltin(canonicalModel.slice(0, slash), canonicalModel.slice(slash + 1));
  return model ? structuredClone(model) : undefined;
}

function cloneEntry(entry: ModelCatalogEntry): ModelCatalogEntry {
  return Object.freeze({
    ...entry,
    lanes: Object.freeze({ ...entry.lanes }),
  });
}
