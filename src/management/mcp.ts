import { McpServer, createMcpHandler, type Transport } from '@modelcontextprotocol/server';

import { knownMcpCardClient } from '../auth/mcp-client-name.ts';
import type { McpAuthenticatedPrincipal, McpRequestHandler } from '../auth/mcp-oauth-routes.ts';
import {
  type PlatformEnv,
} from '../config/state-backend.ts';
import { DISCOVERY_GUIDE_URI } from './agent-authoring/index.ts';
import { WorkspaceManagementService } from './service.ts';
import { WORKSPACE_MANAGEMENT_INSTRUCTIONS } from './instructions.ts';
import { createLiveWorkspaceManagementService } from './live-service.ts';
import { playbookSection } from './playbook/index.ts';
import { observeMcpRequests } from './mcp-request-telemetry.ts';
import {
  CARD_REFUSAL_TOOL_NAMES,
  registerFiveZeroTools,
  servedInputSchemas,
  servedToolNames,
} from './mcp-v5/tools.ts';
import { declaresCards, withCardSessions } from './mcp-v5/card-host.ts';
import { registerCards } from './mcp-v5/cards.ts';
import { surfacePlaybook } from './mcp-v5/guide.ts';
import {
  clientSurface,
  FROZEN_MCP_SURFACE,
  mcpSurface,
  watchNextOnlyNames,
  type McpSurface,
} from './mcp-v5/surface.ts';
import { shapeFiveZeroResults } from './mcp-v5/transport.ts';
import type { ProductTelemetryCapture } from '../telemetry/client.ts';
import type { ManagementActorContext } from './types.ts';

export const WORKSPACE_MANAGEMENT_SERVER_INFO = {
  name: 'chickpea-workspace',
  version: '5.2.0',
} as const;

/**
 * What the server says of itself on each surface (mcp-v5/surface.ts). The
 * frozen surface names next's values until next changes one: then the
 * frozen entry keeps the value it froze with.
 */
const SURFACE_SERVERS: Readonly<Record<McpSurface, { info: { name: string; version: string }; instructions: string }>> = {
  next: { info: WORKSPACE_MANAGEMENT_SERVER_INFO, instructions: WORKSPACE_MANAGEMENT_INSTRUCTIONS },
  [FROZEN_MCP_SURFACE]: { info: WORKSPACE_MANAGEMENT_SERVER_INFO, instructions: WORKSPACE_MANAGEMENT_INSTRUCTIONS },
};

/** The tools each surface lists, for the transport's shaping, and their input schemas, for request telemetry. */
const SURFACE_TOOLS: Readonly<Record<McpSurface, { names: ReadonlySet<string>; inputs: ReturnType<typeof servedInputSchemas> }>> = {
  next: { names: new Set(servedToolNames('next')), inputs: servedInputSchemas('next') },
  [FROZEN_MCP_SURFACE]: { names: new Set(servedToolNames(FROZEN_MCP_SURFACE)), inputs: servedInputSchemas(FROZEN_MCP_SURFACE) },
};

/**
 * Each transport this server connects reports an `mcp.request` metric per
 * message, and gives 5.0 results the shape the SDK cannot express.
 */
class ObservedMcpServer extends McpServer {
  constructor(
    private readonly clientId: string,
    private readonly cardSession: boolean,
    readonly surface: McpSurface,
  ) {
    super(SURFACE_SERVERS[surface].info, {
      instructions: SURFACE_SERVERS[surface].instructions,
      // 5.0.0 removed the prompts, and the capability stays, empty, as a card host
      // always saw it: `prompts/list` answers an empty list with HTTP 200 on every
      // protocol revision. Without it the SDK answers 2026-07-28 with HTTP 404, which
      // a client can read as a broken connection.
      capabilities: { prompts: {} },
    });
  }

  /** A known OAuth card client stays one even when its session or capabilities are missing. */
  cardHost(): boolean {
    return knownMcpCardClient(this.clientId) || this.cardSession || declaresCards(this.server.getClientCapabilities());
  }

