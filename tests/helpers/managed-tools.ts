import type { ToolDefinition } from '@flue/runtime';

import {
  MANAGED_CONNECTOR_CATALOG,
  loadConnectorDetails,
  managedCapabilityDefinition,
  type ManagedCapabilityDefinition,
} from '../../src/connections/catalog/index.ts';
import { createManagedConnectionTools } from '../../src/connections/managed-tools.ts';
import type { ManagedInvocationMode } from '../../src/connections/managed.ts';

/** The connections' tools once their connector details loaded, as turn staging loads them before a render; a Slack turn's unless `mode` says. */
export async function createLoadedManagedConnectionTools(
  input: Omit<Parameters<typeof createManagedConnectionTools>[0], 'details' | 'mode'> & { mode?: ManagedInvocationMode },
): Promise<ToolDefinition[]> {
  return createManagedConnectionTools({
    ...input,
    mode: input.mode ?? 'apply',
    details: await loadConnectorDetails(input.connections.map(({ toolkit }) => toolkit)),
  });
}

/** A shipped capability's whole definition, description and input schema included. */
export async function loadManagedCapability(capabilityId: string): Promise<ManagedCapabilityDefinition | undefined> {
  const header = MANAGED_CONNECTOR_CATALOG.capability(capabilityId);
  const detail = header ? await MANAGED_CONNECTOR_CATALOG.detail(header.connectorToolkit)?.load() : undefined;
  return detail ? managedCapabilityDefinition(detail, header!.id) : undefined;
}
