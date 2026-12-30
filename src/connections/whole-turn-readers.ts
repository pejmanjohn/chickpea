import { isDeepStrictEqual } from 'node:util';
import { toJsonSchema } from '@valibot/to-json-schema';
import * as v from 'valibot';
import { screenedReads, type ReadCall, type ScreenPolicy } from '../sandbox/antigravity/screened-reads.ts';
import { isRecord } from '../security/content-validation.ts';
import {
  MANAGED_CONNECTOR_CATALOG, loadConnectorDetails, semanticDescriptorForManagedCapability,
} from './catalog/index.ts';
import { invokeManagedConnectionCapability } from './managed.ts';
import { managedToolBindings, type ManagedToolUsageCorrelation } from './managed-tools.ts';
import {
  isActiveConnectionActor, projectEffectiveManagedConnections, resolveEffectiveConnectionAccounts,
  resolveManagedConnectionForInvocation,
  selectConnectionsForRequest,
} from './runtime.ts';
import type { ConnectionAccountSelection, EffectiveConnectionAccount } from './types.ts';

type Invocation = Parameters<typeof invokeManagedConnectionCapability>[0];
type Operation = {
  /** Host-only correlation, never a tool argument or guest declaration. */
  connectionAccountId: string;
  capability: string;
  descriptor: NonNullable<ReturnType<typeof semanticDescriptorForManagedCapability>>;
};

export interface ManagedReadPolicy extends ScreenPolicy<ReadCall & Operation> {
  input: Pick<Invocation, 'workspaceId' | 'agentId' | 'actorMembershipId' | 'providers'> & {
    stores: Required<Pick<Invocation, 'config' | 'identity' | 'usage'>>;
    usageCorrelation: Required<ManagedToolUsageCorrelation>;
    requestText: string;
    /** Only the same actor's choices from this Agent and conversation. */
    previousSelections?: readonly ConnectionAccountSelection[];
    reservedToolNames?: readonly string[];
  };
}

function unavailable(): never {
  throw new Error('Managed read unavailable.');
}

function freeze(value: unknown): void {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
}

/** Select accounts on the host, before limiting the offer to reads. Only
 * catalog.tools and screened projections belong on the runner connection.
 * The host retains the original choices and checks its grant through delivery. */
