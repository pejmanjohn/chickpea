import {
  CfAgentSnapshotStore,
  CfBoardStore,
  CfWebChatStore,
  CfConfigStore,
  CfIdentityStore,
  CfMemoryStateStore,
  CfManagementStore,
  CfRoutineStore,
  CfSettingsStore,
  CfSlackStateStore,
  CfUsageStore,
  CfWorkStore,
  CfTestRunStore,
  FreshTagStateStubs,
} from './cf-state-proxies.ts';
import { isCloudflareTarget } from './runtime-target.ts';
import { SqliteSettingsStore, type SettingsStore } from './settings-store.ts';
import { SqliteAgentSnapshotStore, type AgentSnapshotStore } from './snapshot-store.ts';
import { buildRuntimeDrainStatus, tagStateStub } from './state-rpc.ts';
import type { RuntimeDrainStatus } from './state-rpc.ts';
import { SqliteConfigStore, type ConfigStore } from './store.ts';
import { SqliteSlackStateStore, type SlackStateStore } from '../slack/claim-store.ts';
import { TurnJobStoreLogic } from '../slack/turn-jobs.ts';
import { resolveStateDbPath } from '../state/node-state-db.ts';
import { attachStateDb } from '../state/schema-lifecycle.ts';
import { tableExists } from '../state/schema-links.ts';
import { SqliteMemoryStateStore } from '../memory/store.ts';
import type { MemoryStateStore } from '../memory/types.ts';
import { agentRoutineDeletion, SqliteRoutineStore } from '../routines/store.ts';
import type { RoutineStore } from '../routines/types.ts';
import { SqliteUsageStore } from '../usage/store.ts';
import type { UsageStore } from '../usage/types.ts';
import { lazyBoardStore } from '../board/lazy.ts';
import type { BoardStore } from '../board/types.ts';
import type { SqliteWebChatStore } from '../web-chat/store.ts';
import type { WebChatStore } from '../web-chat/types.ts';
import { SqliteWorkStore } from '../work/store.ts';
import type { WorkStore } from '../work/types.ts';
import { SqliteIdentityStore } from '../identity/store.ts';
import type { IdentityStore } from '../identity/types.ts';
import { loadCredentialKeyring } from '../slack/credential-keyring.ts';
import {
  connectionSecretCustody,
  withConnectionSecretCustody,
  type ConnectionSecretSettingsStore,
} from './connection-secret-store.ts';
import type {
  SlackCredentialDependencies,
  SlackCredentialResolutionDependencies,
} from '../slack/installation-credentials.ts';
import { SqliteManagementStore, type ManagementStore } from '../management/store.ts';
import type { TestRunStore } from '../management/test-run-types.ts';
import { deploymentServesManyInstallations } from './installation-scope.ts';
import type { SqliteGatewayInboxStore } from '../slack/gateway/node-inbox-store.ts';

export { isCloudflareTarget } from './runtime-target.ts';

/**
 * Backend selection for the app's state stores.
 *
 * Consumers call the factories here instead of constructing stores, so the
 * choice of backend lives in ONE module: on Node every factory returns a
 * process-cached SQLite-backed store (same file-backed DB path resolution as
 * always); on the Cloudflare target the factories return Durable Object RPC
 * proxies instead, which require the platform `env` (the worker's bindings —
 * route handlers pass `c.env`, the agent passes its Cloudflare context env).
 * Node ignores the argument, so call sites thread it through unconditionally.
 */

/**
 * Opaque platform environment (the Cloudflare worker `env` bindings object).
 * Meaningless on Node — accepted and ignored so call sites are target-neutral.
 */
export type PlatformEnv = Record<string, unknown>;

/** The full store set a request handler consumes, resolved for one target. */
export interface AppStores {
  identity: IdentityStore;
  config: ConfigStore;
  snapshots: AgentSnapshotStore;
  slackState: SlackStateStore;
  settings: SettingsStore;
  memory: MemoryStateStore;
  routines: RoutineStore;
  usage: UsageStore;
  work: WorkStore;
  board: BoardStore;
  management: ManagementStore;
  /** Web conversations. Absent from a store set built before them, which then resolves its own (getWebChatStore). */
  webChat?: WebChatStore;
}

