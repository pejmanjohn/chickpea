import type { AgentEditor } from '../config/store.ts';
import { isRecord } from '../security/content-validation.ts';
import { sha256Hex } from '../security/digest.ts';
import type { AuthPrincipal } from '../auth/types.ts';
import { canEditAgent, canManageOwnedResource, requirePermission, AuthorizationError } from '../auth/permissions.ts';
import {
  finishConnectorSecretCleanup,
  saveConnectionAccountSecret,
  stageConnectorSettingCleanup,
  tombstoneConnectionAccountSecret,
  v2Policy,
} from '../config/connector-secrets.ts';
import {
  apiOAuthSettingKeys,
  connectionAccountIdFromOAuthRef,
  connectionAccountOAuthRef,
  deleteApiOAuthSettings,
} from '../config/api-oauth.ts';
import { deleteMcpOAuthSettings, mcpOAuthSettingKeys } from '../config/mcp-oauth.ts';
import { finishMcpSecretCleanup, stageMcpSecretCleanup } from '../config/mcp-secrets.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { ConfigStore } from '../config/store.ts';
import {
  AgentRevisionConflictError,
  AgentStillReferencedError,
  ConnectionAccountRevisionConflictError,
  ManagedRemoteAccountAlreadyUsedError,
  ManagedSignInGroupConflictError,
} from '../config/errors.ts';
import { signInGroupKey, signInGroupPolicy } from '../config/sign-in-group.ts';
import type {
  AgentConnectionBinding,
  AgentConnectionBindingInput,
  AgentScheduleReference,
  ConnectionAccount,
  ConnectionAccountApiPolicy,
  ConnectionAccountInput,
  ConnectionAccountManagedPolicy,
  ConnectionAccountMcpPolicy,
  ConnectionAccountPolicy,
  ConnectionAttention,
  ConnectionAttentionCode,
  ManagedAccountResourceConstraints,
  ManagedBindingResourceConstraints,
  ManagedResourceSelection,
  ManagedSignIn,
  McpConnectionIdentity,
} from '../config/types.ts';
import { MAX_MANAGED_RESOURCE_SELECTIONS_PER_KEY, resourceConstraintsUnreadable } from '../config/types.ts';
import type { ConnectionAccountView } from './types.ts';
import { isReachKey } from './agent-reach.ts';
import type { ProductTelemetryCapture } from '../telemetry/client.ts';
import { sameMcpServerUrl } from '../config/mcp-url.ts';
import type {
  ManagedConnectionProvider,
  ManagedConnectionProviderRegistry,
  ManagedConnectionValidationResult,
  ManagedPageListing,
} from './managed.ts';
import {
  MANAGED_CONNECTOR_CATALOG,
  type ManagedAccessLane,
  type ManagedConnectorCatalog,
  type ManagedConnectorHeader,
  intersectManagedResourceConstraints,
  managedAccessLane,
  projectManagedResourceHandles,
} from './catalog/index.ts';
import {
  projectEffectiveConnectionAccounts,
  projectRecoverableConnectionAccounts,
} from './runtime.ts';
import {
  MAX_NOTION_PAGES,
  pageRoots,
  parseNotionId,
  readAgentPageChoice,
  writeAgentPageChoice,
  notionPageHandle,
  type NotionId,
  type NotionListedPage,
  type NotionPageListing,
} from './notion-pages.ts';
import {
  ManagedSignInMixError,
  providerNamedPerson,
  signInMix,
  signInMixRefusal,
  signInSigner,
} from './sign-in-mix.ts';
import { ConnectionKeyShapeUnsupportedError } from './errors.ts';
import type {
  AgentFileChoice,
  AgentFileSearch,
  AgentFiles,
  GoogleFileConnection,
} from './google-file-picker.ts';
import { connectionReason } from './health-view.ts';
import { sendableByThisBuild } from './key-sending.ts';
import { managedPrincipalRef } from './managed-principal.ts';

export interface ConnectionAccountServiceDependencies {
  config: ConfigStore;
  settings: SettingsStore;
  /** The providers, or how to resolve them when an account first needs one. */
  managedProviders?: ManagedConnectionProviderRegistry | (() => Promise<ManagedConnectionProviderRegistry>);
  managedCatalog?: ManagedConnectorCatalog;
  randomId?: () => string;
  productTelemetry?: ProductTelemetryCapture;
  telemetrySurface?: 'admin' | 'slack' | 'mcp' | 'other';
  /** The env the request runs in; it names the actor's remote principal. */
  platformEnv?: PlatformEnv;
}

/** A page an Agent may choose, as the browser sees it. */
export interface ChoosablePage {
  handle: string;
  kind: 'page' | 'database';
  label: string;
}

/** "All pages", or only the pages a choice names by handle. */
export type AgentPageChoice = { mode: 'all' } | { mode: 'only'; pages: readonly string[] };

interface AgentFileInput {
  principal: AuthPrincipal;
  agentId: string;
  connectionAccountId: string;
  signal?: AbortSignal;
}

/** A sign-in another Agent may use without signing in again. */
export interface ReusableSignIn {
  sourceConnectionId: string;
  /** The display name of whoever signed in, when Chickpea knows it. */
  signerName?: string;
  signedByYou: boolean;
  pages: ChoosablePage[];
  /** False when Notion had more pages than Chickpea lists. */
  complete: boolean;
  /** The Agents already using it. Only Owners and Admins may see their names. */
  agentIds: string[];
}

/** How one Agent's page-scoped connection is limited, and whether other Agents share its sign-in. */
export interface PageSummary {
  pageMode: 'all' | 'only';
  /** The pages this Agent can use, when Chickpea can count them. */
  pageCount?: number;
  /** The pages its sign-in shares, when the last sign-in listed them all. */
  sharedPageCount?: number;
  otherAgentIds: string[];
  /** The member whose sign-in it is; see signInSigner. */
  signerMembershipId?: string;
}

export class ManagedConnectionConflictError extends Error {
  readonly name = 'ManagedConnectionConflictError';
}

export class ConnectionScheduleConflictError extends Error {
  readonly name = 'ConnectionScheduleConflictError';
}

export class ConnectionCredentialEntryUnavailableError extends Error {
  readonly name = 'ConnectionCredentialEntryUnavailableError';
}

/**
 * Browser-safe projection shared by every Admin response carrying an account.
 * A page-scoped connector's grant titles are limited to the pages `binding`'s
 * Agent may reach; without its binding, none are sent. Page ids are never sent.
 */
export function toConnectionAccountView(
  account: ConnectionAccount,
  binding?: AgentConnectionBinding,
): ConnectionAccountView {
  const { secretRefId: _secretRefId, policy, ...safeAccount } = account;
  if (policy.kind !== 'managed') {
    const reason = connectionReason(account);
    return {
      ...safeAccount,
      policy,
      credentialConfigured: account.lifecycle === 'ready',
      ...(reason?.from === 'attention' ? { attentionNote: { summary: reason.summary, since: reason.since } } : {}),
    };
  }
  // Name each field sent, so a new policy field never reaches the browser by spread.
  const {
    kind, adapterId, toolkit, allowedCapabilities, grantSummary, oauthAttemptId, resourceConstraints,
  } = policy;
  const pageScoped = MANAGED_CONNECTOR_CATALOG.connector(toolkit)?.reach === 'notionPages';
  const choice = binding && readAgentPageChoice(binding.resourceConstraints);
  const chosen = choice && new Set(choice);
  const shown = (raw: string | undefined): boolean => {
    if (!pageScoped) return true;
    if (!binding) return false;
    const id = parseNotionId(raw);
    return !chosen || (id !== undefined && chosen.has(id));
  };
  return {
    ...safeAccount,
    policy: {
      kind,
      adapterId,
      toolkit,
      allowedCapabilities,
      ...(grantSummary
        ? {
            grantSummary: {
              items: grantSummary.items.filter(({ id }) => shown(id)).map(({ type, label }) => ({ type, label })),
              truncated: grantSummary.truncated,
            },
          }
        : {}),
      ...(oauthAttemptId ? { oauthAttemptId } : {}),
      ...(resourceConstraints
        ? {
            resourceConstraints: Object.fromEntries(
              Object.entries(resourceConstraints).map(([key, selections]) => [
                key,
                selections.map(({ handle, label }) => ({ handle, label })),
              ]),
            ),
          }
        : {}),
    },
    credentialConfigured: account.lifecycle === 'ready',
  };
}

/** A binding as the browser sees it, without what limits the Agent's reach or the names of what it reaches. */
export function toAgentConnectionBindingView(binding: AgentConnectionBinding): AgentConnectionBinding {
  const { resourceLabels: _labels, ...view } = binding;
  if (!binding.resourceConstraints) return view;
  return {
    ...view,
    resourceConstraints: Object.fromEntries(
      Object.entries(binding.resourceConstraints).filter(([key]) => !isReachKey(key)),
    ),
  };
}

export class ManagedConnectionProviderUnavailableError extends Error {
  readonly name = 'ManagedConnectionProviderUnavailableError';

  constructor(readonly adapterId: string) {
    super(`Managed connection provider ${adapterId} is unavailable`);
  }
}

/**
 * The provider was asked to delete the remote account and did not confirm it.
 * It may have deleted it anyway, so the account stays closed until a retry.
 */
export class ManagedConnectionRemoteRevokeError extends Error {
  readonly name = 'ManagedConnectionRemoteRevokeError';

  constructor(readonly adapterId: string, cause: unknown) {
    super(`Managed connection provider ${adapterId} did not delete the remote account`, { cause });
  }
}

/**
 * What a failed revoke leaves when it fails before Chickpea asks the provider
 * to delete the remote account. 'restore' puts the account and its schedules
 * back; 'stay_closed' leaves the account needs_attention. Once the provider
 * was asked, the account stays closed either way.
 */
export type RevokeFailureMode = 'restore' | 'stay_closed';

export class ManagedResourceSelectionError extends Error {
  readonly name = 'ManagedResourceSelectionError';

  constructor(readonly code: 'invalid' | 'stale' | 'unavailable', message: string) {
    super(message);
  }
}

/**
 * Why an Agent's choice of managed capabilities was refused. `read_sign_in`:
 * a write, on an account whose sign-in was issued to read only.
 */
export class ManagedCapabilityChoiceError extends Error {
  readonly name = 'ManagedCapabilityChoiceError';

  constructor(readonly code: 'unavailable' | 'empty' | 'not_allowed' | 'read_sign_in') {
    super(`Managed capability choice refused: ${code}`);
  }
}

/** The account is revoked, but its OAuth settings remain. Revoking again finishes the cleanup. */
export class ConnectionOAuthCleanupError extends Error {
  readonly name = 'ConnectionOAuthCleanupError';

  constructor(cause: unknown) {
    super('The connection is disconnected, but its stored sign-in remains. Retry to finish cleanup.', { cause });
  }
}

/**
 * After a revoke, a connection's OAuth settings (its client registration,
 * pending authorization and tokens) are deleted behind a durable cleanup
 * marker, so a retry after a failure finishes the job. Every revoke runs it,
 * as does a policy change that resets the credential.
 */
export async function deleteRevokedConnectionOAuthSettings(
  account: ConnectionAccount,
  env: PlatformEnv | undefined,
  settings: SettingsStore,
  agentEdit: import('../config/settings-store.ts').AgentSettingsEdit,
): Promise<void> {
  if (account.policy.kind === 'mcp' && account.policy.authMode === 'oauth') {
    const oauthRef = connectionAccountOAuthRef(account.id);
    await stageMcpSecretCleanup(oauthRef.agentId, mcpOAuthSettingKeys(oauthRef), settings);
    await deleteMcpOAuthSettings(oauthRef, settings, agentEdit);
    await finishMcpSecretCleanup(oauthRef.agentId, settings);
  } else if (account.policy.kind === 'api' && account.policy.authMode === 'oauth') {
    const oauthRef = connectionAccountOAuthRef(account.id);
    await stageConnectorSettingCleanup(oauthRef.agentId, apiOAuthSettingKeys(oauthRef), env, settings);
    await deleteApiOAuthSettings(oauthRef, settings, agentEdit);
    await finishConnectorSecretCleanup(oauthRef.agentId, env, settings);
  }
}

/** Whether a native account needs a stored credential or a sign-in before an Agent can use it. */
export function nativeCredentialRequired(
  policy: ConnectionAccountApiPolicy | ConnectionAccountMcpPolicy,
): boolean {
  return policy.kind === 'api' || policy.authMode !== 'none' ||
    (policy.credentialHeaderName !== undefined && policy.credentialOptional !== true);
}

export class ConnectionAccountService {
  constructor(private readonly dependencies: ConnectionAccountServiceDependencies) {}

  /**
   * Replace a native account's label and policy for the Agent it belongs to.
   * A policy whose credential no longer applies loses its stored credential
   * and OAuth tokens and waits for setup again. `promote`: the saved key
   * answered 2xx under the new policy, so the account becomes ready and gets
   * back the schedules its demotion paused.
   */
  async updateForAgent(input: {
    principal: AuthPrincipal;
    agentId: string;
    connectionAccountId: string;
    expectedRevision: number;
    label: string;
    policy: ConnectionAccountApiPolicy | ConnectionAccountMcpPolicy;
    identity?: McpConnectionIdentity;
    resetCredential: boolean;
    promote?: boolean;
  }): Promise<ConnectionAccount> {
    const { account, binding } = await this.requireAgentOwnedAccount(input);
    if (account.revision !== input.expectedRevision) {
      throw new ConnectionAccountRevisionConflictError(account.id, input.expectedRevision, account.revision);
    }
    if (account.policy.kind !== input.policy.kind || account.lifecycle === 'revoked') {
      throw new Error('Only a connected native account can change its policy');
    }
    const agentEdit = { agentId: input.agentId, editor: { kind: 'member' as const, membershipId: input.principal.membershipId } };
    // A kept key that changes slot family moves first, and back if the account write fails (R2, R3).
    const movesKey = !input.resetCredential && v2Policy(account.policy) !== v2Policy(input.policy);
    const keyMove = movesKey ? await import('../config/connection-key-move.ts') : undefined;
    await keyMove?.moveConnectionAccountKey(account.secretRefId, account.policy, input.policy, this.dependencies.settings, agentEdit);
    if (input.resetCredential) {
      await tombstoneConnectionAccountSecret(account.secretRefId, undefined, this.dependencies.settings, agentEdit);
      await deleteRevokedConnectionOAuthSettings(account, undefined, this.dependencies.settings, agentEdit);
    }
    const { identity: _identity, ...withoutIdentity } = account;
    const promote = input.promote === true && !input.resetCredential;
    let updated: ConnectionAccount;
    try {
      updated = await this.dependencies.config.putConnectionAccount({
        ...withoutIdentity,
        label: input.label,
        policy: input.policy,
        ...(input.identity ? { identity: input.identity } : {}),
        lifecycle: promote ? 'ready'
          : !input.resetCredential ? account.lifecycle
          : nativeCredentialRequired(input.policy) ? 'pending' : 'ready',
      }, account.revision, agentEdit.editor);
    } catch (error) {
      await keyMove?.moveConnectionAccountKey(account.secretRefId, input.policy, account.policy, this.dependencies.settings, agentEdit)
        .catch(() => undefined);
      throw error;
    }
    // Again: a key checked for the old destination may have landed meanwhile (checked-key-write.ts), and so
    // may an OAuth app's secret, which carries no attempt for the rotation to void.
    if (input.resetCredential) {
      await tombstoneConnectionAccountSecret(account.secretRefId, undefined, this.dependencies.settings, agentEdit);
      await deleteRevokedConnectionOAuthSettings(updated, undefined, this.dependencies.settings, agentEdit);
    }
    if (promote && account.lifecycle !== 'ready') {
      this.captureConnectionReady(account.lifecycle, updated, binding);
      await resumeSchedulesForReadyAccount(this.dependencies.config, updated.id);
    }
    return updated;
  }