export async function wholeTurnManagedReaders({ input, authorized, execute, screen }: ManagedReadPolicy) {
  const { workspaceId, agentId, actorMembershipId, providers, requestText } = input;
  const { config, identity, usage } = input.stores;
  const subject = { workspaceId, agentId, actorMembershipId, config, identity };
  const correlation = structuredClone(input.usageCorrelation);
  const reservedToolNames = [...(input.reservedToolNames ?? [])];
  const previousSelections = structuredClone(input.previousSelections ?? []);
  if (!providers || !usage || !correlation?.operationId || !correlation.runId || !correlation.runExecutionId ||
      !await isActiveConnectionActor(subject)) return unavailable();

  const { selected, selections, ambiguous } = selectConnectionsForRequest({
    connections: await resolveEffectiveConnectionAccounts(subject), requestText, previousSelections,
  });
  const originals = structuredClone(selected.filter(item => item.policy.kind === 'managed'));
  const connections = projectEffectiveManagedConnections(originals);
  const details = await loadConnectorDetails(connections.map(c => c.toolkit));
  const bindings = managedToolBindings({ connections, details, reservedToolNames, mode: 'apply' });
  const readers = bindings.flatMap(({ definition, capability, connection }) => {
    const { toolName: name, description } = definition;
    const header = MANAGED_CONNECTOR_CATALOG.capabilityForToolName(name);
    const descriptor = semanticDescriptorForManagedCapability(capability);
    if (!header || header.id !== capability || header.connectorToolkit !== connection.toolkit ||
        header.effect !== 'read' || header.accessLane !== 'read' || header.artifact ||
        definition.effect !== 'read' || definition.accessLane !== 'read' || definition.artifact ||
        !descriptor || descriptor.effect !== 'read' || description.length > 1024) return [];
    const { $schema: _, ...inputSchema } = toJsonSchema(definition.input, { errorMode: 'ignore' });
    if (inputSchema.type !== 'object' || inputSchema.additionalProperties !== false ||
        Object.hasOwn(inputSchema.properties ?? {}, 'toolSummary')) return [];

    // Only local handles are advertised. Never derive the choice from a
    // provider ID or a display label supplied to or by the runner.
    const resources = details.get(connection.toolkit)?.connector.resources ?? [];
    const handles = new Map<string, readonly string[]>();
    for (const { key, localArgument } of resources) {
      const choices = connection.resourceConstraints?.[key];
      const property = inputSchema.properties?.[localArgument];
      if (!choices?.length || !isRecord(property)) return [];
      handles.set(localArgument, choices);
      property.enum = [...choices];
    }
    return [{ name, definition, capability, descriptor, handles, id: connection.id, tool: { name, description, inputSchema } }];
  });

  // Do not repeat account choice during a turn. A replacement with the
  // same name, tools and local handles is still a different selection.
  // An ordinary successful invocation can stamp a legacy account with
  // the registry's generation and lineage. Accept exactly that one write
  // after success. Pin it for later calls and keep comparing every field.
  async function confirmAdoption(original: EffectiveConnectionAccount) {
    const { account, policy } = original;
    if (policy.kind !== 'managed' || account.policy.kind !== 'managed' ||
        policy.providerGeneration !== undefined || policy.providerLineage !== undefined) return;
    const configuration = providers.configuration(policy.adapterId);
    if (!configuration) return;
    const live = await resolveManagedConnectionForInvocation({ ...subject, connectionAccountId: account.id });
    if (isDeepStrictEqual(original, live)) return; // Stamping is best effort.
    const stamp = { providerGeneration: configuration.generation, providerLineage: configuration.lineage };
    const adopted = {
      ...original, policy: { ...policy, ...stamp },
      account: { ...account, policy: { ...account.policy, ...stamp },
        revision: account.revision + 1, updatedAt: live.account.updatedAt },
    };
    if (!isDeepStrictEqual(live, adopted)) return unavailable();
    Object.assign(original, adopted);
  }

  const byName = new Map(readers.map(reader => [reader.name, reader]));
  const used = new Set<string>();
  async function accountsCurrent(signal: AbortSignal, page?: ReadonlySet<string>) {
    if (signal.aborted) return false;
    if (!used.size && !page) return true;
    if (!await isActiveConnectionActor(subject) || signal.aborted) return false;
    if (!used.size && !page?.size) return true;
    const live = await resolveEffectiveConnectionAccounts(subject);
    return !signal.aborted && originals.every(original => {
      const { id } = original.account;
      if (!used.has(id) && !page?.has(id)) return true;
      return isDeepStrictEqual(original, live.find(item => item.account.id === id));
    });
  }

  async function current(signal: AbortSignal) {
    return !signal.aborted && await authorized(signal) === true && accountsCurrent(signal);
  }

  // A page exposes local handles. Check every listed account alongside prior
  // reads without making a declaration a dependency of the eventual answer.
  async function declarationsCurrent(names: readonly string[], signal: AbortSignal) {
    const page = new Set<string>();
    for (const name of names) {
      const reader = byName.get(name);
      if (!reader) return false;
      page.add(reader.id);
    }
    return !signal.aborted && await authorized(signal) === true && accountsCurrent(signal, page);
  }

  const tools = readers.map(reader => reader.tool);
  const policy: ScreenPolicy<ReadCall & Operation> = {
    authorized: current, screen,
    async execute(call) {
      // Include this account before admitting a task. Merely preparing a
      // call must never add a dependency to an earlier answer.
      used.add(call.connectionAccountId);
      if (!await accountsCurrent(call.signal)) return unavailable();
      return execute(call);
    },
  };
  const catalog = screenedReads<Operation>(policy, unavailable, tools, (name, args) => {
    const reader = byName.get(name);
    if (!reader) return;
    const { definition, capability, descriptor, handles, id } = reader;
    const parsed = v.safeParse(definition.input, args);
    if (!parsed.success || !isRecord(parsed.output)) return;
    const data = structuredClone(parsed.output);
    for (const [key, choices] of handles) {
      const handle = data[key];
      if (typeof handle !== 'string' || !choices.includes(handle)) return;
    }
    freeze(data);
    return {
      args: data, extra: { capability, descriptor, connectionAccountId: id },
      async run({ signal }) {
        const original = originals.find(item => item.account.id === id);
        if (!original) return unavailable();
        const result = await invokeManagedConnectionCapability({
          ...subject, usage, providers, correlation, signal, mode: 'apply',
          connectionAccountId: id, capability, arguments: data,
          async confirmSelection(live) {
            return isDeepStrictEqual(original, live) && await current(signal) && !signal.aborted;
          },
        });
        signal.throwIfAborted();
        await confirmAdoption(original);
        return result.serializedData;
      },
    };
  });
  const toolkits = [...new Set(readers.map(reader => reader.definition.connectorToolkit))].sort();
  const toolkitFor = (name: string) => byName.get(name)?.definition.connectorToolkit;
  return { catalog, ambiguous, selections, current, discovery: { catalog, toolkits, toolkitFor, declarationsCurrent } };
}
