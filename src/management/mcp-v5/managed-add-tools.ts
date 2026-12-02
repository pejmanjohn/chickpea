import type { z } from 'zod';

import { AuthorizationError } from '../../auth/permissions.ts';
import {
  ConnectionAccountRevisionConflictError,
  ManagedRemoteAccountAlreadyUsedError,
  ManagedSignInGroupConflictError,
} from '../../config/errors.ts';
import { signInGroupKey } from '../../config/sign-in-group.ts';
import type { AgentConnectionBinding, ConnectionAccount, ConnectionAccountManagedPolicy } from '../../config/types.ts';
import { MANAGED_CONNECTOR_CATALOG } from '../../connections/catalog/index.ts';
import type { ManagedCapabilityHeader, ManagedConnectorHeader } from '../../connections/catalog/types.ts';
import { issuedAccessLane, ManagedCapabilityChoiceError } from '../../connections/store.ts';
import { connectionWorkspaceIds, managementActorPrincipal } from '../service.ts';
import { ManagementError, type ManagementActorContext, type ManagementWorkspaceSnapshot } from '../types.ts';
import { agentSummary, requireVersion, type ChangeResult } from './changes.ts';
import { fail } from './conventions.ts';
import { agentVersion, connectionRows, forManagedAgent, requireAgent, type FiveZeroDeps } from './reads.ts';
import type * as schemas from './schemas.ts';

/**
 * Next only: the tools a service Chickpea signs in to (a managed connector)
 * offers beyond what an Agent's connection of it has, opt-in ones included,
 * which get_agent lists as `availableTools` and update_connection's addTools
 * adds. A connection's tools are fixed when it signs in, and a reconnect keeps
 * them, so this is how one gets a tool the catalog added later.
 */

type Row = ReturnType<typeof connectionRows>[number];
type AvailableTool = NonNullable<Row['availableTools']>[number];
type SnapshotAgent = ManagementWorkspaceSnapshot['agents'][number];

/** One of the Agent's managed accounts, with its binding and the accounts on its sign-in. */
interface ManagedConnection {
  account: ConnectionAccount & { policy: ConnectionAccountManagedPolicy };
  binding: AgentConnectionBinding;
  connector: ManagedConnectorHeader;
  group: ConnectionAccount[];
}

/** The Agent's managed connections as stored, by account ID, read for this caller. */
async function readManaged(deps: FiveZeroDeps, context: ManagementActorContext, agentId: string) {
  const { actor, stores } = await deps.service.agentReader(context, agentId);
  const workspaceIds = connectionWorkspaceIds(actor, await stores.identity.getOrganization());
  const [accounts, bindings] = await Promise.all([
    Promise.all(workspaceIds.map((id) => stores.config.listConnectionAccounts(id))).then((groups) => groups.flat()),
    stores.config.listAgentConnectionBindings(agentId),
  ]);
  const connections = new Map<string, ManagedConnection>();
  for (const binding of bindings) {
    const account = accounts.find(({ id }) => id === binding.connectionAccountId);
    if (account?.policy.kind !== 'managed' || account.lifecycle === 'revoked') continue;
    const connector = MANAGED_CONNECTOR_CATALOG.connector(account.policy.toolkit);
    if (!connector) continue;
    const key = signInGroupKey(account);
    connections.set(account.id, {
      account: account as ManagedConnection['account'],
      binding,
      connector,
      group: accounts.filter((other) => signInGroupKey(other) === key),
    });
  }
  return { actor, stores, connections };
}

/** Its catalog tools that its account or this Agent's binding lacks, within the lane its sign-in was issued on. */
function addable({ account, binding, connector, group }: ManagedConnection): ManagedCapabilityHeader[] {
  const lane = issuedAccessLane(connector, account, group);
  return connector.capabilities.filter(({ id, accessLane }) => (lane === 'write' || accessLane === 'read') &&
    !(account.policy.allowedCapabilities.includes(id) && binding.allowedCapabilities.includes(id)));
}

function availableTool({ toolName, accessLane, sideEffectLabel }: ManagedCapabilityHeader): AvailableTool {
  return accessLane === 'read'
    ? { name: toolName, does: 'read' }
    : { name: toolName, does: 'write', ...(sideEffectLabel ? { changes: sideEffectLabel } : {}) };
}

/**
 * get_agent's rows, each ready managed one with the tools it could add. The
 * snapshot keeps neither a sign-in's lane nor its toolkit, so they are read
 * only when the Agent has such a row.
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
  const { connections } = await readManaged(deps, context, agent.id);
  return rows.map((row) => {
    const connection = candidate(row) ? connections.get(row.connectionId) : undefined;
    const tools = connection ? addable(connection).map(availableTool) : [];
    return tools.length > 0 ? { ...row, availableTools: tools } : row;
  });
}

/**
 * update_connection's addTools: the named tools on one of the Agent's managed
 * connections, added to its account and this Agent's binding by
 * ConnectionAccountService.addManagedCapabilities, which checks the authority,
 * readiness and sign-in lane. A tool it already has changes nothing, so a
 * retry needs no stored result.
 */
export async function addManagedTools(
  deps: FiveZeroDeps,
  input: z.output<typeof schemas.updateConnectionInput>,
): Promise<ChangeResult> {
  const { addTools = [], ...others } = input.changes;
  if (Object.keys(others).length > 0 || input.checkPath !== undefined) {
    fail('invalid_input', 'addTools goes alone in changes, without checkPath, so nothing changed.', {
      nextStep: 'Send the other changes in their own update_connection call.',
    });
  }
  const context = await deps.context();
  const snapshot = await deps.service.inspectWorkspace(context);
  const agent = requireAgent(snapshot, input.agentId);
  requireVersion(agentVersion(snapshot, agent), input.version, agent.name, 'get_agent');
  const row = connectionRows(agent).find(({ connectionId }) => connectionId === input.connectionId);
  if (!row) fail('not_found', `${agent.name} no longer has that connection.`, { nextStep: 'Call get_agent for its connectionIds.' });
  const { actor, stores, connections } = await forManagedAgent(readManaged(deps, context, agent.id));
  const connection = row.kind === 'service' ? connections.get(row.connectionId) : undefined;
  if (!connection) {
    fail('invalid_input', `addTools adds a tool Chickpea offers for a service it signs in to, which ${row.name} is not, so nothing changed.`, {
      nextStep: row.kind === 'custom_mcp'
        ? 'To use more of a custom MCP server\'s tools, send its whole allowedTools: get_agent lists the ones it offers under availableTools.'
        : 'Leave out addTools.',
    });
  }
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
        : 'It already has every tool its sign-in allows.',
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
  if (error instanceof ManagedCapabilityChoiceError && error.code === 'needs_write') {
    const writes = asked.filter(({ accessLane }) => accessLane === 'write').map(({ toolName }) => toolName);
    fail('invalid_input', `${writes.join(', ')} ${writes.length === 1 ? 'changes' : 'change'} things in ${connector.label}, and ${row.name} is signed in to read only, so nothing changed.`, {
      nextStep: 'Tell the person. reconnect_service keeps a sign-in\'s access, so write tools need a new connection: remove_connection, then connect_service, which signs in for writing where Chickpea offers it. Ask before removing it: schedules that use it pause, and the new connection starts over, with the service\'s default tools and any accounts or pages chosen again.',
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
