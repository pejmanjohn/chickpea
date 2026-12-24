import type { z } from 'zod';

import { AuthorizationError, canManageOwnedResource } from '../../auth/permissions.ts';
import {
  ConnectionAccountRevisionConflictError,
  ManagedRemoteAccountAlreadyUsedError,
  ManagedSignInGroupConflictError,
} from '../../config/errors.ts';
import type { AgentConnectionBinding, ConnectionAccount, ConnectionAccountManagedPolicy } from '../../config/types.ts';
import { MANAGED_CONNECTOR_CATALOG } from '../../connections/catalog/index.ts';
import type { ManagedCapabilityHeader, ManagedConnectorHeader } from '../../connections/catalog/types.ts';
import { ManagedCapabilityChoiceError, managedCapabilityChoicesOf } from '../../connections/store.ts';
import { connectionWorkspaceIds, managementActorPrincipal } from '../service.ts';
import { ManagementError, type ManagementActorContext, type ManagementWorkspaceSnapshot } from '../types.ts';
import { agentSummary, callOperationId, priorResult, requireVersion, type ChangeResult } from './changes.ts';
import { fail, versionToken } from './conventions.ts';
import { agentVersion, connectionRows, forManagedAgent, type FiveZeroDeps } from './reads.ts';
import type * as schemas from './schemas.ts';

type Row = ReturnType<typeof connectionRows>[number];
type SnapshotAgent = ManagementWorkspaceSnapshot['agents'][number];

function selectionVersion({ account, binding }: ManagedConnection) {
  return versionToken('managed_tools', account.id, account.revision, JSON.stringify([binding.agentId, binding.allowedCapabilities]));
}

/** One of the Agent's managed accounts, with its binding and the capabilities its sign-in covers. */
interface ManagedConnection {
  account: ConnectionAccount & { policy: ConnectionAccountManagedPolicy };
  binding: AgentConnectionBinding;
  connector: ManagedConnectorHeader;
  covered: ReadonlySet<string>;
}

/** The Agent's managed connections as stored, by account ID, read for this caller. */
async function readManaged(deps: FiveZeroDeps, context: ManagementActorContext, agentId: string) {
  const { actor, stores } = await deps.service.agentReader(context, agentId);
  const workspaceIds = connectionWorkspaceIds(actor, await stores.identity.getOrganization());
  const [workspaces, bindings] = await Promise.all([
    Promise.all(workspaceIds.map((id) => stores.config.listConnectionAccounts(id))),
    stores.config.listAgentConnectionBindings(agentId),
  ]);
  const accounts = workspaces.flat();
  const choices = new Map(workspaces.flatMap((group) => [...managedCapabilityChoicesOf(group, MANAGED_CONNECTOR_CATALOG)]));
  const connections = new Map<string, ManagedConnection>();
  for (const binding of bindings) {
    const account = accounts.find(({ id }) => id === binding.connectionAccountId);
    if (account?.policy.kind !== 'managed' || account.lifecycle === 'revoked') continue;
    const connector = MANAGED_CONNECTOR_CATALOG.connector(account.policy.toolkit);
    if (!connector) continue;
    connections.set(account.id, {
      account: account as ManagedConnection['account'], binding, connector, covered: new Set(choices.get(account.id)),
    });
  }
  return { actor, stores, connections };
}

/** Its catalog tools its sign-in covers that its account or this Agent's binding lacks. */
function addable(connection: ManagedConnection): ManagedCapabilityHeader[] {
  return connection.connector.capabilities.filter(({ id }) => connection.covered.has(id) && !selected(connection, id));
}

function selected({ account, binding }: ManagedConnection, id: string): boolean {
  return account.policy.allowedCapabilities.includes(id) && binding.allowedCapabilities.includes(id);
}

function writeAccessFor({ connector, covered }: ManagedConnection) {
  const writes = connector.capabilities.filter(({ accessLane }) => accessLane === 'write');
  if (!writes.length || !covered.size) return undefined;
  return writes.some(({ id }) => covered.has(id)) ? 'available' as const : 'requires_new_sign_in' as const;
}