  /**
   * Store the key a native account is waiting for and mark it ready, fenced on
   * the revision the caller read.
   */
  async setCredentialForAgent(input: {
    principal: AuthPrincipal;
    agentId: string;
    connectionAccountId: string;
    expectedRevision: number;
    credential: string;
  }): Promise<ConnectionAccount> {
    const { account, binding } = await this.requireAgentOwnedAccount(input);
    const { policy } = account;
    const awaitsCredential = account.lifecycle !== 'ready' && account.lifecycle !== 'revoked' && (
      policy.kind === 'api'
        ? policy.authMode === 'credential'
        : policy.kind === 'mcp' && policy.authMode !== 'oauth' &&
          (policy.authMode === 'bearer' || policy.credentialHeaderName !== undefined)
    );
    if (!awaitsCredential) {
      throw new ConnectionCredentialEntryUnavailableError(`Connection account ${account.id} is not waiting for a credential`);
    }
    if (account.revision !== input.expectedRevision) {
      throw new ConnectionAccountRevisionConflictError(account.id, input.expectedRevision, account.revision);
    }
    // A key for a shape this build doesn't send is never saved.
    if (policy.kind !== 'managed' && !sendableByThisBuild(policy)) throw new ConnectionKeyShapeUnsupportedError();
    await saveConnectionAccountSecret(account, input.credential, undefined, this.dependencies.settings, { agentId: input.agentId, editor: { kind: 'member', membershipId: input.principal.membershipId } });
    let ready: ConnectionAccount;
    try {
      ready = await this.dependencies.config.putConnectionAccount({ ...account, lifecycle: 'ready' }, account.revision, { kind: 'member', membershipId: input.principal.membershipId });
    } catch (error) {
      // After a lost revision race the slot may already hold another writer's key.
      if (!(error instanceof ConnectionAccountRevisionConflictError)) {
        await tombstoneConnectionAccountSecret(account.secretRefId, undefined, this.dependencies.settings, { agentId: input.agentId, editor: { kind: 'member', membershipId: input.principal.membershipId } })
          .catch((cleanupError: unknown) => {
            throw new AggregateError([error, cleanupError], 'Connection setup failed and its credential could not be removed');
          });
      }
      throw error;
    }
    this.captureConnectionReady(account.lifecycle, ready, binding);
    await resumeSchedulesForReadyAccount(this.dependencies.config, ready.id);
    return ready;
  }

  async createForAgent(input: {
    principal: AuthPrincipal;
    agentId: string;
    workspaceId: string;
    ownerKind: 'team' | 'member';
    providerId: string;
    label: string;
    purpose?: string;
    identity?: McpConnectionIdentity;
    policy: ConnectionAccountPolicy;
    credential?: string;
    /** A native account without its credential waits for a setup link (pending), not an Admin re-entry. */
    pendingSetup?: boolean;
    allowedCapabilities?: string[];
    resourceConstraints?: ManagedBindingResourceConstraints;
    /** The lane a managed sign-in's credential was issued on, when an authorization attempt made it. */
    issuedAccessLane?: ManagedAccessLane;
  }): Promise<{ account: ConnectionAccount; binding: AgentConnectionBinding }> {
    const agent = await this.dependencies.config.getAgent(input.agentId);
    if (!canEditAgent(input.principal, agent)) throw new AuthorizationError();
    const { account: accountInput, pages } = await this.prepareAccountCreation(input);
    const allowedCapabilities = accountInput.policy.kind === 'managed'
      ? [...(input.allowedCapabilities ?? accountInput.policy.allowedCapabilities)]
      : [...(input.allowedCapabilities ?? [])];
    const resourceConstraints = accountInput.policy.kind === 'managed'
      ? input.resourceConstraints ?? projectManagedResourceHandles(
          accountInput.policy.resourceConstraints,
        )
      : input.resourceConstraints ?? {};
    if (accountInput.policy.kind === 'managed') {
      const managedPolicy = accountInput.policy;
      const connector = this.catalog().connector(managedPolicy.toolkit);
      if (!connector || connector.providerId !== accountInput.providerId) {
        throw new Error('Managed connection connector is unavailable');
      }
      if (allowedCapabilities.some(
        (capability) => !managedPolicy.allowedCapabilities.includes(capability),
      )) {
        throw new Error('Managed connection binding exceeds the account capability ceiling');
      }
      const effectiveResources = intersectManagedResourceConstraints(
        connector,
        managedPolicy.resourceConstraints,
        resourceConstraints,
      );
      const pendingResourceSelection = Boolean(
        connector.resources?.length && Object.keys(resourceConstraints).length === 0,
      );
      if (effectiveResources === undefined && !pendingResourceSelection) {
        throw new Error('Managed connection resource selection is incomplete');
      }
      await this.assertManagedLaneAvailable({
        principal: input.principal,
        agentId: input.agentId,
        ownerKind: accountInput.ownerKind,
        adapterId: managedPolicy.adapterId,
        toolkit: managedPolicy.toolkit,
      });
      const group = await this.foldableSignIn({ ...accountInput, policy: managedPolicy }, connector);
      if (group) {
        return this.foldSignIn({
          group,
          account: { ...accountInput, policy: managedPolicy },
          binding: {
            agentId: input.agentId,
            connectionAccountId: accountInput.id,
            providerId: accountInput.providerId,
            allowedCapabilities,
            resourceConstraints,
            enabled: true,
          },
          ...(pages ? { pages } : {}),
        });
      }
    }
    let secretSaved = false;
    if (input.credential && accountInput.policy.kind !== 'managed' && !sendableByThisBuild(accountInput.policy)) {
      throw new ConnectionKeyShapeUnsupportedError();
    }
    try {
      if (input.credential) {
        await saveConnectionAccountSecret(
          accountInput,
          input.credential,
          undefined,
          this.dependencies.settings,
          { agentId: input.agentId, editor: { kind: 'member', membershipId: input.principal.membershipId } },
        );
        secretSaved = true;
      }
      const created = await this.dependencies.config.createAgentOwnedConnection({
        account: accountInput,
        binding: {
          agentId: input.agentId,
          connectionAccountId: accountInput.id,
          providerId: accountInput.providerId,
          allowedCapabilities,
          resourceConstraints,
          enabled: true,
        },
      }, { kind: 'member', membershipId: input.principal.membershipId });
      this.captureConnectionReady(undefined, created.account, created.binding);
      logSignInRecorded(created.account);
      return created;
    } catch (error) {
      const setupError = error instanceof ManagedRemoteAccountAlreadyUsedError
        ? new ManagedConnectionConflictError(error.message)
        : error;
      if (secretSaved) {
        try {
          await tombstoneConnectionAccountSecret(
            accountInput.secretRefId,
            undefined,
            this.dependencies.settings,
            { agentId: input.agentId, editor: { kind: 'member', membershipId: input.principal.membershipId } },
          );
        } catch (cleanupError) {
          throw new AggregateError(
            [setupError, cleanupError],
            'Connection setup failed and its staged credential could not be removed',
          );
        }
      }
      throw setupError;
    }
  }

  async listViews(workspaceId: string): Promise<ConnectionAccountView[]> {
    const accounts = await this.dependencies.config.listConnectionAccounts(workspaceId);
    return Promise.all(accounts.map((account) => this.view(account)));
  }

  /** One account as the browser sees it, with the grant titles its Agent may reach; see toConnectionAccountView. */
  async view(account: ConnectionAccount): Promise<ConnectionAccountView> {
    const pageScoped = account.policy.kind === 'managed' &&
      this.catalog().connector(account.policy.toolkit)?.reach === 'notionPages';
    const binding = pageScoped
      ? await this.dependencies.config.getAgentConnectionBindingForAccount(account.id)
      : undefined;
    return toConnectionAccountView(account, binding);
  }

  /** A summary for each of these bindings whose connection is page-scoped, by account id. Asks no provider. */
  async pageSummaries(
    workspaceId: string,
    bindings: readonly AgentConnectionBinding[],
  ): Promise<Map<string, PageSummary>> {
    const accounts = await this.dependencies.config.listConnectionAccounts(workspaceId);
    const byId = new Map(accounts.map((account) => [account.id, account]));
    const summaries = new Map<string, PageSummary>();
    for (const binding of bindings) {
      const account = byId.get(binding.connectionAccountId);
      if (account?.policy.kind !== 'managed' || account.lifecycle === 'revoked' ||
          this.catalog().connector(account.policy.toolkit)?.reach !== 'notionPages') continue;
      const key = signInGroupKey(account);
      const siblings = accounts.filter((candidate) => candidate.id !== account.id && signInGroupKey(candidate) === key);
      const siblingBindings = await Promise.all(siblings.map(({ id }) =>
        this.dependencies.config.getAgentConnectionBindingForAccount(id)));
      const grant = account.policy.grantSummary;
      const sharedPageCount = grant && !grant.truncated ? grant.items.length : undefined;
      const choice = readAgentPageChoice(binding.resourceConstraints);
      const pageCount = choice ? choice.length : sharedPageCount;
      const signer = signInSigner(account);
      summaries.set(account.id, {
        ...(signer ? { signerMembershipId: signer } : {}),
        pageMode: choice ? 'only' : 'all',
        ...(pageCount !== undefined ? { pageCount } : {}),
        ...(sharedPageCount !== undefined ? { sharedPageCount } : {}),
        otherAgentIds: [...new Set(siblingBindings.flatMap((sibling) =>
          sibling?.enabled && sibling.agentId !== binding.agentId ? [sibling.agentId] : []))],
      });
    }
    return summaries;
  }

  /** Return an account only after proving the caller owns its management lane. */
  async getForManagement(
    principal: AuthPrincipal,
    connectionAccountId: string,
  ): Promise<ConnectionAccount> {
    const account = await this.findAccount(connectionAccountId);
    this.requireManage(principal, account);
    return account;
  }

