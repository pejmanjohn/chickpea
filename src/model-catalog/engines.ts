import { deploymentServesManyInstallations, installationScopeOf, type InstallationScope } from '../config/installation-scope.ts';
import shipped from '../../catalog/engines.json' with { type: 'json' };
import { specs, type EngineId } from '../sandbox/native/engine-spec.ts';
import { parseEngineDocument, type EngineDocument, type EngineModel } from './engine-schema.ts';
import { installationSnapshots, type CatalogEnv } from './snapshots.ts';

const bundled = parseEngineDocument(shipped, specs);
interface ActiveList { document: EngineDocument; bundledOnly: boolean }
const snapshots = installationSnapshots<ActiveList | undefined>(undefined);

// Engine metadata is consumed synchronously throughout an attempt. Keep the
// loaded list reachable from its immutable scope for as long as the turn lives,
// even if other installations evict it from the shared 64-entry cache.
let inUse = new WeakMap<InstallationScope, ActiveList>();

export function resetEngineModelsForTests() {
  snapshots.clear();
  inUse = new WeakMap();
}

function listFor(env: CatalogEnv) {
  const scope = installationScopeOf(env);
  const held = scope && inUse.get(scope);
  const list = snapshots.get(env) ?? held ?? { document: bundled, bundledOnly: false };
  if (!list.bundledOnly && held && held.document.revision > list.document.revision) list.document = held.document;
  if (scope) inUse.set(scope, list);
  return list;
}

export function activateEngineModels(document: EngineDocument | undefined, env?: CatalogEnv, mode?: string) {
  const key = snapshots.requireSnapshotKey(env);
  const list = listFor(env);
  list.bundledOnly = mode === 'bundled';
  if (list.bundledOnly) list.document = bundled;
  else if (document && document.revision > list.document.revision) list.document = document;
  snapshots.set(key, list);
  const active = list.document;
  return { status: active === bundled ? 'bundled' as const : 'activated' as const, revision: active.revision };
}

export function engineModels(engine: EngineId, env?: CatalogEnv) {
  return listFor(env).document.engines[engine];
}

export function engineModel(engine: EngineId, canonical: string, env?: CatalogEnv) {
  const { provider } = specs[engine];
  return engineModels(engine, env).find(row => provider + row.id === canonical);
}

export function engineRevision(env?: CatalogEnv) {
  return listFor(env).document.revision;
}

// Only for playing back standalone turns frozen before GPT-5.5 retired.
// New routes and hosted turns always require membership in the active list.
export function frozenEngineModel(engine: EngineId, canonical: string, env?: CatalogEnv): EngineModel | undefined {
  const model = engineModel(engine, canonical, env);
  if (model) return model;
  if (engine === 'codex' && canonical === 'openai/gpt-5.5' && !deploymentServesManyInstallations(env)) {
    return { id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 272000, maxTokens: 128000, efforts: ['low', 'medium', 'high', 'xhigh'] };
  }
}

export function requireEngineModel(engine: EngineId, canonical: string, env?: CatalogEnv) {
  const model = frozenEngineModel(engine, canonical, env);
  if (!model) throw new Error('Model unavailable in the engine catalog.');
  return model;
}