// Node singletons, cached by resolved DB path exactly like the pre-refactor
// getConfigStore: reuse while the path is stable, close-and-reopen when env
// changes it (tests move SLACK_STATE_DB_PATH/TAG_DB_PATH between cases).
interface CachedStore<T extends { close?(): void }> {
  path: string;
  store: T;
}

let cachedConfigStore: CachedStore<SqliteConfigStore> | undefined;
let cachedIdentityStore: CachedStore<SqliteIdentityStore> | undefined;
let cachedSnapshotStore: CachedStore<SqliteAgentSnapshotStore> | undefined;
let cachedSlackStateStore: CachedStore<SqliteSlackStateStore> | undefined;
let cachedSettingsStore: CachedStore<ConnectionSecretSettingsStore> | undefined;
let cachedMemoryStore: CachedStore<SqliteMemoryStateStore> | undefined;
let cachedRoutineStore: CachedStore<SqliteRoutineStore> | undefined;
let cachedUsageStore: CachedStore<SqliteUsageStore> | undefined;
let cachedWorkStore: CachedStore<SqliteWorkStore> | undefined;
let cachedBoardStore: CachedStore<BoardStore & { close(): void }> | undefined;
let cachedManagementStore: CachedStore<SqliteManagementStore> | undefined;
let cachedWebChatStore: CachedStore<WebChatStore & { close(): void }> | undefined;

/** Close process-local Node stores without opening another database path. */
export function closeNodeStateStores(): void {
  if (isCloudflareTarget()) return;
  cachedConfigStore?.store.close();
  cachedIdentityStore?.store.close();
  cachedSnapshotStore?.store.close();
  cachedSlackStateStore?.store.close();
  cachedSettingsStore?.store.close();
  cachedMemoryStore?.store.close();
  cachedRoutineStore?.store.close();
  cachedUsageStore?.store.close();
  cachedWorkStore?.store.close();
  cachedBoardStore?.store.close();
  cachedManagementStore?.store.close();
  cachedWebChatStore?.store.close();
  cachedConfigStore = undefined;
  cachedIdentityStore = undefined;
  cachedSnapshotStore = undefined;
  cachedSlackStateStore = undefined;
  cachedSettingsStore = undefined;
  cachedMemoryStore = undefined;
  cachedRoutineStore = undefined;
  cachedUsageStore = undefined;
  cachedWorkStore = undefined;
  cachedBoardStore = undefined;
  cachedManagementStore = undefined;
  cachedWebChatStore = undefined;
}

function nodeCached<T extends { close(): void }>(
  cached: CachedStore<T> | undefined,
  create: (path: string) => T,
): CachedStore<T> {
  const path = resolveStateDbPath();
  if (cached?.path === path) {
    return cached;
  }
  cached?.store.close();
  return { path, store: create(path) };
}

/** A stub per call (validated now, so a wiring bug still fails at construction). */
function freshTagStateStubs(env: PlatformEnv | undefined): FreshTagStateStubs {
  tagStateStub(env);
  return new FreshTagStateStubs(() => tagStateStub(env));
}

// On Cloudflare the factories return fresh Durable Object RPC proxies instead
// of process singletons: the stub is per-env (bindings are request-scoped on
// the worker side) and cheap to mint, while the DO behind it is the real
// singleton — `tagStateStub` (state-rpc.ts) resolves the one named instance
// and throws a wiring-bug error when `env`/TAG_STATE is missing.

export function getConfigStore(env?: PlatformEnv): ConfigStore {
  if (isCloudflareTarget()) {
    return new CfConfigStore(freshTagStateStubs(env), env);
  }
  cachedConfigStore = nodeCached(cachedConfigStore, (path) => new SqliteConfigStore(path, agentRoutineDeletion));
  return cachedConfigStore.store;
}

export function getIdentityStore(env?: PlatformEnv): IdentityStore {
  if (isCloudflareTarget()) {
    return new CfIdentityStore(freshTagStateStubs(env));
  }
  cachedIdentityStore = nodeCached(
    cachedIdentityStore,
    (path) => new SqliteIdentityStore(path),
  );
  return cachedIdentityStore.store;
}