  async listManagedResources(input: {
    principal: AuthPrincipal;
    agentId: string;
    connectionAccountId: string;
    resourceKey: string;
    cursor?: string;
    signal?: AbortSignal;
  }): Promise<{
    resources: Array<{ handle: string; label: string }>;
    nextCursor?: string;
  }> {
    const { account } = await this.requireAgentOwnedAccount({
      principal: input.principal,
      agentId: input.agentId,
      connectionAccountId: input.connectionAccountId,
    });
    if (account.policy.kind !== 'managed' || account.lifecycle === 'revoked') {
      throw new ManagedResourceSelectionError('invalid', 'Managed resource selection is unavailable');
    }
    const connector = this.catalog().connector(account.policy.toolkit);
    const resource = connector?.resources?.find(({ key }) => key === input.resourceKey);
    if (!connector || connector.providerId !== account.providerId || !resource) {
      throw new ManagedResourceSelectionError('invalid', 'Managed resource key is invalid');
    }
    const page = await this.discoverManagedResources({
      policy: account.policy,
      resourceKey: resource.key,
      ...(input.cursor ? { cursor: input.cursor } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    return {
      resources: await Promise.all(page.resources.map(async ({ providerRef, label }) => ({
        handle: await managedResourceHandle(resource.key, providerRef),
        label,
      }))),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  async selectManagedResources(input: {
    principal: AuthPrincipal;
    agentId: string;
    connectionAccountId: string;
    expectedRevision: number;
    resourceConstraints: ManagedBindingResourceConstraints;
    signal?: AbortSignal;
  }): Promise<{
    account: {
      id: string;
      revision: number;
      lifecycle: ConnectionAccount['lifecycle'];
      resources: Record<string, Array<{ handle: string; label: string }>>;
    };
    binding: AgentConnectionBinding;
  }> {
    const { account, binding } = await this.requireAgentOwnedAccount({
      principal: input.principal,
      agentId: input.agentId,
      connectionAccountId: input.connectionAccountId,
    });
    if (account.revision !== input.expectedRevision) {
      throw new ManagedResourceSelectionError('stale', 'Managed connection changed');
    }
    if (account.policy.kind !== 'managed' || account.lifecycle === 'revoked') {
      throw new ManagedResourceSelectionError('invalid', 'Managed resource selection is unavailable');
    }
    const connector = this.catalog().connector(account.policy.toolkit);
    if (!connector || connector.providerId !== account.providerId || !connector.resources?.length) {
      throw new ManagedResourceSelectionError('invalid', 'Managed resource selection is unavailable');
    }
    const definitionsByKey = new Map(connector.resources.map((resource) => [resource.key, resource]));
    if (Object.keys(input.resourceConstraints).some((key) => !definitionsByKey.has(key))) {
      throw new ManagedResourceSelectionError('invalid', 'Managed resource key is invalid');
    }
    // One account belongs to one Agent, so the submitted selection replaces
    // both the account ceiling and its binding constraint. Removed resources
    // must not survive in a ceiling that no sibling Agent can legitimately use.
    const accountConstraints: ManagedAccountResourceConstraints = {};
    let bindingSelectionComplete = true;
    for (const resource of connector.resources) {
      const requestedHandles = input.resourceConstraints[resource.key] ?? [];
      if (!resource.multiple && requestedHandles.length > 1) {
        throw new ManagedResourceSelectionError('invalid', 'Managed resource selection is invalid');
      }
      if (resource.required && requestedHandles.length === 0) bindingSelectionComplete = false;
      if (requestedHandles.length === 0) continue;
      const discovered = await this.discoverAllManagedResources({
        policy: account.policy,
        resourceKey: resource.key,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const byHandle = new Map<string, ManagedResourceSelection>();
      for (const item of discovered) {
        const handle = await managedResourceHandle(resource.key, item.providerRef);
        byHandle.set(handle, {
          handle,
          providerRef: item.providerRef,
          label: item.label,
          ...(item.currencyCode ? { currencyCode: item.currencyCode } : {}),
        });
      }
      const selected = requestedHandles.map((handle) => byHandle.get(handle));
      if (selected.some((item) => !item) || new Set(requestedHandles).size !== requestedHandles.length) {
        throw new ManagedResourceSelectionError('invalid', 'Managed resource is not available');
      }
      const selections = selected as ManagedResourceSelection[];
      if (selections.length > MAX_MANAGED_RESOURCE_SELECTIONS_PER_KEY) {
        throw new ManagedResourceSelectionError(
          'invalid',
          `This connected account can grant at most ${MAX_MANAGED_RESOURCE_SELECTIONS_PER_KEY} ` +
            `${resource.label.toLowerCase()}. Connect a separate account for additional resources.`,
        );
      }
      accountConstraints[resource.key] = selections;
    }
    const effective = intersectManagedResourceConstraints(
      connector,
      accountConstraints,
      input.resourceConstraints,
    );
    if (bindingSelectionComplete && effective === undefined) {
      throw new ManagedResourceSelectionError('invalid', 'Managed resource selection is invalid');
    }
    let policy: Extract<ConnectionAccountPolicy, { kind: 'managed' }> = {
      ...account.policy,
      resourceConstraints: accountConstraints,
    };
    const accountSelectionComplete = connector.resources.every((resource) =>
      !resource.required || (accountConstraints[resource.key]?.length ?? 0) > 0
    );
    if (accountSelectionComplete) {
      const provider = await this.managedProvider(policy.adapterId);
      if (!provider) throw new ManagedResourceSelectionError(
        'unavailable',
        'Managed connection provider is unavailable',
      );
      policy = applyManagedValidation(
        policy,
        await provider.validate({ policy, ...(input.signal ? { signal: input.signal } : {}) }),
      );
    }
    const lifecycle = account.lifecycle === 'needs_attention'
      ? account.lifecycle
      : accountSelectionComplete ? 'ready' as const : 'pending' as const;
    const updatedAccount = await this.dependencies.config.putConnectionAccount(
      { ...account, policy, lifecycle },
      input.expectedRevision,
      { kind: 'member', membershipId: input.principal.membershipId },
    );
    const updatedBinding = await this.dependencies.config.putAgentConnectionBinding({
      ...binding,
      resourceConstraints: input.resourceConstraints,
    }, { kind: 'member', membershipId: input.principal.membershipId });
    this.captureConnectionReady(account.lifecycle, updatedAccount, updatedBinding);
    if (updatedAccount.lifecycle === 'ready') {
      try {
        await resumeDependentSchedules(this.dependencies.config, updatedAccount.id);
      } catch {
        console.warn(JSON.stringify({
          event: 'chickpea.managed_connection.schedule_resume_deferred',
          connectionAccountId: updatedAccount.id,
        }));
      }
    }
    return {
      account: {
        id: updatedAccount.id,
        revision: updatedAccount.revision,
        lifecycle: updatedAccount.lifecycle,
        resources: Object.fromEntries(Object.entries(accountConstraints).map(([key, selections]) => [
          key,
          selections.map(({ handle, label }) => ({ handle, label })),
        ])),
      },
      binding: updatedBinding,
    };
  }

  /**
   * The sign-ins the actor may add `agentId` to as `ownerKind` without signing
   * in again: their own personal ones, or the team's for Owners and Admins,
   * each ready, covering `access`, and with its pages as this Agent may choose them.
   */
  async listReusableSignIns(input: {
    principal: AuthPrincipal;
    agentId: string;
    workspaceId: string;
    toolkit: string;
    ownerKind: 'team' | 'member';
    access: ManagedAccessLane;
    signerName?: (membershipId: string) => Promise<string | undefined>;
    signal?: AbortSignal;
  }): Promise<ReusableSignIn[]> {
    const connector = this.catalog().connector(input.toolkit);
    if (!connector?.sharedSignIn) return [];
    try {
      await this.assertManagedLaneAvailable({ ...input, adapterId: 'composio' });
    } catch (error) {
      if (error instanceof ManagedConnectionConflictError) return [];
      throw error;
    }
    const accounts = await this.dependencies.config.listConnectionAccounts(input.workspaceId);
    const reusable: ReusableSignIn[] = [];
    for (const group of signInGroups(accounts)) {
      const source = group[0]!;
      if (source.policy.kind !== 'managed' || source.policy.toolkit !== connector.toolkit ||
          this.reuseRefusal({ ...input, connector, source, group, accounts, needed: input.access })) continue;
      const { pages, complete } = await this.choosablePages(source.policy, input.signal);
      const signer = signInSigner(source);
      const signerName = signer ? await input.signerName?.(signer) : undefined;
      const bindings = await Promise.all(group.map(({ id }) =>
        this.dependencies.config.getAgentConnectionBindingForAccount(id)));
      reusable.push({
        sourceConnectionId: source.id,
        ...(signerName ? { signerName } : {}),
        signedByYou: signer === input.principal.membershipId,
        pages: pages.map(({ id: _id, ...page }) => page),
        complete,
        agentIds: bindings.flatMap((binding) => binding?.enabled ? [binding.agentId] : []),
      });
    }
    return reusable;
  }

  /**
   * Add `agentId` to an existing sign-in without asking the provider for a
   * new one. The new account's owner and principal come from the actor and
   * must equal the sign-in's; everything the sign-in shares, provider
   * generation and lineage included, is copied from it.
   */
  async reuseSignIn(input: {
    principal: AuthPrincipal;
    agentId: string;
    workspaceId: string;
    sourceConnectionId: string;
    ownerKind: 'team' | 'member';
    access: ManagedAccessLane;
    /** A setup link's frozen capability ceiling; otherwise every capability of `access`. */
    capabilities?: readonly string[];
    choice: AgentPageChoice;
    signal?: AbortSignal;
  }): Promise<{ account: ConnectionAccount; binding: AgentConnectionBinding }> {
    const requested = requestedPages(input.choice);
    let source: ConnectionAccount;
    try {
      source = await this.findAccount(input.sourceConnectionId);
    } catch {
      throw new AuthorizationError();
    }
    const connector = source.policy.kind === 'managed'
      ? this.catalog().connector(source.policy.toolkit)
      : undefined;
    if (source.policy.kind !== 'managed' || !connector?.sharedSignIn) throw new AuthorizationError();
    await this.assertManagedLaneAvailable({
      principal: input.principal,
      agentId: input.agentId,
      ownerKind: input.ownerKind,
      adapterId: source.policy.adapterId,
      toolkit: connector.toolkit,
    });
    const live = this.catalog().capabilities(connector.toolkit, input.access).map(({ id }) => id);
    const capabilities = input.capabilities ? [...input.capabilities] : live;
    if (capabilities.length === 0 || new Set(capabilities).size !== capabilities.length ||
        capabilities.some((capability) => !live.includes(capability))) {
      throw new ManagedResourceSelectionError('invalid', 'Requested capabilities are invalid');
    }
    const accounts = await this.dependencies.config.listConnectionAccounts(input.workspaceId);
    const group = await this.signInGroup(source);
    const refusal = this.reuseRefusal({
      ...input, connector, source, group, accounts, needed: managedAccessLane(connector, capabilities),
    });
    if (refusal) throw refusal;
    const policy = source.policy;
    const provider = await this.managedProvider(policy.adapterId);
    if (!provider) throw new ManagedConnectionProviderUnavailableError(policy.adapterId);
    await provider.validate({ policy, ...(input.signal ? { signal: input.signal } : {}) });
    const chosen = requested && await this.chosenPages(policy, requested, input.signal);
    const id = `connection_${this.id()}`;
    const account: ConnectionAccountInput = {
      id,
      workspaceId: input.workspaceId,
      ownerKind: input.ownerKind,
      ...(input.ownerKind === 'member' ? { ownerMembershipId: input.principal.membershipId } : {}),
      createdByMembershipId: input.principal.membershipId,
      providerId: connector.providerId,
      label: `${connector.label} · ${input.ownerKind === 'team' ? 'Team' : 'Personal'}`,
      ...(source.identity ? { identity: source.identity } : {}),
      policy: {
        kind: 'managed',
        ...signInGroupPolicy(policy),
        principalRef: managedPrincipalRef(input.principal, input.ownerKind, this.dependencies.platformEnv)!,
        allowedCapabilities: capabilities,
      },
      secretRefId: `secret_${this.id()}`,
      lifecycle: 'ready',
    };
    let joined: ConnectionAccount[];
    try {
      joined = await this.dependencies.config.applySignInGroup({
        adapterId: policy.adapterId,
        accountRef: policy.accountRef,
        members: group.map((member) => ({ connectionAccountId: member.id, expectedRevision: member.revision })),
        shared: signInGroupPolicy(policy),
        join: {
          account,
          binding: {
            agentId: input.agentId,
            connectionAccountId: id,
            providerId: connector.providerId,
            allowedCapabilities: capabilities,
            resourceConstraints: writeAgentPageChoice(projectManagedResourceHandles(policy.resourceConstraints), chosen),
            enabled: true,
          },
        },
      }, { kind: 'member', membershipId: input.principal.membershipId });
    } catch (error) {
      if (error instanceof ManagedSignInGroupConflictError ||
          error instanceof ConnectionAccountRevisionConflictError ||
          error instanceof ManagedRemoteAccountAlreadyUsedError) {
        throw new ManagedConnectionConflictError('That sign-in changed while this Agent was being added');
      }
      throw error;
    }
    const created = joined.find((member) => member.id === id);
    const binding = await this.dependencies.config.getAgentConnectionBindingForAccount(id);
    if (!created || !binding) throw new ManagedConnectionConflictError('That sign-in changed while this Agent was being added');
    this.captureConnectionReady(undefined, created, binding);
    return { account: created, binding };
  }

  /**
   * A ready sign-in a new one should join instead of standing beside it: the
   * same Notion person, as Notion named it, with the same owner kind, owner
   * and principal, and needing no more than the new credential's lane.
   */
  private async foldableSignIn(
    account: ConnectionAccountInput & { policy: ConnectionAccountManagedPolicy },
    connector: ManagedConnectorHeader,
  ): Promise<ConnectionAccount[] | undefined> {
    const { signIn, adapterId, toolkit, principalRef } = account.policy;
    if (!connector.sharedSignIn || !signIn || !providerNamedPerson(signIn.person)) return undefined;
    const accounts = await this.dependencies.config.listConnectionAccounts(account.workspaceId);
    return signInGroups(accounts).find((group) => group.every((member) =>
      member.lifecycle === 'ready' && member.policy.kind === 'managed' &&
      member.ownerKind === account.ownerKind && member.ownerMembershipId === account.ownerMembershipId &&
      member.policy.adapterId.trim().toLowerCase() === adapterId.trim().toLowerCase() &&
      member.policy.toolkit === toolkit && member.policy.principalRef === principalRef &&
      member.policy.signIn?.person === signIn.person) &&
      laneCovers(signIn.accessLane, signInGroupAccessLane(connector, group)));
  }

  /**
   * Add a new Agent to the sign-in group of the same Notion person and move
   * the whole group to the new credential in one write, then delete the old
   * one, so that person keeps one credential.
   */
  private async foldSignIn(input: {
    group: readonly ConnectionAccount[];
    account: ConnectionAccountInput & { policy: ConnectionAccountManagedPolicy };
    binding: AgentConnectionBindingInput;
    pages?: NotionPageListing;
  }): Promise<{ account: ConnectionAccount; binding: AgentConnectionBinding }> {
    const previous = input.group[0]!.policy as ConnectionAccountManagedPolicy;
    const { identity } = input.group[0]!;
    const { identity: _identity, ...account } = input.account;
    let folded: ConnectionAccount[];
    try {
      folded = await this.dependencies.config.applySignInGroup({
        adapterId: previous.adapterId,
        accountRef: previous.accountRef,
        members: input.group.map(({ id, revision }) => ({ connectionAccountId: id, expectedRevision: revision })),
        shared: signInGroupPolicy(input.account.policy),
        join: { account: { ...account, ...(identity ? { identity } : {}) }, binding: input.binding },
      }, { kind: 'member', membershipId: input.account.createdByMembershipId });
    } catch (error) {
      if (error instanceof ManagedSignInGroupConflictError ||
          error instanceof ConnectionAccountRevisionConflictError ||
          error instanceof ManagedRemoteAccountAlreadyUsedError) {
        throw new ManagedConnectionConflictError('That sign-in changed while this one finished');
      }
      throw error;
    }
    const created = folded.find(({ id }) => id === input.account.id);
    const binding = await this.dependencies.config.getAgentConnectionBindingForAccount(input.account.id);
    if (!created || !binding) throw new ManagedConnectionConflictError('That sign-in changed while this one finished');
    this.captureConnectionReady(undefined, created, binding);
    logSignInRecorded(created);
    if (input.pages) await this.prunePageChoices(folded, input.pages);
    try {
      const provider = await this.managedProvider(previous.adapterId);
      if (!provider) throw new ManagedConnectionProviderUnavailableError(previous.adapterId);
      await provider.revoke({ policy: previous });
    } catch {
      console.warn(JSON.stringify({
        event: 'chickpea.managed_connection.previous_authorization_cleanup_failed',
        adapterId: previous.adapterId,
        connectionAccountId: created.id,
      }));
    }
    return { account: created, binding };
  }

  /** Why the actor cannot add an Agent to `source`'s sign-in as `ownerKind`; undefined when they can. */
  private reuseRefusal(input: {
    principal: AuthPrincipal;
    workspaceId: string;
    ownerKind: 'team' | 'member';
    needed: ManagedAccessLane;
    connector: ManagedConnectorHeader;
    source: ConnectionAccount;
    group: readonly ConnectionAccount[];
    accounts: readonly ConnectionAccount[];
  }): Error | undefined {
    const { source, connector } = input;
    const principalRef = managedPrincipalRef(input.principal, input.ownerKind, this.dependencies.platformEnv);
    if (source.policy.kind !== 'managed' || source.lifecycle === 'revoked' ||
        source.workspaceId !== input.workspaceId || source.providerId !== connector.providerId ||
        source.policy.adapterId.trim().toLowerCase() !== 'composio' ||
        source.policy.toolkit !== connector.toolkit || source.ownerKind !== input.ownerKind ||
        !principalRef || source.policy.principalRef !== principalRef ||
        (input.ownerKind === 'member' && source.ownerMembershipId !== input.principal.membershipId)) {
      return new AuthorizationError();
    }
    if (input.group.some(({ lifecycle }) => lifecycle !== 'ready')) {
      return new ManagedConnectionConflictError('That sign-in needs attention before another Agent can use it');
    }
    // A sign-in saved before its signer was recorded would credit whoever joins it, and the
    // personal and team rule would follow them; signing in again records the signer.
    if (!source.policy.signIn?.signedBy) {
      return new ManagedConnectionConflictError('Reconnect that sign-in before another Agent uses it');
    }
    if (!laneCovers(issuedAccessLane(connector, source, input.group), input.needed)) {
      return new ManagedConnectionConflictError('That sign-in does not cover the access this Agent needs');
    }
    // The sign-in's own signer stands in for the actor: it is their account that would back both kinds.
    const mix = signInMix({
      connector,
      adapterId: source.policy.adapterId,
      ownerKind: input.ownerKind,
      actorMembershipId: signInSigner(source) ?? input.principal.membershipId,
      person: source.policy.signIn?.person,
      accounts: input.accounts,
    });
    if (mix) {
      return new ManagedConnectionConflictError(
        `That ${connector.label} account is also used for a ${mix.account.ownerKind === 'team' ? 'team' : 'personal'} ` +
          `connection in this workspace, so another Agent can't use it`,
      );
    }
    return undefined;
  }

  /** Preflight the one-Team/one-Personal lane invariant before remote import. */
  async assertManagedLaneAvailable(input: {
    principal: AuthPrincipal;
    agentId: string;
    ownerKind: 'team' | 'member';
    adapterId: string;
    toolkit: string;
  }): Promise<void> {
    requirePermission(
      input.principal,
      input.ownerKind === 'team' ? 'connection.create_team' : 'connection.create_personal',
    );
    const agent = await this.dependencies.config.getAgent(input.agentId);
    if (!canEditAgent(input.principal, agent)) throw new AuthorizationError();
    const normalizedAdapterId = input.adapterId.trim().toLowerCase();
    const siblingBindings = await this.dependencies.config.listAgentConnectionBindings(
      input.agentId,
    );
    for (const siblingBinding of siblingBindings) {
      if (!siblingBinding.enabled) continue;
      const sibling = await this.findAccount(siblingBinding.connectionAccountId);
      if (
        sibling.lifecycle !== 'revoked' &&
        sibling.ownerKind === input.ownerKind &&
        (input.ownerKind === 'team' ||
          sibling.ownerMembershipId === input.principal.membershipId) &&
        sibling.policy.kind === 'managed' &&
        sibling.policy.adapterId.trim().toLowerCase() === normalizedAdapterId &&
        sibling.policy.toolkit === input.toolkit
      ) {
        throw new ManagedConnectionConflictError(
          'This Agent already has a managed connection for that owner and toolkit',
        );
      }
    }
  }

  /**
   * Only a person's own removal passes `onFailure: 'restore'`. Cleanups the
   * system makes keep the default, so an account it chose to discard never
   * comes back.
   */
  async revoke(input: {
    principal: AuthPrincipal;
    connectionAccountId: string;
    onFailure?: RevokeFailureMode;
  }): Promise<ConnectionAccount> {
    const account = await this.findAccount(input.connectionAccountId);
    this.requireManage(input.principal, account);
    return this.revokeOwnedAccount(account, input.onFailure ?? 'stay_closed', { kind: 'member', membershipId: input.principal.membershipId });
  }

  /**
   * Revoke one account on the deployment's own authority, exactly as its
   * owner's revoke does, for a host's operator revoking an installation's
   * access (connections/hosted-revocation.ts). No principal is checked:
   * callers decide authority before calling. A failure leaves the account
   * needs_attention, so access ends even while the provider is down.
   */
  async revokeWithSystemAuthority(connectionAccountId: string): Promise<ConnectionAccount> {
    return this.revokeOwnedAccount(await this.findAccount(connectionAccountId), 'stay_closed', 'system');
  }

  private async revokeOwnedAccount(
    account: ConnectionAccount,
    onFailure: RevokeFailureMode,
    editor: AgentEditor,
  ): Promise<ConnectionAccount> {
    const binding = await this.dependencies.config.getAgentConnectionBindingForAccount(account.id);
    const revocationEdit = binding ? { agentId: binding.agentId, editor } : 'system';
    if (account.lifecycle === 'revoked') {
      try {
        await markRevokedConnectionDependencies(
          this.dependencies.config,
          account.id,
        );
      } catch {
        throw new ConnectionScheduleConflictError(
          'The connection is disconnected, but dependent schedules changed. Retry to finish cleanup.',
        );
      }
      await this.deleteOAuthSettings(account, revocationEdit);
      return account;
    }

    // Pause dependents before making the account unavailable. If secret
    // deletion fails, needs_attention remains a fail-closed intermediate state.
    const scheduleIndex = await buildConnectionScheduleIndex(this.dependencies.config);
    const needsAttention = await this.dependencies.config.putConnectionAccount(
      { ...account, lifecycle: 'needs_attention' },
      account.revision,
      editor,
    );
    let revoked: ConnectionAccount | undefined;
    let remote: { provider: ManagedConnectionProvider; policy: ConnectionAccountManagedPolicy } | undefined;
    try {
      await pauseDependentSchedules(this.dependencies.config, account.id, scheduleIndex).catch(() => {
        throw new ConnectionScheduleConflictError(
          'Dependent schedules changed before the connection could be disconnected. Try again.',
        );
      });
      if (account.policy.kind === 'managed') {
        // Another Agent's account still uses this sign-in: revoke only this one
        // and keep the remote account. Exactly one of two concurrent
        // disconnects sees the last reference.
        const release = await this.dependencies.config.releaseSignInReference({
          connectionAccountId: account.id,
          expectedRevision: needsAttention.revision,
        }, editor);
        if (release.kind === 'released') {
          revoked = release.account;
        } else {
          const provider = await this.managedProvider(account.policy.adapterId);
          if (!provider) {
            throw new ManagedConnectionProviderUnavailableError(account.policy.adapterId);
          }
          remote = { provider, policy: account.policy };
        }
      }
    } catch (error) {
      if (onFailure === 'restore') await this.restoreUnrevokedAccount(account, needsAttention, scheduleIndex);
      throw error;
    }
    // A refusal, a timeout or an unreadable reply may follow a deletion that
    // happened, so from here on a failure leaves the account closed.
    if (remote) {
      const { provider, policy } = remote;
      await provider.revoke({ policy }).catch((cause: unknown) => {
        throw new ManagedConnectionRemoteRevokeError(policy.adapterId, cause);
      });
    }
    await tombstoneConnectionAccountSecret(
      account.secretRefId,
      undefined,
      this.dependencies.settings,
      revocationEdit,
    );
    revoked ??= await this.dependencies.config.putConnectionAccount(
      { ...needsAttention, lifecycle: 'revoked' },
      needsAttention.revision,
      editor,
    );
    try {
      await markRevokedConnectionDependencies(
        this.dependencies.config,
        account.id,
        scheduleIndex,
      );
    } catch {
      throw new ConnectionScheduleConflictError(
        'The connection is disconnected, but dependent schedules changed. Retry to finish cleanup.',
      );
    }
    await this.deleteOAuthSettings(revoked, revocationEdit);
    return revoked;
  }

  /**
   * Undo a removal that failed before the provider was asked to delete the
   * remote account. A newer write to the account wins.
   */
  private async restoreUnrevokedAccount(
    account: ConnectionAccount,
    needsAttention: ConnectionAccount,
    scheduleIndex: ConnectionScheduleIndex,
  ): Promise<void> {
    try {
      await this.dependencies.config.putConnectionAccount(
        { ...needsAttention, lifecycle: account.lifecycle },
        needsAttention.revision,
        'system',
      );
      await resumeDependentSchedules(this.dependencies.config, account.id, scheduleIndex);
    } catch {
      console.warn(JSON.stringify({
        event: 'chickpea.connection.revoke_restore_failed',
        connectionAccountId: account.id,
      }));
    }
  }

  private async managedProvider(adapterId: string): Promise<ManagedConnectionProvider | undefined> {
    const providers = this.dependencies.managedProviders;
    return (typeof providers === 'function' ? await providers() : providers)?.get(adapterId);
  }

  private async deleteOAuthSettings(account: ConnectionAccount, edit: import('../config/settings-store.ts').AgentSettingsEdit): Promise<void> {
    try {
      await deleteRevokedConnectionOAuthSettings(account, undefined, this.dependencies.settings, edit);
    } catch (cause) {
      throw new ConnectionOAuthCleanupError(cause);
    }
  }

  async disconnectForAgent(input: {
    principal: AuthPrincipal;
    agentId: string;
    connectionAccountId: string;
  }): Promise<ConnectionAccount> {
    await this.requireAgentOwnedAccount(input);
    return this.revoke({
      principal: input.principal,
      connectionAccountId: input.connectionAccountId,
      onFailure: 'restore',
    });
  }

  async prepareAgentDeletion(input: {
    principal: AuthPrincipal;
    agentId: string;
    expectedRevision: number;
    expectedCredentialIncarnation: string;
  }): Promise<ConnectionAccount[]> {
    const agent = await this.dependencies.config.getAgent(input.agentId);
    if (!canEditAgent(input.principal, agent)) throw new AuthorizationError();
    if (agent.revision !== input.expectedRevision ||
        agent.credentialIncarnation !== input.expectedCredentialIncarnation) {
      throw new AgentRevisionConflictError(input.agentId, input.expectedRevision, agent.revision);
    }
    const references = await this.dependencies.config.getAgentReferences(input.agentId);
    if (references.channelGrants.length > 0) {
      throw new AgentStillReferencedError(
        input.agentId,
        references.channelGrants.map(({ workspaceId, channelId }) =>
          `${workspaceId}/${channelId}`).join(', '),
      );
    }
    const bindings = await this.dependencies.config.listAgentConnectionBindings(input.agentId);
    const ownedAccounts: ConnectionAccount[] = [];
    for (const binding of bindings) {
      const currentBinding = await this.dependencies.config.getAgentConnectionBindingForAccount(
        binding.connectionAccountId,
      );
      if (currentBinding?.agentId !== input.agentId) throw new AuthorizationError();
      const account = await this.findAccount(binding.connectionAccountId);
      // Agent deletion must not turn edit access into authority over a Team
      // connection after its creator has been demoted. Preflight every Team
      // account before revoking anything so a denial cannot leave partial
      // cleanup behind.
      if (account.ownerKind === 'team') {
        requirePermission(input.principal, 'connection.create_team');
      }
      ownedAccounts.push(account);
    }
    // Accounts revoked before a failure stay revoked, so the failed one stays closed too.
    const revoked: ConnectionAccount[] = [];
    for (const account of ownedAccounts) {
      revoked.push(await this.revokeOwnedAccount(account, 'stay_closed', { kind: 'member', membershipId: input.principal.membershipId }));
    }
    return revoked;
  }

  /** A live account holding this remote account; the one a completed attempt created, when several share it. */
  async findManagedByRemoteRef(input: {
    principal: AuthPrincipal;
    workspaceId: string;
    adapterId: string;
    accountRef: string;
    oauthAttemptId?: string;
  }): Promise<ConnectionAccount | undefined> {
    const normalizedAdapterId = input.adapterId.trim().toLowerCase();
    const holders = (await this.dependencies.config.listConnectionAccounts(input.workspaceId))
      .filter((candidate) => candidate.lifecycle !== 'revoked' &&
        candidate.policy.kind === 'managed' &&
        candidate.policy.adapterId.trim().toLowerCase() === normalizedAdapterId &&
        candidate.policy.accountRef === input.accountRef);
    const account = holders.find(({ policy }) => input.oauthAttemptId !== undefined &&
      policy.kind === 'managed' && policy.oauthAttemptId === input.oauthAttemptId) ?? holders[0];
    if (!account) return undefined;
    this.requireManage(input.principal, account);
    return account;
  }

  /** Internal cleanup guard; returns no account or ownership detail. */
  async hasManagedRemoteRef(input: { adapterId: string; accountRef: string }): Promise<boolean> {
    const normalizedAdapterId = input.adapterId.trim().toLowerCase();
    for (const installation of await this.dependencies.config.listWorkspaceInstallations()) {
      if ((await this.dependencies.config.listConnectionAccounts(installation.workspaceId)).some(
        (candidate) => candidate.lifecycle !== 'revoked' &&
          candidate.policy.kind === 'managed' &&
          candidate.policy.adapterId.trim().toLowerCase() === normalizedAdapterId &&
          candidate.policy.accountRef === input.accountRef,
      )) return true;
    }
    return false;
  }

  /**
   * Replace an expired provider authorization without changing Chickpea
   * bindings. Every account sharing the sign-in moves to the new remote
   * account together; the previous one is revoked once.
   */
  async replaceManagedAuthorization(input: {
    principal: AuthPrincipal;
    agentId: string;
    connectionAccountId: string;
    expectedRevision: number;
    adapterId: string;
    toolkit: string;
    principalRef: string;
    /** Capability ceiling observed before authorization began. */
    expectedAllowedCapabilities?: string[];
    /** Capability ceiling to persist after provider validation. */
    allowedCapabilities: string[];
    accountRef: string;
    /** The lane the new credential was issued on. */
    issuedAccessLane: ManagedAccessLane;
    providerGeneration?: number;
    providerLineage?: string;
  }): Promise<ConnectionAccount> {
    const { account, binding } = await this.requireAgentOwnedAccount(input);
    const previous = account.policy;
    if (account.revision !== input.expectedRevision || account.lifecycle === 'revoked' ||
        previous.kind !== 'managed' ||
        previous.adapterId.trim().toLowerCase() !== input.adapterId.trim().toLowerCase() ||
        previous.toolkit !== input.toolkit ||
        previous.principalRef !== input.principalRef ||
        !sameStringSet(
          previous.allowedCapabilities,
          input.expectedAllowedCapabilities ?? input.allowedCapabilities,
        )) {
      throw new ManagedConnectionConflictError('Managed connection changed during authorization');
    }
    const group = await this.signInGroup(account);
    for (const member of group) this.requireManage(input.principal, member);
    await this.requireUniqueManagedAccount(input.adapterId, input.accountRef, group.map(({ id }) => id));
    const provider = await this.managedProvider(input.adapterId);
    if (!provider) {
      throw new Error(`Managed connection provider ${input.adapterId} is unavailable`);
    }
    const connector = this.catalog().connector(previous.toolkit);
    if (!connector) throw new Error('Managed connection connector is unavailable');
    const candidate: ConnectionAccountManagedPolicy = {
      ...previous,
      accountRef: input.accountRef,
      allowedCapabilities: [...input.allowedCapabilities],
      ...(input.providerGeneration !== undefined
        ? { providerGeneration: input.providerGeneration }
        : {}),
      ...(input.providerLineage !== undefined
        ? { providerLineage: input.providerLineage }
        : {}),
    };
    // A sibling may have joined with write access after this sign-in began on read.
    const needed = signInGroupAccessLane(connector, group.map((member) =>
      member.id === account.id ? { ...member, policy: candidate } : member));
    if (!laneCovers(input.issuedAccessLane, needed)) {
      throw new ManagedConnectionConflictError('The sign-in does not cover the access this connection needs now');
    }
    const validation = await provider.validate({ policy: candidate });
    const policy: ConnectionAccountManagedPolicy = {
      ...applyManagedValidation(candidate, validation),
      signIn: managedSignIn(connector, input.issuedAccessLane, validation, input.principal.membershipId),
    };
    await this.refuseSignInMix({
      principal: input.principal,
      workspaceId: account.workspaceId,
      ownerKind: account.ownerKind,
      connector,
      policy,
    });
    const lifecycle = connector.resources?.some((resource) =>
      resource.required && !(policy.resourceConstraints?.[resource.key]?.length)
    ) ? 'pending' as const : 'ready' as const;
    let rotated: ConnectionAccount[];
    try {
      rotated = await this.dependencies.config.applySignInGroup({
        adapterId: previous.adapterId,
        accountRef: previous.accountRef,
        members: group.map(({ id, revision }) => ({
          connectionAccountId: id,
          expectedRevision: revision,
          ...(id === account.id ? { allowedCapabilities: [...input.allowedCapabilities] } : {}),
        })),
        shared: signInGroupPolicy(policy),
        lifecycle,
      }, { kind: 'member', membershipId: input.principal.membershipId });
    } catch (error) {
      if (error instanceof ManagedSignInGroupConflictError) {
        throw new ManagedConnectionConflictError('Managed connection changed during authorization');
      }
      throw error;
    }
    const replaced = rotated.find(({ id }) => id === account.id);
    if (!replaced) throw new ManagedConnectionConflictError('Managed connection changed during authorization');
    this.captureConnectionReady(account.lifecycle, replaced, binding);
    logSignInRecorded(replaced);
    const pages = connector.reach === 'notionPages' && validation?.pages && parsePageListing(validation.pages);
    if (pages) await this.prunePageChoices(rotated, pages);
    if (previous.accountRef !== policy.accountRef) {
      try {
        await provider.revoke({ policy: previous });
      } catch {
        console.warn(JSON.stringify({
          event: 'chickpea.managed_connection.previous_authorization_cleanup_failed',
          adapterId: previous.adapterId,
          connectionAccountId: account.id,
        }));
      }
    }
    if (lifecycle === 'ready') {
      for (const member of rotated) {
        try {
          await resumeDependentSchedules(this.dependencies.config, member.id);
        } catch {
          console.warn(JSON.stringify({
            event: 'chickpea.managed_connection.schedule_resume_deferred',
            connectionAccountId: member.id,
          }));
        }
      }
    }
    return replaced;
  }

  /**
   * The pages a Notion connection's sign-in reaches now, as one Agent sees
   * them: whether the Agent is limited, and which pages it has chosen.
   */
  async agentPages(input: {
    principal: AuthPrincipal;
    agentId: string;
    connectionAccountId: string;
    signal?: AbortSignal;
  }): Promise<{
    mode: 'all' | 'only';
    pages: Array<ChoosablePage & { chosen: boolean }>;
    complete: boolean;
  }> {
    const { account, binding } = await this.requireAgentOwnedAccount(input);
    this.requireChoiceOwner(input.principal, account);
    const { pages, complete } = await this.choosablePages(this.pageScopedPolicy(account), input.signal);
    const choice = readAgentPageChoice(binding.resourceConstraints);
    const chosen = choice && new Set(choice);
    return {
      mode: choice ? 'only' : 'all',
      pages: pages.map(({ id, ...page }) => ({ ...page, chosen: !chosen || chosen.has(id) })),
      complete,
    };
  }

  /**
   * Choose what one Agent may do with a ready managed connection: one or more
   * of the catalog capabilities its sign-in covers (choosableCapabilities). One
   * the account does not list yet joins its ceiling first, as
   * addManagedCapabilities does; on a personal connection only its owner widens
   * the ceiling. The sign-in it shares with other Agents stays as it is.
   */
  async setManagedCapabilities(input: {
    principal: AuthPrincipal;
    agentId: string;
    connectionAccountId: string;
    expectedRevision: number;
    allowedCapabilities: readonly string[];
  }): Promise<{ account: ConnectionAccount; binding: AgentConnectionBinding }> {
    const { account, binding } = await this.requireAgentOwnedAccount(input);
    const connector = account.policy.kind === 'managed' ? this.catalog().connector(account.policy.toolkit) : undefined;
    if (account.policy.kind !== 'managed' || account.lifecycle !== 'ready' || !binding.enabled ||
        !connector || connector.providerId !== account.providerId) {
      throw new ManagedCapabilityChoiceError('unavailable');
    }
    const ceiling = account.policy.allowedCapabilities;
    // What the sign-in covers is read from this revision, so the save writes only over it.
    if (account.revision !== input.expectedRevision) {
      throw new ConnectionAccountRevisionConflictError(account.id, input.expectedRevision, account.revision);
    }
    const offered = new Set(choosableCapabilities(connector, account, await this.signInGroup(account)));
    const chosen = [...new Set(input.allowedCapabilities)];
    if (chosen.length === 0) throw new ManagedCapabilityChoiceError('empty');
    if (chosen.some((capability) => !offered.has(capability))) {
      throw new ManagedCapabilityChoiceError('not_allowed');
    }
    const added = chosen.filter((capability) => !ceiling.includes(capability));
    if (added.length > 0 && account.ownerKind === 'member' &&
        account.ownerMembershipId !== input.principal.membershipId) {
      throw new AuthorizationError();
    }
    if (resourceConstraintsUnreadable(binding)) throw new ManagedCapabilityChoiceError('unavailable');
    // As setAgentPages does, the account revision orders this choice against a
    // reconnect or resource change, and the binding is written only as it was read.
    // A file the Agent creates moves the binding too, so a lost write reads it again.
    // The ceiling widens first: an Agent uses only what its binding lists too.
    const allowedCapabilities = [...ceiling, ...added];
    const updatedAccount = await this.dependencies.config.putConnectionAccount(
      { ...account, policy: { ...account.policy, allowedCapabilities } },
      input.expectedRevision,
      { kind: 'member', membershipId: input.principal.membershipId },
    );
    if (added.length > 0) {
      console.info(JSON.stringify({
        event: 'chickpea.managed_connection.capabilities_added',
        connectionAccountId: account.id,
        agentId: input.agentId,
        actorMembershipId: input.principal.membershipId,
        capabilities: added,
      }));
    }
    let current: AgentConnectionBinding | undefined = binding;
    for (let attempt = 1; current?.agentId === binding.agentId && current.enabled && attempt <= 3; attempt += 1) {
      if (resourceConstraintsUnreadable(current)) throw new ManagedCapabilityChoiceError('unavailable');
      const updatedBinding = await this.dependencies.config.putAgentConnectionBindingIfUnchanged(current, {
        ...current,
        allowedCapabilities: chosen,
      }, { kind: 'member', membershipId: input.principal.membershipId });
      if (updatedBinding) return { account: updatedAccount, binding: updatedBinding };
      current = await this.dependencies.config.getAgentConnectionBindingForAccount(account.id);
    }
    throw new ConnectionAccountRevisionConflictError(account.id, input.expectedRevision, updatedAccount.revision);
  }

  /**
   * Add catalog capabilities to one Agent's ready managed connection: to the
   * account's ceiling and to this Agent's binding. As in Admin's tool editor,
   * each must be one its sign-in covers (choosableCapabilities), so a write
   * needs a sign-in issued for writing.
   * The actor needs the authority Admin's tool editor needs, and for a
   * personal connection must be its owner, since this widens what its sign-in
   * is used for. Its chosen resources and every other account and binding
   * stay as they are. Returns the ones added; one both already list is left
   * as it is.
   */
  async addManagedCapabilities(input: {
    principal: AuthPrincipal;
    agentId: string;
    connectionAccountId: string;
    capabilities: readonly string[];
  }): Promise<string[]> {
    const { account, binding } = await this.requireAgentOwnedAccount(input);
    if (account.ownerKind === 'member' && account.ownerMembershipId !== input.principal.membershipId) {
      throw new AuthorizationError();
    }
    const connector = account.policy.kind === 'managed' ? this.catalog().connector(account.policy.toolkit) : undefined;
    if (account.policy.kind !== 'managed' || account.lifecycle !== 'ready' || !binding.enabled ||
        !connector || connector.providerId !== account.providerId) {
      throw new ManagedCapabilityChoiceError('unavailable');
    }
    const asked = [...new Set(input.capabilities)];
    const catalogued = new Set(connector.capabilities.map(({ id }) => id));
    if (asked.length === 0) throw new ManagedCapabilityChoiceError('empty');
    if (asked.some((id) => !catalogued.has(id))) throw new ManagedCapabilityChoiceError('not_allowed');
    const covered = new Set(choosableCapabilities(connector, account, await this.signInGroup(account)));
    if (asked.some((id) => !covered.has(id))) throw new ManagedCapabilityChoiceError('read_sign_in');
    if (resourceConstraintsUnreadable(binding)) throw new ManagedCapabilityChoiceError('unavailable');
    const ceiling = account.policy.allowedCapabilities;
    const added = asked.filter((id) => !ceiling.includes(id) || !binding.allowedCapabilities.includes(id));
    if (added.length === 0) return added;
    // As setManagedCapabilities does, the account revision orders this against a reconnect or
    // resource change. The ceiling widens first: an Agent uses only what its binding lists too,
    // so a binding write refused after it grants nothing.
    const allowedCapabilities = [...new Set([...ceiling, ...asked])];
    const updatedAccount = await this.dependencies.config.putConnectionAccount({
      ...account,
      policy: { ...account.policy, allowedCapabilities },
    }, account.revision, { kind: 'member', membershipId: input.principal.membershipId });
    // Logged once the ceiling widens, as setManagedCapabilities does, so a binding write lost after it is still seen.
    console.info(JSON.stringify({
      event: 'chickpea.managed_connection.capabilities_added',
      connectionAccountId: account.id,
      agentId: input.agentId,
      actorMembershipId: input.principal.membershipId,
      capabilities: added,
    }));
    const updatedBinding = await this.dependencies.config.putAgentConnectionBindingIfUnchanged(binding, {
      ...binding,
      allowedCapabilities: [...new Set([...binding.allowedCapabilities, ...asked])],
    }, { kind: 'member', membershipId: input.principal.membershipId });
    if (!updatedBinding) {
      throw new ConnectionAccountRevisionConflictError(account.id, account.revision, updatedAccount.revision);
    }
    return added;
  }

  /**
   * Limit one Agent to chosen pages, named by their handles, or give it all of
   * them again. Every chosen page must be one agentPages lists for this Agent now.
   */
  async setAgentPages(input: {
    principal: AuthPrincipal;
    agentId: string;
    connectionAccountId: string;
    expectedRevision: number;
    choice: { mode: 'all' } | { mode: 'only'; pages: readonly string[] };
    signal?: AbortSignal;
  }): Promise<{ account: ConnectionAccount; binding: AgentConnectionBinding }> {
    const requested = requestedPages(input.choice);
    const { account, binding } = await this.requireAgentOwnedAccount(input);
    this.requireChoiceOwner(input.principal, account);
    if (account.revision !== input.expectedRevision) {
      throw new ManagedResourceSelectionError('stale', 'Managed connection changed');
    }
    const policy = this.pageScopedPolicy(account);
    const chosen = requested && await this.chosenPages(policy, requested, input.signal);
    // The listing took a while. As selectManagedResources does, let the store refuse a
    // revision another edit has moved, then change only the choice on the binding as it is now.
    let updatedAccount: ConnectionAccount;
    try {
      updatedAccount = await this.dependencies.config.putConnectionAccount(account, input.expectedRevision, { kind: 'member', membershipId: input.principal.membershipId });
    } catch (error) {
      if (error instanceof ConnectionAccountRevisionConflictError) {
        throw new ManagedResourceSelectionError('stale', 'Managed connection changed');
      }
      throw error;
    }
    const current = await this.dependencies.config.getAgentConnectionBindingForAccount(account.id);
    if (!current || current.agentId !== binding.agentId) throw new AuthorizationError();
    if (resourceConstraintsUnreadable(current)) {
      throw new ManagedResourceSelectionError('invalid', 'Notion page choice is invalid');
    }
    const updatedBinding = await this.dependencies.config.putAgentConnectionBindingIfUnchanged(current, {
      ...current,
      resourceConstraints: writeAgentPageChoice(current.resourceConstraints, chosen),
    }, { kind: 'member', membershipId: input.principal.membershipId });
    if (!updatedBinding) throw new ManagedResourceSelectionError('stale', 'Managed connection changed');
    return { account: updatedAccount, binding: updatedBinding };
  }

  /** The pages a sign-in lists that an Agent may choose, each with the handle the browser names it by. */
  private async choosablePages(
    policy: ConnectionAccountManagedPolicy,
    signal?: AbortSignal,
  ): Promise<{ pages: Array<ChoosablePage & { id: NotionId }>; complete: boolean }> {
    const { roots, complete } = pageRoots(await this.listPages(policy, signal));
    return {
      pages: await Promise.all(roots.map(async ({ id, kind, label }) =>
        ({ id, handle: await notionPageHandle(id), kind, label }))),
      complete,
    };
  }

  private async chosenPages(
    policy: ConnectionAccountManagedPolicy,
    handles: readonly unknown[],
    signal?: AbortSignal,
  ): Promise<NotionId[]> {
    const { pages } = await this.choosablePages(policy, signal);
    const byHandle = new Map(pages.map(({ handle, id }) => [handle, id]));
    return [...new Set(handles.map((handle) => {
      const id = typeof handle === 'string' ? byHandle.get(handle) : undefined;
      if (!id) throw new ManagedResourceSelectionError('invalid', 'Notion page is not available');
      return id;
    }))];
  }

  private pageScopedPolicy(account: ConnectionAccount): ConnectionAccountManagedPolicy {
    const connector = account.policy.kind === 'managed'
      ? this.catalog().connector(account.policy.toolkit)
      : undefined;
    if (account.policy.kind !== 'managed' || account.lifecycle === 'revoked' ||
        connector?.reach !== 'notionPages' || connector.providerId !== account.providerId) {
      throw new ManagedResourceSelectionError('invalid', 'Page choice is unavailable for this connection');
    }
    return account.policy;
  }

  /** The Google files one Agent may use on a connection, and what Google says now about up to ten of them. */
  async agentFiles(input: AgentFileInput): Promise<AgentFiles> {
    const { agentFiles } = await import('./google-file-picker.ts');
    return agentFiles(await this.googleFileConnection(input), input.signal);
  }

  async searchAgentFiles(input: AgentFileInput & { query: string }): Promise<AgentFileSearch> {
    const { searchAgentFiles } = await import('./google-file-picker.ts');
    return searchAgentFiles(await this.googleFileConnection(input), input.query, input.signal);
  }

  async setAgentFiles(input: AgentFileInput & { choice: AgentFileChoice }): Promise<AgentFiles> {
    const { setAgentFiles } = await import('./google-file-picker.ts');
    return setAgentFiles(await this.googleFileConnection(input), input.choice, { kind: 'member', membershipId: input.principal.membershipId }, input.signal);
  }

  /** Refuses any connection whose connector has no Google file limit, before its choice is read or written. */
  private async googleFileConnection(input: AgentFileInput): Promise<GoogleFileConnection> {
    const { account, binding } = await this.requireAgentOwnedAccount(input);
    this.requireChoiceOwner(input.principal, account);
    const policy = account.policy;
    const connector = policy.kind === 'managed' ? this.catalog().connector(policy.toolkit) : undefined;
    if (policy.kind !== 'managed' || account.lifecycle === 'revoked' ||
        connector?.reach !== 'googleFiles' || connector.providerId !== account.providerId) {
      throw new ManagedResourceSelectionError('invalid', 'File choice is unavailable for this connection');
    }
    return {
      config: this.dependencies.config,
      catalog: this.catalog(),
      account,
      policy,
      binding,
      finder: (await this.managedProvider(policy.adapterId))?.googleFiles,
    };
  }

  private async listPages(
    policy: ConnectionAccountManagedPolicy,
    signal?: AbortSignal,
  ): Promise<NotionPageListing> {
    const provider = await this.managedProvider(policy.adapterId);
    if (!provider?.listPages) {
      throw new ManagedResourceSelectionError('unavailable', 'Managed page listing is unavailable');
    }
    let listing: ManagedPageListing;
    try {
      listing = await provider.listPages({ policy, ...(signal ? { signal } : {}) });
    } catch {
      throw new ManagedResourceSelectionError('unavailable', 'Managed page listing failed');
    }
    const parsed = parsePageListing(listing);
    if (!parsed) throw new ManagedResourceSelectionError('unavailable', 'Managed page listing is invalid');
    return parsed;
  }

  /** After signing in again, pages a whole listing leaves out leave every member's choice. */
  private async prunePageChoices(
    members: readonly ConnectionAccount[],
    listing: NotionPageListing,
  ): Promise<void> {
    if (!listing.complete) return;
    const listed = new Set(listing.pages.map(({ id }) => id));
    for (const member of members) {
      try {
        // A write lands only on the binding it read, so a choice narrowed in between is read
        // again rather than written back.
        for (let attempt = 1; ; attempt += 1) {
          const binding = await this.dependencies.config.getAgentConnectionBindingForAccount(member.id);
          const choice = readAgentPageChoice(binding?.resourceConstraints);
          if (!binding || choice === undefined || choice.every((id) => listed.has(id))) break;
          const pruned = await this.dependencies.config.putAgentConnectionBindingIfUnchanged(binding, {
            ...binding,
            resourceConstraints: writeAgentPageChoice(
              binding.resourceConstraints,
              choice.filter((id) => listed.has(id)),
            ),
          }, 'system');
          if (pruned) break;
          if (attempt === 3) throw new Error('Agent connection binding kept changing');
        }
      } catch {
        console.warn(JSON.stringify({
          event: 'chickpea.managed_connection.page_choice_update_deferred',
          connectionAccountId: member.id,
        }));
      }
    }
  }

  /** For each managed account in the workspace, by id, what Admin's tool editor offers on it (choosableCapabilities). */
  async managedCapabilityChoices(workspaceId: string): Promise<Map<string, string[]>> {
    return managedCapabilityChoicesOf(await this.dependencies.config.listConnectionAccounts(workspaceId), this.catalog());
  }

  /** The auth-config lane a new sign-in for this managed account must use; see signInGroupAccessLane. */
  async signInAccessLane(account: ConnectionAccount): Promise<ManagedAccessLane> {
    const connector = account.policy.kind === 'managed'
      ? this.catalog().connector(account.policy.toolkit)
      : undefined;
    if (!connector) throw new Error('Managed connection connector is unavailable');
    return signInGroupAccessLane(connector, await this.signInGroup(account));
  }

  async markManagedAccountExpired(input: {
    adapterId: string;
    accountRef: string;
  }): Promise<number> {
    return markManagedAccountExpired(this.dependencies.config, input);
  }

  /** The live accounts sharing this account's remote account, this one included. */
  private async signInGroup(account: ConnectionAccount): Promise<ConnectionAccount[]> {
    const key = signInGroupKey(account);
    if (!key) return [account];
    return (await this.dependencies.config.listConnectionAccounts(account.workspaceId))
      .filter((candidate) => signInGroupKey(candidate) === key);
  }

  private async findAccount(id: string): Promise<ConnectionAccount> {
    const installations = await this.dependencies.config.listWorkspaceInstallations();
    for (const installation of installations) {
      const account = (await this.dependencies.config.listConnectionAccounts(installation.workspaceId))
        .find((candidate) => candidate.id === id);
      if (account) return account;
    }
    throw new Error(`Unknown connection account ${id}`);
  }

  private captureConnectionReady(
    previousLifecycle: ConnectionAccount['lifecycle'] | undefined,
    account: ConnectionAccount,
    binding: AgentConnectionBinding,
  ): void {
    if (previousLifecycle === 'ready' || account.lifecycle !== 'ready' || !binding.enabled) return;
    try {
      this.dependencies.productTelemetry?.capture({
        event: 'connection_ready',
        workspaceId: account.workspaceId,
        agentId: binding.agentId,
        connectionKind: account.policy.kind,
        ownerKind: account.ownerKind,
        surface: this.dependencies.telemetrySurface ?? 'other',
      });
    } catch {
      // Advisory telemetry never changes a committed connection transition.
    }
  }

  private async requireAgentOwnedAccount(input: {
    principal: AuthPrincipal;
    agentId: string;
    connectionAccountId: string;
  }): Promise<{ account: ConnectionAccount; binding: AgentConnectionBinding }> {
    const agent = await this.dependencies.config.getAgent(input.agentId);
    if (!canEditAgent(input.principal, agent)) throw new AuthorizationError();
    const binding = await this.dependencies.config.getAgentConnectionBindingForAccount(
      input.connectionAccountId,
    );
    if (!binding || binding.agentId !== input.agentId) throw new AuthorizationError();
    const account = await this.findAccount(input.connectionAccountId);
    this.requireManage(input.principal, account);
    return { account, binding };
  }

  private async prepareAccountCreation(input: {
    principal: AuthPrincipal;
    workspaceId: string;
    ownerKind: 'team' | 'member';
    providerId: string;
    label: string;
    purpose?: string;
    identity?: McpConnectionIdentity;
    policy: ConnectionAccountPolicy;
    credential?: string;
    pendingSetup?: boolean;
    issuedAccessLane?: ManagedAccessLane;
  }) {
    requirePermission(
      input.principal,
      input.ownerKind === 'team' ? 'connection.create_team' : 'connection.create_personal',
    );
    let policy = input.policy;
    let pages: NotionPageListing | undefined;
    if (policy.kind === 'managed') {
      const connector = assertManagedAccountPolicy(this.catalog(), input.providerId, policy);
      const accessLane = input.issuedAccessLane ?? managedAccessLane(connector, policy.allowedCapabilities);
      if (!laneCovers(accessLane, managedAccessLane(connector, policy.allowedCapabilities))) {
        throw new ManagedConnectionConflictError('The sign-in does not cover the access this connection needs');
      }
      await this.requireUniqueManagedAccount(policy.adapterId, policy.accountRef);
      const provider = await this.managedProvider(policy.adapterId);
      if (!provider) throw new ManagedConnectionProviderUnavailableError(policy.adapterId);
      const validation = await provider.validate({ policy });
      pages = connector.reach === 'notionPages' && validation?.pages ? parsePageListing(validation.pages) : undefined;
      policy = {
        ...applyManagedValidation(policy, validation),
        signIn: managedSignIn(connector, accessLane, validation, input.principal.membershipId),
      };
      await this.refuseSignInMix({
        principal: input.principal,
        workspaceId: input.workspaceId,
        ownerKind: input.ownerKind,
        connector,
        policy,
      });
    }
    const id = `connection_${this.id()}`;
    const secretRefId = `secret_${this.id()}`;
    const managedConnector = policy.kind === 'managed'
      ? this.catalog().connector(policy.toolkit)
      : undefined;
    const requiresManagedResourceSelection = Boolean(
      managedConnector?.resources?.some(({ required }) => required) &&
      policy.kind === 'managed' && !policy.resourceConstraints,
    );
    const account = {
      id,
      workspaceId: input.workspaceId,
      ownerKind: input.ownerKind,
      ...(input.ownerKind === 'member'
        ? { ownerMembershipId: input.principal.membershipId }
        : {}),
      createdByMembershipId: input.principal.membershipId,
      providerId: input.providerId,
      label: input.label,
      ...(input.purpose ? { purpose: input.purpose } : {}),
      ...(input.identity ? { identity: input.identity } : {}),
      policy,
      secretRefId,
      lifecycle: policy.kind === 'managed'
        ? requiresManagedResourceSelection ? 'pending' as const : 'ready' as const
        : input.credential || !nativeCredentialRequired(policy)
          ? 'ready' as const
          : input.pendingSetup ? 'pending' as const : 'needs_attention' as const,
    };
    return { account, ...(pages ? { pages } : {}) };
  }

  private async requireUniqueManagedAccount(
    adapterId: string,
    accountRef: string,
    excludeConnectionAccountIds: readonly string[] = [],
  ): Promise<void> {
    const normalizedAdapterId = adapterId.trim().toLowerCase();
    const installations = await this.dependencies.config.listWorkspaceInstallations();
    for (const installation of installations) {
      const duplicate = (await this.dependencies.config.listConnectionAccounts(installation.workspaceId))
        .find((account) =>
          !excludeConnectionAccountIds.includes(account.id) &&
          account.lifecycle !== 'revoked' &&
          account.policy.kind === 'managed' &&
          account.policy.adapterId.trim().toLowerCase() === normalizedAdapterId &&
          account.policy.accountRef === accountRef
        );
      if (duplicate) {
        throw new ManagedConnectionConflictError(
          `Managed account ${accountRef} is already committed to another connection`,
        );
      }
    }
  }

  /** Refuse a sign-in whose account already backs a connection of the other owner kind here; nothing is written yet. */
  private async refuseSignInMix(input: {
    principal: AuthPrincipal;
    workspaceId: string;
    ownerKind: 'team' | 'member';
    connector: ManagedConnectorHeader;
    policy: ConnectionAccountManagedPolicy;
  }): Promise<void> {
    if (!input.connector.sharedSignIn) return;
    const mix = signInMix({
      connector: input.connector,
      adapterId: input.policy.adapterId,
      ownerKind: input.ownerKind,
      actorMembershipId: input.principal.membershipId,
      person: input.policy.signIn?.person,
      accounts: await this.dependencies.config.listConnectionAccounts(input.workspaceId),
    });
    if (!mix) return;
    const { account } = mix;
    // Changing a personal connection's pages takes its owner's own sign-in.
    const manageable = account.ownerKind === 'member'
      ? account.ownerMembershipId === input.principal.membershipId
      : canManageOwnedResource(input.principal, account);
    throw new ManagedSignInMixError(signInMixRefusal(input.connector, account.ownerKind, {
      samePerson: mix.samePerson,
      manageable,
    }));
  }

  private catalog(): ManagedConnectorCatalog {
    return this.dependencies.managedCatalog ?? MANAGED_CONNECTOR_CATALOG;
  }

  private async discoverManagedResources(input: {
    policy: Extract<ConnectionAccountPolicy, { kind: 'managed' }>;
    resourceKey: string;
    cursor?: string;
    signal?: AbortSignal;
  }): Promise<{
    resources: Array<{ providerRef: string; label: string; currencyCode?: string }>;
    nextCursor?: string;
  }> {
    const provider = await this.managedProvider(input.policy.adapterId);
    if (!provider?.discoverResources) {
      throw new ManagedResourceSelectionError(
        'unavailable',
        'Managed resource discovery is unavailable',
      );
    }
    let result: Awaited<ReturnType<NonNullable<typeof provider.discoverResources>>>;
    try {
      result = await provider.discoverResources(input);
    } catch {
      throw new ManagedResourceSelectionError(
        'unavailable',
        'Managed resource discovery failed',
      );
    }
    if (!Array.isArray(result.resources) || result.resources.length > 250 ||
        result.nextCursor !== undefined && (
          typeof result.nextCursor !== 'string' || !result.nextCursor.trim() ||
          result.nextCursor.length > 2_000
        )) {
      throw new ManagedResourceSelectionError('unavailable', 'Managed resource response is invalid');
    }
    const resources: Array<{ providerRef: string; label: string; currencyCode?: string }> = [];
    const providerRefs = new Set<string>();
    for (const item of result.resources) {
      if (!item || typeof item.providerRef !== 'string' || typeof item.label !== 'string' ||
          !item.providerRef.trim() || item.providerRef.length > 2_000 ||
          !item.label.trim() || item.label.length > 240 || providerRefs.has(item.providerRef)) {
        throw new ManagedResourceSelectionError('unavailable', 'Managed resource response is invalid');
      }
      if (item.currencyCode !== undefined && !/^[A-Z]{3}$/.test(item.currencyCode)) {
        throw new ManagedResourceSelectionError('unavailable', 'Managed resource response is invalid');
      }
      providerRefs.add(item.providerRef);
      resources.push({
        providerRef: item.providerRef,
        label: item.label.trim(),
        ...(item.currencyCode ? { currencyCode: item.currencyCode } : {}),
      });
    }
    return {
      resources,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }

  private async discoverAllManagedResources(input: {
    policy: Extract<ConnectionAccountPolicy, { kind: 'managed' }>;
    resourceKey: string;
    signal?: AbortSignal;
  }): Promise<Array<{ providerRef: string; label: string; currencyCode?: string }>> {
    const resources: Array<{ providerRef: string; label: string; currencyCode?: string }> = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 20; pageNumber += 1) {
      const page = await this.discoverManagedResources({
        ...input,
        ...(cursor ? { cursor } : {}),
      });
      const remaining = 2_000 - resources.length;
      resources.push(...page.resources.slice(0, remaining));
      if (resources.length >= 2_000) return resources;
      if (!page.nextCursor) return resources;
      if (cursors.has(page.nextCursor)) {
        throw new ManagedResourceSelectionError('unavailable', 'Managed resource pagination is invalid');
      }
      cursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    return resources;
  }

  private requireManage(principal: AuthPrincipal, account: ConnectionAccount): void {
    if (!canManageOwnedResource(principal, account)) throw new AuthorizationError();
  }

  /** A personal connection's pages and files are its owner's to see and choose, whatever the actor's role. */
  private requireChoiceOwner(principal: AuthPrincipal, account: ConnectionAccount): void {
    if (account.ownerKind === 'member' && account.ownerMembershipId !== principal.membershipId) {
      throw new AuthorizationError();
    }
  }

  private id(): string {
    return (this.dependencies.randomId ?? (() => crypto.randomUUID().replace(/-/g, '')))();
  }
}

function assertManagedAccountPolicy(
  catalog: ManagedConnectorCatalog,
  providerId: string,
  policy: Extract<ConnectionAccountPolicy, { kind: 'managed' }>,
): ManagedConnectorHeader {
  const connector = catalog.connector(policy.toolkit);
  const catalogCapabilities = new Set(connector?.capabilities.map(({ id }) => id) ?? []);
  const resourcePolicyValid = !connector?.resources?.length ||
    policy.resourceConstraints === undefined ||
    intersectManagedResourceConstraints(
      connector,
      policy.resourceConstraints,
      projectManagedResourceHandles(policy.resourceConstraints),
    ) !== undefined;
  if (!connector || connector.providerId !== providerId ||
      policy.allowedCapabilities.some((capability) => !catalogCapabilities.has(capability)) ||
      !resourcePolicyValid) {
    throw new Error('Managed connection account policy is invalid');
  }
  return connector;
}

function applyManagedValidation(
  policy: Extract<ConnectionAccountPolicy, { kind: 'managed' }>,
  validation: ManagedConnectionValidationResult | void,
): Extract<ConnectionAccountPolicy, { kind: 'managed' }> {
  if (!validation?.grantSummary) return policy;
  const { items, truncated } = validation.grantSummary;
  if (typeof truncated !== 'boolean' || !Array.isArray(items) || items.length > 20 ||
      items.some((item) =>
        !item || (item.type !== 'page' && item.type !== 'database') ||
        typeof item.label !== 'string' || !item.label.trim() || item.label.length > 240 ||
        (item.id !== undefined && parseNotionId(item.id) !== item.id))) {
    throw new Error('Managed connection grant summary is invalid');
  }
  return {
    ...policy,
    grantSummary: {
      items: items.map(({ id, type, label }) => ({ ...(id ? { id } : {}), type, label: label.trim() })),
      truncated,
    },
  };
}

/**
 * The widest lane the accounts sharing one sign-in need now. Signing in again
 * on a narrower lane would take capabilities from the rest; once no member
 * writes, the next sign-in drops back to read.
 */
function signInGroupAccessLane(
  connector: ManagedConnectorHeader,
  members: readonly ConnectionAccount[],
): ManagedAccessLane {
  return members.some(({ policy }) => policy.kind === 'managed' &&
    managedAccessLane(connector, policy.allowedCapabilities) === 'write') ? 'write' : 'read';
}

function laneCovers(issued: ManagedAccessLane, needed: ManagedAccessLane): boolean {
  return issued === 'write' || needed === 'read';
}

/** The lane an account's credential was issued on; a sign-in saved before that was recorded had the lane its group needs. */
function issuedAccessLane(
  connector: ManagedConnectorHeader,
  account: ConnectionAccount,
  group: readonly ConnectionAccount[],
): ManagedAccessLane {
  return (account.policy.kind === 'managed' ? account.policy.signIn?.accessLane : undefined) ??
    signInGroupAccessLane(connector, group);
}

/**
 * For each managed account among one workspace's `accounts`, by id, what its
 * sign-in covers (choosableCapabilities): what Admin's tool editor offers and
 * the plugin's addTools adds.
 */
export function managedCapabilityChoicesOf(
  accounts: readonly ConnectionAccount[],
  catalog: ManagedConnectorCatalog,
): Map<string, string[]> {
  const groups = new Map(signInGroups(accounts).flatMap((group) => group.map(({ id }) => [id, group] as const)));
  const choices = new Map<string, string[]>();
  for (const account of accounts) {
    const connector = account.policy.kind === 'managed' ? catalog.connector(account.policy.toolkit) : undefined;
    if (connector?.providerId !== account.providerId) continue;
    choices.set(account.id, choosableCapabilities(connector, account, groups.get(account.id) ?? [account]));
  }
  return choices;
}

/**
 * What Admin's tool editor and the plugin's addTools may give an Agent on a
 * managed account: every capability the catalog lists now whose lane the
 * account's credential covers, in catalog order. Composio issues each
 * credential from the auth config for its toolkit and lane, and that config
 * alone sets the scopes: signing in again on the lane grants nothing more, so
 * a capability catalogued since needs no new sign-in.
 */
function choosableCapabilities(
  connector: ManagedConnectorHeader,
  account: ConnectionAccount,
  group: readonly ConnectionAccount[],
): string[] {
  const issued = issuedAccessLane(connector, account, group);
  return connector.capabilities
    .filter(({ accessLane }) => laneCovers(issued, accessLane))
    .map(({ id }) => id);
}

/**
 * Every sign-in records the member who completed it. A connector whose
 * sign-ins may be shared also records whose sign-in it is: the person the
 * provider named for this sign-in, or the signer when it names nobody.
 */
function managedSignIn(
  connector: ManagedConnectorHeader,
  accessLane: ManagedAccessLane,
  validation: ManagedConnectionValidationResult | void,
  signerMembershipId: string,
): ManagedSignIn {
  const person = validation?.person ??
    (connector.sharedSignIn ? `member:${signerMembershipId}` : undefined);
  return { ...(person ? { person } : {}), accessLane, signedBy: signerMembershipId };
}

/**
 * Which source named the person behind a saved shared sign-in decides whether
 * shared-page separation can tell two Chickpea members apart; the person
 * itself is never logged.
 */
function logSignInRecorded(account: ConnectionAccount): void {
  const policy = account.policy;
  if (policy.kind !== 'managed' || !policy.signIn ||
      !MANAGED_CONNECTOR_CATALOG.connector(policy.toolkit)?.sharedSignIn) return;
  console.info(JSON.stringify({
    event: 'chickpea.managed_connection.sign_in_recorded',
    toolkit: policy.toolkit,
    accessLane: policy.signIn.accessLane,
    personSource: policy.signIn.person?.startsWith('member:') ? 'member' : 'provider',
  }));
}

/** The live sign-in groups among a workspace's accounts. */
function signInGroups(accounts: readonly ConnectionAccount[]): ConnectionAccount[][] {
  const groups = new Map<string, ConnectionAccount[]>();
  for (const account of accounts) {
    const key = signInGroupKey(account);
    if (key) groups.set(key, [...groups.get(key) ?? [], account]);
  }
  return [...groups.values()];
}

/** The pages a choice names, or undefined for all of them; any other choice is refused before Notion is asked. */
function requestedPages(choice: unknown): readonly unknown[] | undefined {
  const mode = isRecord(choice) ? choice.mode : undefined;
  const pages = isRecord(choice) ? choice.pages : undefined;
  if (mode === 'all') return undefined;
  if (mode === 'only' && Array.isArray(pages) && pages.length <= MAX_NOTION_PAGES) return pages;
  throw new ManagedResourceSelectionError('invalid', 'Notion page choice is invalid');
}

/** Every page in canonical form; undefined when the provider returned anything else. */
function parsePageListing(listing: ManagedPageListing): NotionPageListing | undefined {
  const pages = listing.pages.flatMap((page): NotionListedPage[] => {
    const id = parseNotionId(page.id);
    const parent = page.parent === undefined ? undefined : parseNotionId(page.parent);
    return id === page.id && parent === page.parent && (page.kind === 'page' || page.kind === 'database') &&
      typeof page.label === 'string'
      ? [{ id, kind: page.kind, label: page.label, ...(parent ? { parent } : {}) }]
      : [];
  });
  return pages.length === listing.pages.length ? { pages, complete: listing.complete === true } : undefined;
}

async function managedResourceHandle(resourceKey: string, providerRef: string): Promise<string> {
  const hex = await sha256Hex(`${resourceKey}\u0000${providerRef}`);
  return `resource_${hex.slice(0, 32)}`;
}

/** The connection account an OAuth credential ref belongs to, if any. */
export async function findConnectionAccountForOAuthRef(
  config: Pick<ConfigStore, 'listWorkspaceInstallations' | 'listConnectionAccounts'>,
  ref: { agentId: string; connectionId: string },
  workspaceId?: string,
): Promise<ConnectionAccount | undefined> {
  const id = connectionAccountIdFromOAuthRef(ref);
  if (!id) return undefined;
  const workspaces = workspaceId
    ? [{ workspaceId }]
    : await config.listWorkspaceInstallations();
  for (const workspace of workspaces) {
    const account = (await config.listConnectionAccounts(workspace.workspaceId))
      .find((candidate) => candidate.id === id);
    if (account) return account;
  }
  return undefined;
}

/** A rejected native grant may only demote the account observed before refresh. */
export async function markApiOAuthAccountExpired(
  config: ConfigStore,
  account: ConnectionAccount,
): Promise<void> {
  await markConnectionAccountNeedsAttention(config, account, attentionNow('sign_in_expired'));
}

/** Demote one exact account revision and pause work that depends on it. */
export async function markConnectionAccountNeedsAttention(
  config: ConfigStore,
  account: ConnectionAccount,
  attention: ConnectionAttention,
): Promise<boolean> {
  const demoted = await demoteConnectionAccount(config, account, attention);
  if (demoted?.pauseFailed) throw demoted.pauseFailed.error;
  return demoted !== undefined;
}

/** Why an account is turned off, as of now. */
export function attentionNow(code: ConnectionAttentionCode): ConnectionAttention {
  return { code, at: Date.now() };
}

/**
 * Store a conversation's tool listing on one exact account revision: its
 * tools and what the listing learned, and nothing else. The grant, its
 * limits, the lifecycle and any reason stay as they were. False when another
 * write changed the account first.
 */
export async function recordConnectionAccountListing(
  config: ConfigStore,
  account: ConnectionAccount,
  listing: Pick<ConnectionAccountMcpPolicy, 'discoveredTools' | 'toolsListed'>,
): Promise<boolean> {
  if (account.policy.kind !== 'mcp') return false;
  return putConnectionAccountIfCurrent(config, {
    ...account,
    policy: {
      ...account.policy, discoveredTools: listing.discoveredTools,
      ...(listing.toolsListed ? { toolsListed: listing.toolsListed } : {}),
    },
  }, account.revision);
}

/**
 * Demote one exact account revision, with why (replacing any earlier reason),
 * and pause work that depends on it. Returns how many active schedules it
 * paused, or undefined when another write changed the account first. A pause
 * that fails after the demotion landed is returned, not thrown.
 */
export async function demoteConnectionAccount(
  config: ConfigStore,
  account: ConnectionAccount,
  attention: ConnectionAttention,
): Promise<{ pausedSchedules: number; pauseFailed?: { error: unknown } } | undefined> {
  const index = await demotionScheduleIndex(config, account);
  if (!await putConnectionAccountIfCurrent(
    config, { ...account, lifecycle: 'needs_attention', policy: withAttention(account.policy, attention) }, account.revision,
  )) return undefined;
  try {
    return { pausedSchedules: await pauseDependentSchedules(config, account.id, index) };
  } catch (error) {
    return { pausedSchedules: 0, pauseFailed: { error } };
  }
}

/** A key connection now signs in with OAuth, not yet done: needs attention, no schedule paused. */
export async function switchConnectionAccountToSignIn(
  config: Pick<ConfigStore, 'putConnectionAccount'>,
  account: ConnectionAccount,
  policy: ConnectionAccountMcpPolicy,
  expectedRevision: number,
  editor: AgentEditor,
): Promise<ConnectionAccount> {
  return config.putConnectionAccount({
    ...account,
    lifecycle: 'needs_attention',
    policy: withAttention(policy, attentionNow('switched_to_sign_in')),
  }, expectedRevision, editor);
}

function withAttention(policy: ConnectionAccountPolicy, attention: ConnectionAttention): ConnectionAccountPolicy {
  return policy.kind === 'managed' ? policy : { ...policy, attention };
}

/** How many active schedules demoting this account would pause, changing nothing. */
export async function countSchedulesPausedByDemotion(
  config: ConfigStore,
  account: ConnectionAccount,
): Promise<number> {
  const index = await demotionScheduleIndex(config, account);
  return [...index.pausableScheduleIdsByConnection.get(account.id) ?? []]
    .filter((scheduleId) => index.schedules.get(scheduleId)?.state === 'active').length;
}

/**
 * Resume the schedules a demotion of this account paused, once a new key or
 * sign-in made it ready. The credential is saved either way, so a failure is
 * logged and left for the next ready transition to finish.
 */
export async function resumeSchedulesForReadyAccount(
  config: ConfigStore,
  connectionAccountId: string,
): Promise<void> {
  try {
    await resumeDependentSchedules(config, connectionAccountId);
  } catch {
    console.warn(JSON.stringify({
      event: 'chickpea.connection.schedule_resume_deferred',
      connectionAccountId,
    }));
  }
}

/** The schedule index as it stands while the account is still usable. */
async function demotionScheduleIndex(
  config: ConfigStore,
  account: ConnectionAccount,
): Promise<ConnectionScheduleIndex> {
  const workspaceAccounts = await config.listConnectionAccounts(account.workspaceId);
  return buildConnectionScheduleIndex(config, new Map([[
    account.workspaceId,
    workspaceAccounts.map((candidate) => candidate.id === account.id
      ? { ...candidate, lifecycle: 'ready' as const }
      : candidate),
  ]]));
}

/** A provider cancellation may demote only the pending MCP attempt it consumed. */
export async function markCancelledMcpOAuthAccount(
  config: ConfigStore,
  input: {
    connectionAccountId: string;
    serverUrl: string;
    accountRevision?: number;
    oauthAttemptId?: string;
  },
): Promise<boolean> {
  if (input.accountRevision === undefined || !input.oauthAttemptId) return false;
  let account: ConnectionAccount | undefined;
  for (const installation of await config.listWorkspaceInstallations()) {
    account = (await config.listConnectionAccounts(installation.workspaceId)).find(
      (candidate) => candidate.id === input.connectionAccountId,
    );
    if (account) break;
  }
  if (!account || account.lifecycle !== 'pending' || account.revision !== input.accountRevision ||
      account.policy.kind !== 'mcp' || account.policy.authMode !== 'oauth' ||
      account.policy.oauthAttemptId !== input.oauthAttemptId ||
      !sameMcpServerUrl(account.policy.url, input.serverUrl)) return false;
  return markConnectionAccountNeedsAttention(config, account, attentionNow('sign_in_failed'));
}

export async function markManagedAccountExpired(
  config: ConfigStore,
  input: { adapterId: string; accountRef: string },
): Promise<number> {
  const normalizedAdapterId = input.adapterId.trim().toLowerCase();
  let changed = 0;
  for (const installation of await config.listWorkspaceInstallations()) {
    const accounts = await config.listConnectionAccounts(installation.workspaceId);
    for (const account of accounts) {
      if (!matchesManagedRemoteAccount(account, normalizedAdapterId, input.accountRef)) continue;
      let current: ConnectionAccount | undefined = account;
      let pauseSchedules = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (!matchesManagedRemoteAccount(current, normalizedAdapterId, input.accountRef)) break;
        if (current.lifecycle === 'needs_attention') {
          pauseSchedules = true;
          break;
        }
        if (await putConnectionAccountIfCurrent(
          config,
          { ...current, lifecycle: 'needs_attention' },
          current.revision,
        )) {
          changed += 1;
          pauseSchedules = true;
          break;
        }
        current = (await config.listConnectionAccounts(installation.workspaceId))
          .find((candidate) => candidate.id === account.id);
        if (matchesManagedRemoteAccount(current, normalizedAdapterId, input.accountRef) &&
            current.lifecycle === 'needs_attention') {
          pauseSchedules = true;
          break;
        }
        if (attempt === 2 &&
            matchesManagedRemoteAccount(current, normalizedAdapterId, input.accountRef) &&
            current.lifecycle !== 'needs_attention') {
          throw new ManagedConnectionConflictError(
            'Managed account expiry could not be persisted. Retry delivery.',
          );
        }
      }
      if (pauseSchedules) await pauseDependentSchedules(config, account.id);
    }
  }
  return changed;
}

function matchesManagedRemoteAccount(
  account: ConnectionAccount | undefined,
  normalizedAdapterId: string,
  accountRef: string,
): account is ConnectionAccount & { policy: Extract<ConnectionAccountPolicy, { kind: 'managed' }> } {
  return Boolean(account && account.lifecycle !== 'revoked' && account.policy.kind === 'managed' &&
    account.policy.adapterId.trim().toLowerCase() === normalizedAdapterId &&
    account.policy.accountRef === accountRef);
}

export async function markManagedProviderAccountsUnavailable(
  config: ConfigStore,
  input: { adapterId: string },
): Promise<{ accounts: number; schedules: number; retryable: number }> {
  const normalizedAdapterId = input.adapterId.trim().toLowerCase();
  const installations = await config.listWorkspaceInstallations();
  const accountsByWorkspace = await listConnectionAccountsByWorkspace(config, installations);
  const scheduleIndex = await buildConnectionScheduleIndex(config, accountsByWorkspace);
  let accounts = 0;
  let schedules = 0;
  let retryable = 0;
  for (const installation of installations) {
    for (const account of accountsByWorkspace.get(installation.workspaceId) ?? []) {
      if (account.lifecycle === 'revoked' || account.policy.kind !== 'managed' ||
          account.policy.adapterId.trim().toLowerCase() !== normalizedAdapterId) continue;
      if (account.lifecycle !== 'needs_attention') {
        const updated = { ...account, lifecycle: 'needs_attention' as const };
        if (!await putConnectionAccountIfCurrent(
          config,
          updated,
          account.revision,
        )) {
          retryable += 1;
          continue;
        }
        cacheConnectionAccount(scheduleIndex, updated);
        accounts += 1;
      }
      try {
        schedules += await pauseDependentSchedules(config, account.id, scheduleIndex);
      } catch {
        retryable += 1;
        console.warn(JSON.stringify({
          event: 'chickpea.managed_connection.schedule_pause_deferred',
          connectionAccountId: account.id,
        }));
      }
    }
  }
  return { accounts, schedules, retryable };
}

export type ManagedProviderAccountInspection =
  | 'match'
  | 'missing'
  | 'mismatch'
  | 'transient';

export async function reconcileManagedProviderAccounts(
  config: ConfigStore,
  input: {
    adapterId: string;
    generation: number;
    lineage: string;
    inspect(input: {
      accountRef: string;
      principalRef: string;
      toolkit: string;
    }): Promise<ManagedProviderAccountInspection>;
    maxInspections?: number;
  },
): Promise<{ restored: number; needsAttention: number; retryable: number }> {
  if (!Number.isSafeInteger(input.generation) || input.generation < 1 ||
      !/^[a-f0-9]{24}$/.test(input.lineage)) {
    throw new Error('Managed provider reconciliation input is invalid');
  }
  const maxInspections = input.maxInspections ?? 25;
  if (!Number.isSafeInteger(maxInspections) || maxInspections < 1 || maxInspections > 100) {
    throw new Error('Managed provider reconciliation batch is invalid');
  }
  const normalizedAdapterId = input.adapterId.trim().toLowerCase();
  const installations = await config.listWorkspaceInstallations();
  const accountsByWorkspace = await listConnectionAccountsByWorkspace(config, installations);
  const scheduleIndex = await buildConnectionScheduleIndex(config, accountsByWorkspace);
  let restored = 0;
  let needsAttention = 0;
  let retryable = 0;
  let inspectionCount = 0;
  for (const installation of installations) {
    // Accounts sharing one sign-in hold one remote account: inspect it once
    // and move every member together.
    const groups = new Map<string, { policy: ConnectionAccountManagedPolicy; members: ConnectionAccount[] }>();
    for (const account of accountsByWorkspace.get(installation.workspaceId) ?? []) {
      const key = signInGroupKey(account);
      if (!key || account.policy.kind !== 'managed' ||
          account.policy.adapterId.trim().toLowerCase() !== normalizedAdapterId) continue;
      const group = groups.get(key) ?? { policy: account.policy, members: [] };
      group.members.push(account);
      groups.set(key, group);
    }
    for (const { policy, members } of groups.values()) {
      if (policy.providerGeneration === input.generation &&
          policy.providerLineage === input.lineage) {
        for (const account of members) {
          try {
            if (account.lifecycle === 'ready') {
              await resumeDependentSchedules(config, account.id, scheduleIndex);
            } else if (account.lifecycle === 'needs_attention') {
              await pauseDependentSchedules(config, account.id, scheduleIndex);
            }
          } catch {
            retryable += 1;
            console.warn(JSON.stringify({
              event: 'chickpea.managed_connection.schedule_reconciliation_deferred',
              connectionAccountId: account.id,
            }));
          }
        }
        continue;
      }
      if (inspectionCount >= maxInspections) {
        retryable += 1;
        continue;
      }
      inspectionCount += 1;
      let inspection: ManagedProviderAccountInspection;
      try {
        inspection = await input.inspect({
          accountRef: policy.accountRef,
          principalRef: policy.principalRef,
          toolkit: policy.toolkit,
        });
      } catch {
        inspection = 'transient';
      }
      if (inspection === 'transient') {
        retryable += 1;
        continue;
      }
      const connector = MANAGED_CONNECTOR_CATALOG.connector(policy.toolkit);
      const lifecycle = inspection !== 'match'
        ? 'needs_attention' as const
        : connector?.resources?.some((resource) =>
            resource.required && !(policy.resourceConstraints?.[resource.key]?.length)
          ) ? 'pending' as const : 'ready' as const;
      let updated: ConnectionAccount[];
      try {
        updated = await config.applySignInGroup({
          adapterId: policy.adapterId,
          accountRef: policy.accountRef,
          members: members.map(({ id, revision }) => ({ connectionAccountId: id, expectedRevision: revision })),
          shared: {
            ...signInGroupPolicy(policy),
            providerGeneration: input.generation,
            providerLineage: input.lineage,
          },
          lifecycle,
        }, 'system');
      } catch (error) {
        if (!(error instanceof ConnectionAccountRevisionConflictError) &&
            !(error instanceof ManagedSignInGroupConflictError)) throw error;
        retryable += 1;
        continue;
      }
      for (const account of updated) {
        cacheConnectionAccount(scheduleIndex, account);
        try {
          if (lifecycle === 'needs_attention') {
            await pauseDependentSchedules(config, account.id, scheduleIndex);
          } else if (lifecycle === 'ready') {
            await resumeDependentSchedules(config, account.id, scheduleIndex);
          }
        } catch {
          retryable += 1;
          console.warn(JSON.stringify({
            event: lifecycle === 'needs_attention'
              ? 'chickpea.managed_connection.schedule_pause_deferred'
              : 'chickpea.managed_connection.schedule_resume_deferred',
            connectionAccountId: account.id,
          }));
        }
      }
      if (lifecycle === 'needs_attention') needsAttention += updated.length;
      else restored += updated.length;
    }
  }
  return { restored, needsAttention, retryable };
}

interface ConnectionScheduleIndex {
  schedules: Map<string, AgentScheduleReference>;
  bindingsByAgent: Map<string, AgentConnectionBinding[]>;
  accountsByWorkspace: Map<string, ConnectionAccount[]>;
  archivedAgentIds: Set<string>;
  requiredScheduleIdsByConnection: Map<string, Set<string>>;
  pausableScheduleIdsByConnection: Map<string, Set<string>>;
  pausedScheduleIdsByConnection: Map<string, Set<string>>;
}

async function buildConnectionScheduleIndex(
  config: ConfigStore,
  knownAccountsByWorkspace = new Map<string, ConnectionAccount[]>(),
): Promise<ConnectionScheduleIndex> {
  const agents = await config.listAgents();
  const index: ConnectionScheduleIndex = {
    schedules: new Map(),
    bindingsByAgent: new Map(),
    accountsByWorkspace: new Map(knownAccountsByWorkspace),
    archivedAgentIds: new Set(agents.filter(({ lifecycle }) => lifecycle === 'archived')
      .map(({ id }) => id)),
    requiredScheduleIdsByConnection: new Map(),
    pausableScheduleIdsByConnection: new Map(),
    pausedScheduleIdsByConnection: new Map(),
  };
  const schedulesByAgent = await Promise.all(agents.map(async ({ id }) => {
    const [bindings, schedules] = await Promise.all([
      config.listAgentConnectionBindings(id),
      config.listAgentScheduleReferences(id),
    ]);
    index.bindingsByAgent.set(id, bindings);
    return schedules;
  }));
  const schedules = schedulesByAgent.flat();
  const workspaceIds = new Set(schedules.map(({ workspaceId }) => workspaceId));
  await Promise.all([...workspaceIds].map(async (workspaceId) => {
    if (index.accountsByWorkspace.has(workspaceId)) return;
    index.accountsByWorkspace.set(workspaceId, await config.listConnectionAccounts(workspaceId));
  }));
  for (const schedule of schedules) indexConnectionSchedule(index, schedule);
  return index;
}

async function listConnectionAccountsByWorkspace(
  config: ConfigStore,
  installations: Awaited<ReturnType<ConfigStore['listWorkspaceInstallations']>>,
): Promise<Map<string, ConnectionAccount[]>> {
  return new Map(await Promise.all(installations.map(async ({ workspaceId }) => [
    workspaceId,
    await config.listConnectionAccounts(workspaceId),
  ] as const)));
}

function cacheConnectionAccount(
  index: ConnectionScheduleIndex,
  account: ConnectionAccount,
): void {
  const accounts = index.accountsByWorkspace.get(account.workspaceId) ?? [];
  index.accountsByWorkspace.set(account.workspaceId, [
    ...accounts.filter(({ id }) => id !== account.id),
    account,
  ]);
}

function indexConnectionSchedule(
  index: ConnectionScheduleIndex,
  schedule: AgentScheduleReference,
  previous?: AgentScheduleReference,
): void {
  if (previous) removeConnectionScheduleFromIndex(index, previous);
  index.schedules.set(schedule.scheduleId, schedule);
  const pausedBy = schedule.connectionPauseAccountIds ?? [];
  const recoverable = recoverableConnectionIds(index, schedule);
  for (const connectionAccountId of schedule.requiredConnectionAccountIds) {
    addScheduleIndexEntry(
      index.requiredScheduleIdsByConnection,
      connectionAccountId,
      schedule.scheduleId,
    );
    if (schedule.state !== 'archived') {
      if (!recoverable.has(connectionAccountId)) continue;
      addScheduleIndexEntry(
        index.pausableScheduleIdsByConnection,
        connectionAccountId,
        schedule.scheduleId,
      );
    }
  }
  for (const connectionAccountId of pausedBy) {
    addScheduleIndexEntry(
      index.pausedScheduleIdsByConnection,
      connectionAccountId,
      schedule.scheduleId,
    );
  }
}

function removeConnectionScheduleFromIndex(
  index: ConnectionScheduleIndex,
  schedule: AgentScheduleReference,
): void {
  for (const connectionAccountId of schedule.requiredConnectionAccountIds) {
    index.requiredScheduleIdsByConnection.get(connectionAccountId)?.delete(schedule.scheduleId);
    index.pausableScheduleIdsByConnection.get(connectionAccountId)?.delete(schedule.scheduleId);
  }
  for (const connectionAccountId of schedule.connectionPauseAccountIds ?? []) {
    index.pausedScheduleIdsByConnection.get(connectionAccountId)?.delete(schedule.scheduleId);
  }
}

function addScheduleIndexEntry(
  index: Map<string, Set<string>>,
  connectionAccountId: string,
  scheduleId: string,
): void {
  const scheduleIds = index.get(connectionAccountId) ?? new Set<string>();
  scheduleIds.add(scheduleId);
  index.set(connectionAccountId, scheduleIds);
}

async function pauseDependentSchedules(
  config: ConfigStore,
  connectionAccountId: string,
  scheduleIndex?: ConnectionScheduleIndex,
): Promise<number> {
  const index = scheduleIndex ?? await buildConnectionScheduleIndex(config);
  let changed = 0;
  const scheduleIds = [
    ...(index.pausableScheduleIdsByConnection.get(connectionAccountId) ?? []),
  ];
  for (const scheduleId of scheduleIds) {
    const schedule = index.schedules.get(scheduleId);
    if (!schedule) continue;
    const pausedBy = schedule.connectionPauseAccountIds ?? [];
    if (schedule.state === 'archived') continue;
    if (pausedBy.includes(connectionAccountId)) continue;
    const connectionPausePreservesState = schedule.connectionPausePreservesState === true ||
      (pausedBy.length === 0 && schedule.state !== 'active' &&
        !(schedule.state === 'paused' && index.archivedAgentIds.has(schedule.agentId)));
    const {
      connectionPausePreservesState: _connectionPausePreservesState,
      ...scheduleWithoutPauseState
    } = schedule;
    const updated = await config.putAgentScheduleReference({
      ...scheduleWithoutPauseState,
      connectionPauseAccountIds: [...pausedBy, connectionAccountId],
      ...(connectionPausePreservesState ? { connectionPausePreservesState: true } : {}),
      state: schedule.state === 'paused' ? 'paused' : 'needs_attention',
    }, schedule.revision, 'system');
    indexConnectionSchedule(index, updated, schedule);
    if (schedule.state === 'active') changed += 1;
  }
  return changed;
}

async function resumeDependentSchedules(
  config: ConfigStore,
  connectionAccountId: string,
  scheduleIndex?: ConnectionScheduleIndex,
): Promise<number> {
  const index = scheduleIndex ?? await buildConnectionScheduleIndex(config);
  let changed = 0;
  const scheduleIds = new Set([
    ...(index.pausedScheduleIdsByConnection.get(connectionAccountId) ?? []),
    ...(index.requiredScheduleIdsByConnection.get(connectionAccountId) ?? []),
  ]);
  for (const scheduleId of scheduleIds) {
    const schedule = index.schedules.get(scheduleId);
    if (!schedule) continue;
    const pausedBy = schedule.connectionPauseAccountIds ?? [];
    if (pausedBy.length === 0 || schedule.state === 'archived') continue;
    const available = effectiveConnectionIds(index, schedule);
    const nextPauseIds = schedule.requiredConnectionAccountIds
      .filter((id) => !available.has(id));
    const state = nextPauseIds.length > 0
      ? 'needs_attention' as const
      : index.archivedAgentIds.has(schedule.agentId)
        ? schedule.state
        : schedule.connectionPausePreservesState ? schedule.state : 'active' as const;
    if (state === schedule.state && sameStringSet(nextPauseIds, pausedBy)) continue;
    const {
      connectionPauseAccountIds: _pausedBy,
      connectionPausePreservesState: _connectionPausePreservesState,
      ...scheduleWithoutPauseIds
    } = schedule;
    const updated = await config.putAgentScheduleReference({
      ...scheduleWithoutPauseIds,
      ...(nextPauseIds.length > 0 ? { connectionPauseAccountIds: nextPauseIds } : {}),
      ...(nextPauseIds.length > 0 && schedule.connectionPausePreservesState
        ? { connectionPausePreservesState: true }
        : {}),
      state,
    }, schedule.revision, 'system');
    indexConnectionSchedule(index, updated, schedule);
    if (schedule.state !== 'active' && updated.state === 'active') changed += 1;
  }
  return changed;
}

async function markRevokedConnectionDependencies(
  config: ConfigStore,
  connectionAccountId: string,
  scheduleIndex?: ConnectionScheduleIndex,
): Promise<number> {
  const index = scheduleIndex ?? await buildConnectionScheduleIndex(config);
  const scheduleIds = new Set([
    ...(index.requiredScheduleIdsByConnection.get(connectionAccountId) ?? []),
    ...(index.pausedScheduleIdsByConnection.get(connectionAccountId) ?? []),
  ]);
  let changed = 0;
  for (const scheduleId of scheduleIds) {
    const schedule = index.schedules.get(scheduleId);
    if (!schedule) continue;
    const pausedBy = schedule.connectionPauseAccountIds ?? [];
    // Revocation changes availability, never the saved task's dependency set.
    // Keeping the exact ID prevents a reconnect or metadata edit from silently
    // replacing a personal account (or resuming work with missing inputs).
    const requiredConnectionAccountIds = schedule.requiredConnectionAccountIds;
    const nextPauseIds = [...new Set([...pausedBy, ...requiredConnectionAccountIds
      .filter((id) => id === connectionAccountId)])];
    const state = schedule.state === 'archived' ||
      (schedule.state === 'paused' && index.archivedAgentIds.has(schedule.agentId))
      ? schedule.state : nextPauseIds.length > 0 ? 'needs_attention' : schedule.state;
    if (sameStringSet(requiredConnectionAccountIds, schedule.requiredConnectionAccountIds) &&
        sameStringSet(nextPauseIds, pausedBy) && state === schedule.state) continue;
    const {
      connectionPauseAccountIds: _pausedBy,
      connectionPausePreservesState: _connectionPausePreservesState,
      ...scheduleWithoutPauseIds
    } = schedule;
    const updated = await config.putAgentScheduleReference({
      ...scheduleWithoutPauseIds,
      requiredConnectionAccountIds,
      ...(nextPauseIds.length > 0 ? { connectionPauseAccountIds: nextPauseIds } : {}),
      ...(nextPauseIds.length > 0 && schedule.connectionPausePreservesState
        ? { connectionPausePreservesState: true }
        : {}),
      state,
    }, schedule.revision, 'system');
    indexConnectionSchedule(index, updated, schedule);
    changed += 1;
  }
  return changed;
}

function effectiveConnectionIds(
  index: ConnectionScheduleIndex,
  schedule: AgentScheduleReference,
): Set<string> {
  return new Set(projectEffectiveConnectionAccounts(
    index.accountsByWorkspace.get(schedule.workspaceId) ?? [],
    index.bindingsByAgent.get(schedule.agentId) ?? [],
    schedule.runsAsMembershipId,
  ).map(({ account }) => account.id));
}

function recoverableConnectionIds(
  index: ConnectionScheduleIndex,
  schedule: AgentScheduleReference,
): Set<string> {
  return new Set(projectRecoverableConnectionAccounts(
    index.accountsByWorkspace.get(schedule.workspaceId) ?? [],
    index.bindingsByAgent.get(schedule.agentId) ?? [],
    schedule.runsAsMembershipId,
  ).map(({ account }) => account.id));
}

async function putConnectionAccountIfCurrent(
  config: ConfigStore,
  account: ConnectionAccount,
  expectedRevision: number,
): Promise<boolean> {
  try {
    await config.putConnectionAccount(account, expectedRevision, 'system');
    return true;
  } catch (error) {
    if (error instanceof ConnectionAccountRevisionConflictError) return false;
    throw error;
  }
}

function sameStringSet(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((entry) => right.includes(entry));
}