  override connect(transport: Transport): Promise<void> {
    // Each wrapper sees what the next one installed sends: the watcher reads a message
    // as the client gets it, and the request metric reads each result as the tool made
    // it, so a refusal that leaves a card session as a result still counts as a
    // refusal, and a call of a removed tool counts as the SDK answered it.
    if (this.surface !== 'next') watchNextOnlyNames(transport);
    shapeFiveZeroResults(
      transport,
      SURFACE_TOOLS[this.surface].names,
      { session: () => this.cardHost(), tools: CARD_REFUSAL_TOOL_NAMES },
    );
    observeMcpRequests(transport, SURFACE_TOOLS[this.surface].inputs);
    return super.connect(transport);
  }
}

interface WorkspaceManagementMcpServerInput {
  principal: McpAuthenticatedPrincipal;
  service: WorkspaceManagementService;
  /** Public base URL of this deployment, used to make the Admin links in results real. */
  baseUrl?: string;
  /** This deployment's env: results name only the Settings sections its Admin shows. */
  env?: PlatformEnv;
  /** The client declared cards at `initialize` (mcp-v5/card-host.ts). */
  cardSession?: boolean;
  /**
   * The surface this deployment serves (mcp-v5/surface.ts). Absent, `env`'s
   * CHICKPEA_MCP_SURFACE decides. Either way, a client on the next list gets next.
   */
  surface?: McpSurface;
}

export function createWorkspaceManagementMcpHandler(
  principal: McpAuthenticatedPrincipal,
  env?: PlatformEnv,
  setupBaseUrl?: string,
  productTelemetry?: ProductTelemetryCapture,
): McpRequestHandler {
  const service = createLiveWorkspaceManagementService(env, {
    overrides: {
      ...(setupBaseUrl ? { setupBaseUrl } : {}),
      ...(productTelemetry ? { productTelemetry } : {}),
    },
  });
  return workspaceManagementMcpFetch({
    principal,
    service,
    ...(setupBaseUrl ? { baseUrl: setupBaseUrl } : {}),
    ...(env ? { env } : {}),
  });
}

/** One request to the server, which learns from its session whether the client draws cards. */
export function workspaceManagementMcpFetch(
  input: Omit<WorkspaceManagementMcpServerInput, 'cardSession'>,
): McpRequestHandler {
  return (request) => withCardSessions(request, (served, cardSession) => createMcpHandler(
    () => createWorkspaceManagementMcpServer({ ...input, cardSession }),
    { legacy: 'stateless' },
  ).fetch(served));
}

export function createWorkspaceManagementMcpServer(
  input: WorkspaceManagementMcpServerInput,
): McpServer {
  const surface = clientSurface(input.surface ?? mcpSurface(input.env), input.principal.clientId);
  const server = new ObservedMcpServer(input.principal.clientId, input.cardSession === true, surface);
  registerFiveZeroTools(server, {
    service: input.service,
    context: async () => mcpActorContext(input.principal),
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    ...(input.env ? { env: input.env } : {}),
  }, () => server.cardHost(), surface);
  registerCards(server, input.baseUrl, surface);

  // The playbook's research section, under the URI /connect.md and the docs name.
  server.registerResource('discovery-guide', DISCOVERY_GUIDE_URI, {
    title: 'Find the first Chickpea Agent',
    description: 'Read before you propose an Agent whose job the person has not named: how to find one in their own work and propose one specific Agent. The same text as get_guide with topic research.',
    mimeType: 'text/markdown',
  }, async (uri) => ({
    contents: [{
      uri: uri.href,
      mimeType: 'text/markdown',
      text: playbookSection('research', server.cardHost() ? 'chat-app' : 'any', surfacePlaybook(surface)).guide,
    }],
  }));

  return server;
}

function mcpActorContext(principal: McpAuthenticatedPrincipal): ManagementActorContext {
  return {
    userId: principal.userId,
    membershipId: principal.membershipId,
    organizationId: principal.organizationId,
    origin: { kind: 'mcp', clientId: principal.clientId },
  };
}