/** Durable encrypted-credential write dependencies for the current target. */
export function getSlackCredentialDependencies(
  env?: PlatformEnv,
): SlackCredentialDependencies {
  return {
    state: getIdentityStore(env),
    keyring: loadCredentialKeyring(env),
  };
}

/** Lazy read dependencies so a missing live Worker slot can enter recovery_only. */
export function getSlackCredentialResolutionDependencies(
  env?: PlatformEnv,
): SlackCredentialResolutionDependencies {
  return {
    state: getIdentityStore(env),
    ...(env ? { env } : {}),
  };
}

export function getAgentSnapshotStore(env?: PlatformEnv): AgentSnapshotStore {
  if (isCloudflareTarget()) {
    return new CfAgentSnapshotStore(freshTagStateStubs(env));
  }
  cachedSnapshotStore = nodeCached(
    cachedSnapshotStore,
    (path) => new SqliteAgentSnapshotStore(path),
  );
  return cachedSnapshotStore.store;
}

export function getSlackStateStore(env?: PlatformEnv): SlackStateStore {
  if (isCloudflareTarget()) {
    return new CfSlackStateStore(freshTagStateStubs(env));
  }
  cachedSlackStateStore = nodeCached(
    cachedSlackStateStore,
    (path) => new SqliteSlackStateStore(path),
  );
  return cachedSlackStateStore.store;
}

/** Connection secrets in it live in the encrypted realm under `env`'s keyring (connection-secret-store.ts). */
export function getSettingsStore(env?: PlatformEnv): ConnectionSecretSettingsStore {
  if (isCloudflareTarget()) {
    return withConnectionSecretCustody(new CfSettingsStore(freshTagStateStubs(env)), connectionSecretCustody(env));
  }
  // Node serves one standalone installation: one store, one keyring file beside it.
  cachedSettingsStore = nodeCached(cachedSettingsStore, (path) =>
    withConnectionSecretCustody(new SqliteSettingsStore(path), connectionSecretCustody(undefined)));
  return cachedSettingsStore.store;
}

export function getMemoryStateStore(env?: PlatformEnv): MemoryStateStore {
  if (isCloudflareTarget()) {
    return new CfMemoryStateStore(freshTagStateStubs(env));
  }
  cachedMemoryStore = nodeCached(
    cachedMemoryStore,
    (path) => new SqliteMemoryStateStore(path),
  );
  return cachedMemoryStore.store;
}

export function getRoutineStore(env?: PlatformEnv): RoutineStore {
  if (isCloudflareTarget()) {
    return new CfRoutineStore(freshTagStateStubs(env));
  }
  cachedRoutineStore = nodeCached(
    cachedRoutineStore,
    (path) => new SqliteRoutineStore(path),
  );
  return cachedRoutineStore.store;
}

export function getUsageStore(env?: PlatformEnv): UsageStore {
  if (isCloudflareTarget()) {
    return new CfUsageStore(freshTagStateStubs(env));
  }
  cachedUsageStore = nodeCached(
    cachedUsageStore,
    (path) => new SqliteUsageStore(path),
  );
  return cachedUsageStore.store;
}

export function getWorkStore(env?: PlatformEnv): WorkStore {
  if (isCloudflareTarget()) {
    return new CfWorkStore(freshTagStateStubs(env));
  }
  cachedWorkStore = nodeCached(
    cachedWorkStore,
    (path) => new SqliteWorkStore(path, {
      onExpiredSubmission(db, runId) {
        // The cached Slack store owns a different SQLite connection.
        // Attach existing rows only, under Work's write transaction.
        // Only ledger jobs qualify. Web Chat's cached checks are legacy-only.
        if (tableExists(db, 'turn_jobs')) new TurnJobStoreLogic(attachStateDb(db)).holdExpiredWorkspaceTurn(runId);
      },
    }),
  );
  return cachedWorkStore.store;
}

let boardWriteListener: (() => void) | undefined;

