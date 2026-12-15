import type { z } from 'zod';

import { AuthorizationError } from '../../auth/permissions.ts';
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
import { agentSummary, requireVersion, type ChangeResult } from './changes.ts';
import { fail } from './conventions.ts';
import { agentVersion, connectionRows, forManagedAgent, type FiveZeroDeps } from './reads.ts';
import type * as schemas from './schemas.ts';

/**
 * The tools a service Chickpea signs in to (a managed connector) offers
 * beyond what an Agent's connection of it has, which get_agent lists as
 * `availableTools` and update_connection's addTools adds: the ones Admin's
 * tool editor offers, every catalog tool its sign-in covers (reads, and
 * writes on a sign-in issued for writing). A connection's tools are fixed
 * when it signs in, and a reconnect keeps them, so this is how one gets a
 * tool the catalog added later.
 */

type Row = ReturnType<typeof connectionRows>[number];
type SnapshotAgent = ManagementWorkspaceSnapshot['agents'][number];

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
function addable({ account, binding, connector, covered }: ManagedConnection): ManagedCapabilityHeader[] {
  return connector.capabilities.filter(({ id }) => covered.has(id) &&
    !(account.policy.allowedCapabilities.includes(id) && binding.allowedCapabilities.includes(id)));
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
  const candidate = (row: Row) => row.kind === 'service' && row.status === 'ready' && accounts.has(row.connectionId);
  if (!rows.some(candidate)) return rows;
  const read = await readManaged(deps, context, agent.id).catch((error: unknown) => {
    if (error instanceof ManagementError) return undefined;
    throw error;
  });
  if (!read) return rows;
  return rows.map((row) => {
    const connection = candidate(row) ? read.connections.get(row.connectionId) : undefined;
    const tools = connection ? addable(connection).map(({ toolName }) => ({ name: toolName })) : [];
    return tools.length > 0 ? { ...row, availableTools: tools } : row;
  });
}

/**
 * update_connection's addTools on a connection that is neither an API nor an
 * MCP one (those go through applyChange): the named tools on one of the
 * Agent's managed connections, added to its account and this Agent's binding
 * by ConnectionAccountService.addManagedCapabilities, which checks the
 * authority and readiness and refuses a tool its sign-in doesn't cover. Here
 * addTools goes alone, as no other change applies to a managed connection's
 * tools. A tool it already has changes nothing, so a retry needs no stored
 * result.
 */
export async function addManagedTools(
  deps: FiveZeroDeps,
  context: ManagementActorContext,
  { snapshot, agent }: { snapshot: ManagementWorkspaceSnapshot; agent: SnapshotAgent },
  input: z.output<typeof schemas.updateConnectionInput>,
): Promise<ChangeResult> {
  const { addTools = [], ...others } = input.changes;
  if (Object.keys(others).length > 0 || input.checkPath !== undefined) {
    fail('invalid_input', 'addTools goes alone in changes, without checkPath, so nothing changed.', {
      nextStep: 'Send the other changes in their own update_connection call.',
    });
  }
  requireVersion(agentVersion(snapshot, agent), input.version, agent.name, 'get_agent');
  const row = connectionRows(agent).find(({ connectionId }) => connectionId === input.connectionId);
  if (!row) fail('not_found', `${agent.name} no longer has that connection.`, { nextStep: 'Call get_agent for its connectionIds.' });
  const { actor, stores, connections } = await forManagedAgent(readManaged(deps, context, agent.id));
  const connection = connections.get(row.connectionId);
  if (!connection) fail('invalid_input', `${row.name} has no tools to add, so nothing changed.`, { nextStep: 'Leave out addTools.' });
  if (!stores.connectionAccounts) throw new ManagementError('invalid_request', 'Connection changes are unavailable in this workspace.');
  const { connector } = connection;
  const named = [...new Set(addTools)];
  const byName = new Map(connector.capabilities.map((capability) => [capability.toolName, capability]));
  const unknown = named.filter((name) => !byName.has(name));
  if (unknown.length > 0) {
    const offered = addable(connection).map(({ toolName }) => toolName);
    fail('invalid_input', `${connector.label} has no tool called ${unknown.join(', ')}, so nothing changed.`, {
      nextStep: offered.length > 0
        ? `Add only a tool get_agent lists in this connection's availableTools: ${offered.join(', ')}.`
        : 'It already has every tool Chickpea offers for it.',
    });
  }
  const asked = named.map((name) => byName.get(name)!);
  let added: string[];
  try {
    added = await stores.connectionAccounts.addManagedCapabilities({
      principal: managementActorPrincipal(actor),
      agentId: agent.id,
      connectionAccountId: connection.account.id,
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
      nextStep: `reconnect_service keeps its read-only sign-in, so it can't add ${writes.length === 1 ? 'this tool' : 'these tools'}. ` +
        `A new sign-in that makes changes can: remove_connection removes ${row.name}, then connect_service connects ${connector.label} again. ` +
        'Schedules that use it pause, so ask the person first.',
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
