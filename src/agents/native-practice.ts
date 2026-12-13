import { mcpClientSdk, type McpClientSdk } from '../config/mcp-sdk.ts';
import { resolveRuntimePlanMcpConnections } from '../config/profile-mcp.ts';
import type { TestRunDispatch, TestRunInstanceSettlement } from '../state/test-run-lifecycle.ts';
import { practiceReply, practiceSteps, type PracticeToolCall } from './practice-steps.ts';
import { deriveRuntimePlanInstanceId, type RuntimePlanV2 } from './runtime-plan.ts';
import { PART_SEPARATOR, slackAgentKind, slackSystemBaseParts } from './shared-prefix-layout.ts';
import { parseTestTurnInitialData, testTurnInstructions, type TestTurnInitialData } from './test-turn.ts';

export interface PracticeRead {
  name: string;
  description: string;
  inputSchema: object;
  call(args: Record<string, unknown>): Promise<string>;
}

/** Only this projection crosses into the harness. The host keeps the plan and the MCP clients. */
export interface PrivateTurn {
  model: string;
  effort: RuntimePlanV2['effort'];
  instructions: string;
  message: string;
  reads: readonly PracticeRead[];
  signal: AbortSignal;
}

export interface PracticeHost {
  /** Check the active run, its owner and the frozen Agent and memory revisions. */
  authorize(data: TestTurnInitialData): Promise<boolean>;
  execute(turn: PrivateTurn): Promise<string>;
  endExecution(): Promise<boolean>;
}

/** Experimental executor for a single admitted, text-only practice question. */
export async function runNativePracticeTurn(
  instanceId: string,
  dispatch: TestRunDispatch,
  host: PracticeHost,
  signal: AbortSignal,
): Promise<TestRunInstanceSettlement> {
  const data = parseTestTurnInitialData(dispatch.initialData);
  const { runtimePlan: plan } = data;
  if (deriveRuntimePlanInstanceId(plan) !== instanceId || !plan.actorMembershipId || !plan.installation ||
      data.slack || data.routine || data.captured || plan.webSearch || plan.skills.length ||
      plan.apiConnections.length || plan.managedConnections?.length || plan.modelCredential ||
      plan.runtimeModelRoute || (plan.runtimeModel && plan.runtimeModel !== plan.model) ||
      plan.mcpConnections.some((connection) => connection.transport !== 'streamable-http' ||
        connection.authMode !== 'none' || connection.headerNames.length || connection.presetId)) {
    throw new Error('Unsupported native practice plan.');
  }

  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  async function requireAuthority() {
    active.throwIfAborted();
    if (!await host.authorize(data)) throw new Error('Practice turn no longer authorized.');
    active.throwIfAborted();
  }

  await requireAuthority();
  const definitions = resolveRuntimePlanMcpConnections(plan.agentId, plan.mcpConnections, undefined, {
    workspaceId: plan.conversation.workspaceId, actorMembershipId: plan.actorMembershipId,
  }, { readsOnly: true });
  const session = new PracticeReads(active, requireAuthority);
  let text: string;
  try {
    const reads = await session.open(plan, definitions);
    await requireAuthority();
    const { memory, framing } = testTurnInstructions(data, 'mcp-only');
    const base = slackSystemBaseParts({
      kind: slackAgentKind(plan.agentId), managementMounted: false, memberToolsMounted: false,
    }).flatMap(([part, text]) => ['interaction', 'honesty', 'selfContained'].includes(part) ? [text] : []);
    const instructions = [...base, plan.instructions, memory, framing].filter(Boolean).join(PART_SEPARATOR);
    try {
      text = await host.execute({
        model: plan.model, effort: plan.effort, instructions, message: dispatch.message, reads, signal: active,
      });
    } finally {
      lifetime.abort();
      if (!await host.endExecution()) throw new Error('Practice host exit unconfirmed.');
    }
  } finally {
    await session.close();
  }
  signal.throwIfAborted();
  if (!text.trim() || !await host.authorize(data)) throw new Error('Practice answer unavailable.');
  signal.throwIfAborted();
  return { kind: 'answered', ...practiceReply(text.trim()), ...practiceSteps(plan, session.calls) };
}

type Client = InstanceType<McpClientSdk['Client']>;

class PracticeReads {
  private readonly clients: Client[] = [];
  readonly calls: PracticeToolCall[] = [];

  constructor(private readonly signal: AbortSignal, private readonly requireAuthority: () => Promise<void>) {}

  async close() {
    await Promise.allSettled(this.clients.map((client) => client.close()));
  }

  async open(plan: RuntimePlanV2, definitions: ReturnType<typeof resolveRuntimePlanMcpConnections>) {
    const { Client, StreamableHTTPClientTransport, CfWorkerJsonSchemaValidator } = await mcpClientSdk.load();
    const validator = new CfWorkerJsonSchemaValidator();
    const { signal, requireAuthority } = this;
    const reads: PracticeRead[] = [];
    for (const definition of definitions) {
      const policyFetch = definition.fetch;
      if (!policyFetch) throw new Error('Missing MCP policy.');
      const client = new Client({ name: 'chickpea', version: '1' }, { jsonSchemaValidator: validator });
      this.clients.push(client);
      const transport = new StreamableHTTPClientTransport(new URL(definition.url), {
        async fetch(input, init) {
          await requireAuthority();
          return policyFetch(input, init);
        },
      });
      await client.connect(transport as Parameters<typeof client.connect>[0], { signal });
      const listing = await client.listTools({}, { signal });
      if (listing.nextCursor) throw new Error('Unsupported paginated practice listing.');
      const grant = plan.mcpConnections.find(({ id }) => id === definition.name);
      for (const tool of listing.tools) {
        const toolName = `mcp__${definition.name}__${tool.name}`;
        if (!grant?.readOnlyTools?.includes(tool.name) || !grant.allowedTools.includes(tool.name) ||
            tool.annotations?.readOnlyHint === false || tool.execution?.taskSupport === 'required' ||
            !/^[a-zA-Z0-9_-]{1,48}$/.test(tool.name)) {
          throw new Error('Unsupported practice tool.');
        }
        const schema = { ...tool.inputSchema, additionalProperties: false };
        const validate = validator.getValidator(schema as Parameters<typeof validator.getValidator>[0]);
        reads.push({
          // Codex reserves mcp__ names. Keep the original identity in the host's read record.
          name: `read_${reads.length + 1}_${tool.name}`,
          description: [grant.displayName, tool.description ?? tool.name].filter(Boolean).join('. '),
          inputSchema: schema,
          call: async (args) => {
            if (!validate(args).valid) throw new Error('Invalid practice tool input.');
            const output = await this.read(client, tool.name, args);
            this.calls.push({ toolName, input: args, output });
            return output;
          },
        });
      }
    }
    return reads;
  }

  private async read(client: Client, name: string, args: Record<string, unknown>) {
    await this.requireAuthority();
    const result = await client.callTool({ name, arguments: args }, undefined, { signal: this.signal });
    await this.requireAuthority();
    if (result.isError || !Array.isArray(result.content) || result.content.some((item) => item.type !== 'text')) {
      throw new Error('Practice read unavailable.');
    }
    const output = result.content.map((item) => item.text).join('\n');
    if (!output || output.length > 32_000) throw new Error('Unsupported practice result.');
    return output;
  }
}