/** Node has no alarm: the running relay listens for board writes, which may arm a Slack post, and wakes to deliver it. */
export function onNodeBoardWrite(listener: (() => void) | undefined): void {
  boardWriteListener = listener;
}

export function getBoardStore(env?: PlatformEnv): BoardStore {
  if (isCloudflareTarget()) {
    return new CfBoardStore(freshTagStateStubs(env));
  }
  cachedBoardStore = nodeCached(
    cachedBoardStore,
    (path) => lazyBoardStore(
      () => import('../board/store.ts').then(({ SqliteBoardStore }) => new SqliteBoardStore(path)),
      () => boardWriteListener?.(),
    ),
  );
  return cachedBoardStore.store;
}

export function getManagementStore(env?: PlatformEnv): ManagementStore {
  if (isCloudflareTarget()) {
    return new CfManagementStore(freshTagStateStubs(env));
  }
  cachedManagementStore = nodeCached(
    cachedManagementStore,
    (path) => new SqliteManagementStore(path),
  );
  return cachedManagementStore.store;
}

/** Web conversations. The Node store opens on its first call, so its SQL loads with the first web chat. */
export function getWebChatStore(env?: PlatformEnv): WebChatStore {
  if (isCloudflareTarget()) {
    return new CfWebChatStore(freshTagStateStubs(env));
  }
  cachedWebChatStore = nodeCached(cachedWebChatStore, (path) => {
    let opened: SqliteWebChatStore | undefined;
    const open = async () => {
      const { SqliteWebChatStore } = await import('../web-chat/store.ts');
      return opened ??= new SqliteWebChatStore(path);
    };
    return {
      execute: async (request) => (await open()).execute(request),
      panel: async (request) => (await open()).panel!(request),
      sweepFiles: async (at) => (await open()).sweepFiles!(at),
      close: () => opened?.close(),
    };
  });
  return cachedWebChatStore.store;
}

/**
 * The installation's test runs, which only a deployment serving many
 * installations serves: the run's instance is erased with the host erase.
 */
export function getTestRunStore(env?: PlatformEnv): TestRunStore | undefined {
  return isCloudflareTarget() && deploymentServesManyInstallations(env)
    ? new CfTestRunStore(freshTagStateStubs(env))
    : undefined;
}

export function getNodeGatewayInboxStore(): SqliteGatewayInboxStore {
  if (isCloudflareTarget()) {
    throw new Error('The Node gateway inbox is unavailable on Cloudflare.');
  }
  getSlackStateStore();
  return cachedSlackStateStore!.store.gatewayInboxStore();
}

export async function readRuntimeDrainStatus(env?: PlatformEnv): Promise<RuntimeDrainStatus> {
  if (isCloudflareTarget()) {
    const result = await tagStateStub(env).runtimeDrainStatus();
    if (!result.ok) {
      throw new Error(`Runtime drain state is unavailable (${result.error.code}).`);
    }
    return result.value;
  }

  const [turnJobs, executingRuns, admittingOrRunningRoutineOccurrences] = await Promise.all([
    getSlackStateStore(env).runtimeDrainCounts(),
    getWorkStore(env).countExecutingRuns(),
    getRoutineStore(env).countAdmittingOrRunningOccurrences(),
  ]);
  const categories = {
    ...turnJobs,
    ...getNodeGatewayInboxStore().runtimeDrainCounts(),
    executingRuns,
    admittingOrRunningRoutineOccurrences,
  };
  return buildRuntimeDrainStatus(categories);
}

/**
 * Resolve every store a request handler needs in one call. Handlers pass their
 * platform env through (`c.env` in routes); on Node it is ignored.
 */
export function resolveStores(env?: PlatformEnv): AppStores {
  return {
    identity: getIdentityStore(env),
    config: getConfigStore(env),
    snapshots: getAgentSnapshotStore(env),
    slackState: getSlackStateStore(env),
    settings: getSettingsStore(env),
    memory: getMemoryStateStore(env),
    routines: getRoutineStore(env),
    usage: getUsageStore(env),
    work: getWorkStore(env),
    board: getBoardStore(env),
    management: getManagementStore(env),
    webChat: getWebChatStore(env),
  };
}