/**
 * get_agent's rows, each ready managed one with the tools it could add. The
 * snapshot keeps no toolkit or ceiling, so they are read only when the Agent
 * has such a row, and a read that fails leaves the rows as they are.
 */
export async function withAvailableManagedTools(
  deps: FiveZeroDeps,
  context: ManagementActorContext,
  agent: SnapshotAgent,
  rows: Row[],
): Promise<Row[]> {
  const accounts = new Set((agent.connections ?? []).map(({ id }) => id));
  const candidate = (row: Row) => row.kind === 'service' && accounts.has(row.connectionId);
  if (!rows.some(candidate)) return rows;
  const read = await readManaged(deps, context, agent.id).catch((error: unknown) => {
    if (error instanceof ManagementError) return undefined;
    throw error;
  });
  if (!read) return rows;
  return rows.map((row) => {
    const connection = candidate(row) ? read.connections.get(row.connectionId) : undefined;
    if (!connection) return row;
    const { account, connector } = connection;
    const selectable = canManageOwnedResource(read.actor, account) &&
      (account.ownerKind === 'team' || account.ownerMembershipId === read.actor.membershipId);
    const picker = connector.reach === 'notionPages' ? 'pages' as const : connector.reach === 'googleFiles'
      ? 'files' as const : connector.resources?.length ? 'resources' as const : undefined;
    const listed = selectable && picker ? { ...row, resourcePicker: picker } : row;
    if (row.status !== 'ready') return listed;
    const tools = addable(connection).map(({ toolName }) => ({ name: toolName }));
    const names = connection.connector.capabilities.filter(({ id }) => selected(connection, id)).map(({ toolName }) => toolName);
    const writeAccess = writeAccessFor(connection);
    const managedTools = { version: selectionVersion(connection), names, ...(writeAccess ? { writeAccess } : {}) };
    return { ...listed, managedTools, ...(tools.length ? { availableTools: tools } : {}) };
  });
}

/** Additions are idempotent. Replacing the whole selection also requires the account revision. */
export async function updateManagedTools(
  deps: FiveZeroDeps,
  context: ManagementActorContext,
  { snapshot, agent }: { snapshot: ManagementWorkspaceSnapshot; agent: SnapshotAgent },
  input: z.output<typeof schemas.updateConnectionInput>,
): Promise<ChangeResult> {
  const { addTools, managedTools } = input.changes;
  if (Object.keys(input.changes).length !== 1 || input.checkPath !== undefined) {
    fail('invalid_input', `${managedTools ? 'managedTools' : 'addTools'} goes alone in changes, without checkPath, so nothing changed.`, {
      nextStep: 'Send the other changes in their own update_connection call.',
    });
  }
  const operationId = callOperationId(context, 'update_connection', input);
  const named = [...new Set(managedTools?.names ?? addTools)];
  const saved = (): ChangeResult => ({ status: 'done', summary: `Saved the tool selection for this connection: ${named.join(', ')}.` });
  if (managedTools && (await priorResult(deps, context, operationId))?.status === 'completed') return saved();
  requireVersion(agentVersion(snapshot, agent), input.version, agent.name, 'get_agent');
  const row = connectionRows(agent).find(({ connectionId }) => connectionId === input.connectionId);
  if (!row) fail('not_found', `${agent.name} no longer has that connection.`, { nextStep: 'Call get_agent for its connectionIds.' });
  const { actor, stores, connections } = await forManagedAgent(readManaged(deps, context, agent.id));
  const connection = connections.get(row.connectionId);
  if (!connection) fail('invalid_input', `${row.name} has no managed tools to change.`, { nextStep: 'Read get_agent for its available changes.' });
  if (!stores.connectionAccounts) throw new ManagementError('invalid_request', 'Connection changes are unavailable in this workspace.');
  const { connector } = connection;
  if (managedTools) requireVersion(selectionVersion(connection), managedTools.version, row.name, 'get_agent');
  const byName = new Map(connector.capabilities.map((capability) => [capability.toolName, capability]));
  const unknown = named.filter((name) => !byName.has(name));
  if (unknown.length > 0) {
    const offered = addable(connection).map(({ toolName }) => toolName);
    fail('invalid_input', `${connector.label} has no tool called ${unknown.join(', ')}, so nothing changed.`, {
      nextStep: managedTools ? 'Choose names from managedTools and availableTools in get_agent.' : offered.length > 0
        ? `Add only a tool get_agent lists in this connection's availableTools: ${offered.join(', ')}.`
        : 'It already has every tool Chickpea offers for it.',
    });
  }
  const asked = named.map((name) => byName.get(name)!);
  const target = {
    principal: managementActorPrincipal(actor),
    agentId: agent.id,
    connectionAccountId: connection.account.id,
  };
  let added: string[];
  try {
    if (managedTools) {
      await deps.service.replaceManagedTools(context, {
        agentId: agent.id, connectionAccountId: connection.account.id,
        operationId, idempotencyKey: input.idempotencyKey,
        expectedRevision: connection.account.revision,
        expectedCapabilities: connection.binding.allowedCapabilities,
        allowedCapabilities: asked.map(({ id }) => id),
      });
      return saved();
    }
    added = await stores.connectionAccounts.addManagedCapabilities({
      ...target,
      capabilities: asked.map(({ id }) => id),
    });
  } catch (error) {
    refused(error, agent.name, row, connector, asked);
  }
  const { agent: summary } = await agentSummary(deps, context, agent.id);
  const newTools = asked.filter(({ id }) => added.includes(id)).map(({ toolName }) => toolName);
  return {
    ...newTools.length > 0
      ? { status: 'done' as const, summary: `${agent.name} can now use ${newTools.join(', ')} on ${row.name}.` }
      : { status: 'unchanged' as const, summary: `${agent.name} already has ${named.join(', ')} on ${row.name}, so nothing changed.` },
    ...(summary ? { agent: summary } : {}),
  };
}

