import {
  deploymentServesManyInstallations,
  InstallationContextError,
  installationScopeOf,
} from '../config/installation-scope.ts';

/** The env whose installation's catalog a call selects or reads. */
export type CatalogEnv = Record<string, unknown> | undefined;

/**
 * Standalone: ''. An installation of a deployment serving many: its id, or
 * none without one, whose reads get the bundled catalog, never another
 * installation's.
 */
function snapshotKey(env: CatalogEnv): string | undefined {
  if (!deploymentServesManyInstallations(env)) return '';
  return installationScopeOf(env)?.installationId;
}

/** Activating needs an installation on a deployment serving many. */
function requireSnapshotKey(env: CatalogEnv): string {
  const key = snapshotKey(env);
  if (key === undefined) {
    throw new InstallationContextError(
      'installation_context_missing',
      'This deployment serves many installations and the catalog activation has none.',
    );
  }
  return key;
}

export function installationSnapshots<T>(bundled: T) {
  const snapshots = new Map<string, T>();
  function get(env?: CatalogEnv): T {
    const key = snapshotKey(env);
    const snapshot = key === undefined ? undefined : snapshots.get(key);
    if (key === undefined || !snapshot) return bundled;
    snapshots.delete(key);
    snapshots.set(key, snapshot);
    return snapshot;
  }
  function set(key: string, snapshot: T) {
    snapshots.delete(key);
    // Evict the least recently used installation. It reloads on its next request.
    if (snapshots.size >= 64) snapshots.delete(snapshots.keys().next().value!);
    snapshots.set(key, snapshot);
  }
  return { get, set, requireSnapshotKey, clear: () => snapshots.clear() };
}
