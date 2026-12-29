import { bindEngineEnv } from '../config/installation-admission.ts';
import {
  connectionSecretCustody,
  type ConnectionSecretCustody,
  type CustodySettingsStore,
  withConnectionSecretCustody,
} from '../config/connection-secret-store.ts';
import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import { lazyBoardStore } from '../board/lazy.ts';
import { installBoardSchema } from '../board/schema.ts';
import type { BoardStoreLogic } from '../board/store.ts';
import { onboardingJourneyStart } from '../config/onboarding-state.ts';
import { SettingsStoreLogic } from '../config/settings-store.ts';
import { SnapshotStoreLogic } from '../config/snapshot-store.ts';
import { promiseBackedStatePort } from '../config/local-state-port.ts';
import type { AppStores, PlatformEnv } from '../config/state-backend.ts';
import { ConfigStoreLogic } from '../config/store.ts';
import {
  InstallationBindingLogic,
  storeInstallationIdentity,
} from '../identity/installation-binding.ts';
import { IdentityStoreLogic } from '../identity/store.ts';
import { ManagementStoreLogic } from '../management/store.ts';
import { TestRunStoreLogic } from '../management/test-runs.ts';
import { MemoryStoreLogic } from '../memory/store.ts';
import { agentRoutineDeletion, RoutineStoreLogic } from '../routines/store.ts';
import { SlackStateLogic } from '../slack/claim-store.ts';
import { localSlackStateStore } from '../slack/local-state-store.ts';
import { GatewayInboxStoreLogic } from '../slack/gateway/inbox.ts';
import { SlackRunPresentationStoreLogic } from '../slack/run-presentations.ts';
import type { TurnJob } from '../slack/turn-job-types.ts';
import { TurnJobStoreLogic } from '../slack/turn-jobs.ts';
import { UiSurfaceStoreLogic } from '../slack/ui/surface-store.ts';
import { UsageStoreLogic } from '../usage/store.ts';
import { drainUnsharedWebChatFiles } from '../web-chat/file-sweep.ts';
import { installWebChatSchema } from '../web-chat/schema.ts';
import type { WebChatStoreLogic } from '../web-chat/store.ts';
import type { WebChatStore } from '../web-chat/types.ts';
import { WorkStoreLogic } from '../work/store.ts';
import { InstallationObjectInventoryLogic } from './object-inventory.ts';
import { attachStateDb } from './schema-lifecycle.ts';
import type { StateDb } from './state-db.ts';

/** Every store of the Cloudflare state Durable Object (`TagStateStore`), over its one database. */
export interface TagStateStores {
  installationBinding: InstallationBindingLogic;
  objectInventory: InstallationObjectInventoryLogic;
  identity: IdentityStoreLogic;
  config: ConfigStoreLogic;
  snapshots: SnapshotStoreLogic;
  slack: SlackStateLogic;
  settings: SettingsStoreLogic;
  turnJobs: TurnJobStoreLogic;
  gatewayInbox: GatewayInboxStoreLogic;
  presentations: SlackRunPresentationStoreLogic;
  uiSurfaces: UiSurfaceStoreLogic;
  memory: MemoryStoreLogic;
  routines: RoutineStoreLogic;
  usage: UsageStoreLogic;
  work: WorkStoreLogic;
  /**
   * The Work Board's tasks, timeline, event log and Slack outbox (src/board),
   * loaded on first use; its tables install with the other stores'.
   */
  board: () => Promise<BoardStoreLogic>;
  /**
   * Runs after each board write through this store's own ports
   * (localGatewayAppStores), such as an answer saved from the gateway's inbox:
   * the write may arm a Slack post, and the state Durable Object arms its
   * alarm for it, as it does for a write by RPC.
   */
  afterBoardWrite?: () => Promise<void>;
  management: ManagementStoreLogic;
  /** Web conversations (src/web-chat), loaded on first use; their tables install with the other stores'. */
  webChat: () => Promise<WebChatStoreLogic>;
  /** Drops web chat files no message shared within a day (src/web-chat/file-sweep.ts), and answers how many. */
  sweepWebChatFiles: (at: number) => number;
  /** Test runs, over the management table and the usage store (management/test-runs.ts). */
  testRuns: TestRunStoreLogic;
  /** How this state store's own settings ports keep connection secrets: under its installation's env. */
  connectionSecretCustody: ConnectionSecretCustody;
}

/**
 * Build the state Durable Object's stores over its database. Same
 * construction order as the node backend: each logic class creates its own
 * tables (and the config store runs migrations + seedOnce), so a fresh store
 * is fully seeded before it answers its first RPC. Kept free of
 * `cloudflare:workers` so tests build the same set over Node SQLite.
 */