/** The refusal for a store error, in the words a person reads; any other error goes on as it is. */
function refused(
  error: unknown,
  agentName: string,
  row: Row,
  connector: ManagedConnectorHeader,
  asked: readonly ManagedCapabilityHeader[],
): never {
  if (error instanceof AuthorizationError) {
    fail('not_allowed', row.owner === 'team'
      ? `Only an Owner or Admin can add tools to ${row.name}, a team connection.`
      : `Only the person who connected ${row.name} can add tools to it.`, {
      nextStep: row.owner === 'team' ? 'Tell the person an Owner or Admin can add it.' : 'Tell the person only its owner can add it.',
    });
  }
  if (error instanceof ManagedCapabilityChoiceError && error.code === 'unavailable') {
    fail('invalid_input', `${row.name} isn't ready, so no tool was added.`, {
      nextStep: row.status === 'needs_attention'
        ? 'Call reconnect_service with its connectionId, then add the tool again.'
        : 'get_agent shows its status; add the tool once it reads ready.',
    });
  }
  if (error instanceof ManagedCapabilityChoiceError && error.code === 'read_sign_in') {
    const writes = asked.filter(({ accessLane }) => accessLane === 'write').map(({ toolName }) => toolName);
    fail('invalid_input', `${writes.join(', ')} ${writes.length === 1 ? 'changes' : 'change'} things in ${connector.label}, and ${row.name} was signed in to read only, so nothing changed.`, {
      nextStep: 'Ask before calling reconnect_service. If Allow write access is missing, ask an Owner or Admin to check write authorization. ' +
        'Otherwise select it and sign in again. Then read get_agent and use update_connection with addTools for only the agreed tools.',
    });
  }
  if (error instanceof ManagedCapabilityChoiceError) {
    fail('invalid_input', 'Choose at least one tool covered by this sign-in. Nothing changed.', {
      nextStep: 'Read get_agent again. Choose only managedTools names and availableTools. For a write, ask before upgrading a read-only sign-in.',
    });
  }
  if (error instanceof ConnectionAccountRevisionConflictError || error instanceof ManagedSignInGroupConflictError ||
      error instanceof ManagedRemoteAccountAlreadyUsedError) {
    fail('changed_since_read', `${row.name} changed while its tools were being added, so ${agentName} didn't get them.`, {
      nextStep: 'Call get_agent again, then update_connection with its version and a new idempotencyKey.',
    });
  }
  throw error;
}
