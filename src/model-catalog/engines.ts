import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import shipped from '../../catalog/engines.json' with { type: 'json' };
import { specs, type EngineId } from '../sandbox/native/engine-spec.ts';
import { parseEngineDocument, type EngineDocument, type EngineModel } from './engine-schema.ts';
import { installationSnapshots, type CatalogEnv } from './snapshots.ts';

const bundled = parseEngineDocument(shipped, specs);
const snapshots = installationSnapshots(bundled);

export function activateEngineModels(document: EngineDocument | undefined, env?: CatalogEnv) {
  const active = document && document.revision > bundled.revision ? document : bundled;
  snapshots.set(snapshots.requireSnapshotKey(env), active);
  return { status: active === bundled ? 'bundled' as const : 'activated' as const, revision: active.revision };
}

export function engineModels(engine: EngineId, env?: CatalogEnv) {
  return snapshots.get(env).engines[engine];
}

export function engineModel(engine: EngineId, canonical: string, env?: CatalogEnv) {
  const { provider } = specs[engine];
  return engineModels(engine, env).find(row => provider + row.id === canonical);
}

export function engineRevision(env?: CatalogEnv) {
  return snapshots.get(env).revision;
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
