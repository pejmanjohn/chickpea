import { canManageOwnedResource, requirePermission } from '../auth/permissions.ts';
import { ConnectionAccountRevisionConflictError } from '../config/errors.ts';
import { ConnectionScheduleConflictError, ManagedConnectionProviderUnavailableError, ManagedConnectionRemoteRevokeError } from '../connections/store.ts';
import { versionToken } from './mcp-v5/conventions.ts';
import { managementActorPrincipal, type WorkspaceManagementServiceInput } from './service.ts';
import {
  ManagementError, type LiveManagementActor, type ManagementChangeStatement, type ManagementObjectRef, type ManagementOperation,
} from './types.ts';

export function adminVersion(actor: LiveManagementActor, key: string, revision: number): string {
  return versionToken('admin', key, revision, JSON.stringify([actor.organizationId, actor.membershipId, actor.origin]));
}

export type Prepared = {
  statement: Extract<ManagementChangeStatement, { kind: 'admin_change' }>;
  apply(): Promise<{ changed: ManagementObjectRef[]; summary: string }>;
};

export async function prepareAdministration(
  stores: WorkspaceManagementServiceInput, actor: LiveManagementActor,
  { change, version }: Extract<ManagementOperation, { kind: 'admin_change' }>,
): Promise<Prepared> {
  if (change.kind === 'sandbox' || change.kind === 'sandbox_limits' || change.kind === 'slack_mode') {
    return (await import('./installation.ts')).prepareInstallation(stores, actor, change, version);
  }
  if (change.kind === 'agent_setup' || change.kind === 'onboarding') {
    return (await import('./setup-checklist.ts')).prepareSetup(stores, actor, change, version);
  }
  const service = stores.connectionAccounts;
  const team = (await stores.identity.getOrganization())?.slackTeamId;
  const principal = managementActorPrincipal(actor);
  const account = team && (await stores.config.listConnectionAccounts(team)).find(row => row.id === change.connectionId);
  if (!service || !account || account.lifecycle === 'revoked' ||
      (account.ownerKind === 'member' && account.ownerMembershipId !== actor.membershipId) ||
      !canManageOwnedResource(principal, account) ||
      version !== adminVersion(actor, 'unused:' + account.id, account.revision) ||
      await stores.config.getAgentConnectionBindingForAccount(account.id)) {
    throw new ManagementError('revision_conflict', 'Choose an unused account again with list_workspace_connections.');
  }
  requirePermission(principal, account.ownerKind === 'team' ? 'connection.create_team' : 'connection.create_personal');
  return {
    statement: {
      kind: 'admin_change', question: `Disconnect the unused ${account.ownerKind === 'team' ? 'team' : 'personal'} account ${account.label}?`,
      consequence: 'Chickpea retires its credentials and pauses dependent schedules. Other accounts keep their shared sign-in.',
      confirm: 'Disconnect',
    },
    async apply() {
      try {
        const revoked = await service.revoke({
          principal, connectionAccountId: account.id, unusedRevision: account.revision, onFailure: 'restore',
        });
        return { changed: [{ kind: 'connection', id: account.id, revision: revoked.revision }], summary: 'Disconnected the unused account. Check list_workspace_connections.' };
      } catch (error) {
        if (error instanceof ConnectionAccountRevisionConflictError || error instanceof ConnectionScheduleConflictError) {
          throw new ManagementError('revision_conflict', 'Check this account again before removing it.');
        }
        if (error instanceof ManagedConnectionProviderUnavailableError) {
          throw new ManagementError('invalid_request', 'Restore the provider credentials before disconnecting this account.');
        }
        if (error instanceof ManagedConnectionRemoteRevokeError) {
          throw new ManagementError('removal_incomplete', 'The provider could not confirm removal. Check the account before trying again.');
        }
        throw error;
      }
    },
  };
}