export function buildTagStateStores(
  db: StateDb,
  env: PlatformEnv,
  options: { gatewayLeaseOwner: string; afterBoardWrite?: () => Promise<void>; afterEngineStop?: () => void },
): TagStateStores {
  bindEngineEnv(db, env);
  const installationBinding = new InstallationBindingLogic(db, env);
  const objectInventory = new InstallationObjectInventoryLogic(db, env);
  const stores = {
    installationBinding,
    objectInventory,
    identity: new IdentityStoreLogic(db, {
      installation: () => storeInstallationIdentity(installationBinding, env),
      // A hosted sign-up's guided onboarding starts as the person signing up
      // becomes the first Owner, with Slack already connected by the host.
      ...(deploymentServesManyInstallations(env)
        ? {
            ownerClaimed: ({ at, resolution }) => {
              stores.settings.applySettingsPatch(onboardingJourneyStart(at).patch);
              stores.management.claimIntroduction({
                organizationId: resolution.membership.organizationId,
                userId: resolution.user.id,
                workspaceId: resolution.binding.slackTeamId,
                slackUserId: resolution.binding.slackUserId,
                trigger: 'first_owner',
                at,
              });
            },
          }
        : {}),
    }),
    config: new ConfigStoreLogic(db, agentRoutineDeletion),
    snapshots: new SnapshotStoreLogic(db),
    slack: new SlackStateLogic(db),
    settings: new SettingsStoreLogic(db),
    turnJobs: new TurnJobStoreLogic(db, Date.now, objectInventory),
    gatewayInbox: new GatewayInboxStoreLogic(db, Date.now, {}, { leaseOwner: options.gatewayLeaseOwner }),
    presentations: new SlackRunPresentationStoreLogic(db),
    uiSurfaces: new UiSurfaceStoreLogic(db),
    memory: new MemoryStoreLogic(db),
    routines: new RoutineStoreLogic(db, Date.now, objectInventory, options.afterEngineStop),
    usage: new UsageStoreLogic(db),
    management: new ManagementStoreLogic(db),
    board: boardLoader(db),
    webChat: webChatLoader(db),
    sweepWebChatFiles: (at) => drainUnsharedWebChatFiles(db, at),
    ...(options.afterBoardWrite ? { afterBoardWrite: options.afterBoardWrite } : {}),
    connectionSecretCustody: connectionSecretCustody(env),
  } as Omit<TagStateStores, 'work' | 'testRuns'>;
  return {
    ...stores,
    testRuns: new TestRunStoreLogic(db, stores.usage),
    work: new WorkStoreLogic(db, {
      onExpiredSubmission(_db, runId) { stores.turnJobs.holdExpiredWorkspaceTurn(runId); },
      env: {
        TAG_RUN_BODY_RETENTION_DAYS:
          typeof env.TAG_RUN_BODY_RETENTION_DAYS === 'string'
            ? env.TAG_RUN_BODY_RETENTION_DAYS
            : undefined,
      },
    }),
  };
}

/** The public store ports over a state store's own logic, for work it runs itself. */
export function localGatewayAppStores(stores: TagStateStores): AppStores {
  // Store logic methods are synchronous inside the owning DO, while every
  // public port is Promise-shaped. Adapt the methods instead of casting them:
  // callers may attach `.catch(...)` directly rather than awaiting first.
  return {
    identity: promiseBackedStatePort(stores.identity),
    config: promiseBackedStatePort(stores.config),
    snapshots: promiseBackedStatePort(stores.snapshots),
    slackState: localSlackStateStore(stores),
    settings: localSettingsPort(stores),
    memory: promiseBackedStatePort(stores.memory),
    routines: promiseBackedStatePort(stores.routines),
    usage: promiseBackedStatePort(stores.usage),
    work: promiseBackedStatePort(stores.work),
    board: lazyBoardStore(stores.board, stores.afterBoardWrite),
    management: promiseBackedStatePort(stores.management),
    webChat: localWebChatStore(stores),
  } as unknown as AppStores;
}

/** This state store's own web conversations, as the port the web conversation client writes through. */
export function localWebChatStore(stores: Pick<TagStateStores, 'webChat'>): WebChatStore {
  return {
    execute: async (request) => (await stores.webChat()).execute(request),
    panel: async (request) => (await stores.webChat()).panel(request),
  };
}

function webChatLoader(db: StateDb): () => Promise<WebChatStoreLogic> {
  installWebChatSchema(db);
  let loading: Promise<WebChatStoreLogic> | undefined;
  return () => loading ??= import('../web-chat/store.ts').then(
    ({ WebChatStoreLogic }) => new WebChatStoreLogic(attachStateDb(db)),
    (error: unknown) => {
      loading = undefined;
      throw error;
    },
  );
}

function boardLoader(db: StateDb): () => Promise<BoardStoreLogic> {
  installBoardSchema(db);
  let loading: Promise<BoardStoreLogic> | undefined;
  return () => loading ??= import('../board/store.ts').then(
    ({ BoardStoreLogic }) => new BoardStoreLogic(attachStateDb(db)),
    (error: unknown) => {
      loading = undefined;
      throw error;
    },
  );
}

/** This state store's own settings, as a public store port that keeps connection secrets encrypted. */
export function localSettingsPort(stores: Pick<TagStateStores, 'settings' | 'connectionSecretCustody'>) {
  return withConnectionSecretCustody(
    promiseBackedStatePort(stores.settings) as unknown as CustodySettingsStore,
    stores.connectionSecretCustody,
  );
}

/** Enqueues a turn admitted inside this state store into its own queue. */
export function localTurnEnqueue(stores: Pick<TagStateStores, 'turnJobs'>) {
  return async (job: TurnJob) => {
    stores.turnJobs.enqueue(job);
    return { ok: true as const, value: null };
  };
}
