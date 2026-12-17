import type {
  TurnProgress,
  TurnPullRequestProgress,
} from '../config/state-rpc.ts';
import { SANDBOX_PACKAGE_REGISTRY_HOSTS } from '../config/sandbox-settings.ts';
import type { RepositoryGrant } from '../config/types.ts';
import { validEnabledRepositoryGrants } from './egress-handler.ts';

const SANDBOX_EGRESS_POLICY_STORAGE_KEY = 'chickpea.sandbox.egress-policy.v2';
const SANDBOX_TURN_ID_STORAGE_KEY = 'chickpea.sandbox.turn-id.v1';
const SANDBOX_TURN_PROGRESS_STORAGE_KEY = 'chickpea.sandbox.turn-progress.v1';

/**
 * What the turn-id slot of a native engine's host holds (native/engine-grant.ts).
 * The workspace path already reads that slot wherever it must refuse such an
 * object, so refusing one costs a workspace turn no read. No turn has this ID.
 */
const ENGINE_HOST_TURN_ID = 'chickpea:engine-host';

/**
 * How a turn's container reaches its repositories: `app` with the GitHub
 * App's write token, `app_read` (a practice run) with a read-only token and
 * only requests that surely read, and only GET and HEAD to the registries. A
 * release before `app_read` reads a policy that names it as empty: it denies
 * all GitHub egress, while its registry handler keeps its usual methods.
 */
export type SandboxCredentialMode = 'app' | 'app_read';

const SANDBOX_CREDENTIAL_MODES: ReadonlySet<unknown> = new Set<SandboxCredentialMode>(['app', 'app_read']);

export interface SandboxEgressPolicy {
  grants: RepositoryGrant[];
  mode: SandboxCredentialMode | null;
  /**
   * The package registries the turn may reach, from the sandbox settings it
   * resolved, so a registry request reads no settings store. Absent outside
   * a configured turn and on a policy an earlier release stored.
   */
  packageRegistryHosts?: string[];
}

export interface SandboxEgressPolicyInput {
  grants: readonly RepositoryGrant[];
  mode: SandboxCredentialMode;
  packageRegistryHosts?: readonly string[];
}

/** What a Sandbox answers its egress handlers in one call. */
export interface SandboxEgressContext {
  /** The installation the Sandbox serves: absent on standalone, and when it cannot tell. */
  installationId?: string;
  turnId?: string;
  /** A native engine's host: it reaches no registry and no GitHub. */
  engine?: true;
  policy: SandboxEgressPolicy;
}

export interface SandboxPolicyStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}

const EMPTY_EGRESS_POLICY: SandboxEgressPolicy = {
  grants: [],
  mode: null,
};

/**
 * Durable policy and turn state shared by the Cloudflare Sandbox DO methods.
 * Kept target-neutral so mode-switch and cross-turn races are unit-testable
 * without importing the Workers runtime.
 */
export class SandboxPolicyState {
  constructor(private readonly storage: SandboxPolicyStorage) {}

  async prepareTurn(turnId: string): Promise<void> {
    const previousTurnId = await this.getTurnId();
    if (previousTurnId === ENGINE_HOST_TURN_ID || turnId === ENGINE_HOST_TURN_ID) throw new Error('An engine host opens no workspace turn.');
    // The same turn preparing again is a replayed activation (a retried
    // coordinator re-acquiring its workspace while its worker still runs).
    // The stored policy is that turn's own, and configureEgress replaces it
    // with freshly resolved grants in one write; clearing it here would only
    // refuse the running worker's push in between.
    if (previousTurnId === turnId) return;
    // Revoke the prior turn's policy before current grants are resolved. The
    // mode is cleared with the grants so no credential can pair with stale scope.
    await this.storage.put(SANDBOX_EGRESS_POLICY_STORAGE_KEY, EMPTY_EGRESS_POLICY);
    await this.storage.put(SANDBOX_TURN_ID_STORAGE_KEY, turnId);
    await this.storage.put<TurnProgress>(SANDBOX_TURN_PROGRESS_STORAGE_KEY, {});
  }

  async configureEgress(
    input: SandboxEgressPolicyInput,
    turnId: string,
  ): Promise<void> {
    const policy: SandboxEgressPolicy = {
      grants: validEnabledRepositoryGrants(input.grants).map(copyRepositoryGrant),
      mode: input.mode,
      ...(input.packageRegistryHosts
        ? { packageRegistryHosts: supportedRegistryHosts(input.packageRegistryHosts) }
        : {}),
    };
    await this.prepareTurn(turnId);
    await this.storage.put(SANDBOX_EGRESS_POLICY_STORAGE_KEY, policy);
  }

  /**
   * Close the turn's credential window. The container can stay warm between
   * turns, so a process left running in it must not keep the last turn's
   * GitHub grants. The turn id and progress stay for retry/recovery reads.
   */
  async revokeEgress(): Promise<void> {
    await this.storage.put(SANDBOX_EGRESS_POLICY_STORAGE_KEY, EMPTY_EGRESS_POLICY);
  }

  async getEgressPolicy(): Promise<SandboxEgressPolicy> {
    const stored = await this.storage.get<unknown>(SANDBOX_EGRESS_POLICY_STORAGE_KEY);
    if (!isSandboxEgressPolicy(stored)) {
      return { ...EMPTY_EGRESS_POLICY, grants: [] };
    }
    return {
      grants: validEnabledRepositoryGrants(stored.grants).map(copyRepositoryGrant),
      mode: stored.mode,
      ...(stored.packageRegistryHosts
        ? { packageRegistryHosts: supportedRegistryHosts(stored.packageRegistryHosts) }
        : {}),
    };
  }

  async getTurnId(): Promise<string | undefined> {
    return this.storage.get<string>(SANDBOX_TURN_ID_STORAGE_KEY);
  }

  /**
   * Make this object a native engine's host, for good. False for an object
   * that ever opened a workspace turn, whose container holds a checkout.
   */
  async claimEngineHost(): Promise<boolean> {
    const turnId = await this.getTurnId();
    if (turnId === undefined) await this.storage.put(SANDBOX_TURN_ID_STORAGE_KEY, ENGINE_HOST_TURN_ID);
    return turnId === undefined || turnId === ENGINE_HOST_TURN_ID;
  }

  /** The turn and its policy, for an egress handler; the caller adds the installation. */
  async egressContext(): Promise<Omit<SandboxEgressContext, 'installationId'>> {
    const [turnId, policy] = await Promise.all([this.getTurnId(), this.getEgressPolicy()]);
    if (turnId === ENGINE_HOST_TURN_ID) return { engine: true, policy };
    return { ...(turnId ? { turnId } : {}), policy };
  }

  async getTurnProgress(): Promise<TurnProgress> {
    return (
      (await this.storage.get<TurnProgress>(SANDBOX_TURN_PROGRESS_STORAGE_KEY)) ?? {}
    );
  }

  async recordPullRequestProgress(
    pullRequest: TurnPullRequestProgress,
    capturedTurnId: string,
  ): Promise<boolean> {
    if ((await this.getTurnId()) !== capturedTurnId) return false;
    const current = await this.getTurnProgress();
    if (current.pullRequest) return false;
    // Re-check after reading progress so a turn reset that interleaved at an
    // await boundary cannot receive the prior turn's late GitHub response.
    if ((await this.getTurnId()) !== capturedTurnId) return false;
    await this.storage.put<TurnProgress>(SANDBOX_TURN_PROGRESS_STORAGE_KEY, {
      ...current,
      pullRequest,
    });
    return true;
  }
}

/** Bind stored policy to the live GitHub connection: both credential modes mint through the App. */
export function sandboxEgressGrantsForMode(
  policy: SandboxEgressPolicy,
  liveMode: 'app' | 'none',
): RepositoryGrant[] | undefined {
  if (policy.mode === null || liveMode !== 'app') return undefined;
  return validEnabledRepositoryGrants(policy.grants);
}

function isSandboxEgressPolicy(value: unknown): value is SandboxEgressPolicy {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<SandboxEgressPolicy>;
  if (candidate.mode !== null && !SANDBOX_CREDENTIAL_MODES.has(candidate.mode)) {
    return false;
  }
  return (
    Array.isArray(candidate.grants) &&
    candidate.grants.every(isRepositoryGrant) &&
    (candidate.packageRegistryHosts === undefined ||
      (Array.isArray(candidate.packageRegistryHosts) &&
        candidate.packageRegistryHosts.every((host) => typeof host === 'string')))
  );
}

/** Only the curated registries ever reach a policy, whatever a caller passed. */
function supportedRegistryHosts(hosts: readonly string[]): string[] {
  const supported = new Set<string>(SANDBOX_PACKAGE_REGISTRY_HOSTS);
  return [...new Set(hosts)].filter((host) => supported.has(host));
}

function isRepositoryGrant(value: unknown): value is RepositoryGrant {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<RepositoryGrant>;
  return (
    typeof candidate.id === 'string' &&
    (typeof candidate.installationId === 'number' ||
      candidate.installationId === null) &&
    typeof candidate.accountLogin === 'string' &&
    typeof candidate.fullName === 'string' &&
    (candidate.allRepos === undefined ||
      typeof candidate.allRepos === 'boolean') &&
    typeof candidate.enabled === 'boolean'
  );
}

function copyRepositoryGrant(grant: RepositoryGrant): RepositoryGrant {
  return {
    id: grant.id,
    installationId: grant.installationId,
    accountLogin: grant.accountLogin,
    fullName: grant.fullName,
    ...(grant.allRepos === undefined ? {} : { allRepos: grant.allRepos }),
    enabled: grant.enabled,
  };
}
