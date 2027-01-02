import { McpConnectionChangedError } from '../config/mcp-errors.ts';
import { mcpClientSdk, type McpClientSdk } from '../config/mcp-sdk.ts';
import { resolveRuntimePlanMcpConnections } from '../config/profile-mcp.ts';
import { credentialScreen, type CredentialScreen, type SentCredential } from '../connections/reflected-credential.ts';
import { sha256HexNode } from '../security/digest.ts';
import type { TestRunDispatch, TestRunInstanceSettlement } from '../state/test-run-lifecycle.ts';
import { practiceReply, practiceSteps, type PracticeToolCall } from './practice-steps.ts';
import { deriveRuntimePlanInstanceId, type RuntimePlanV2 } from './runtime-plan.ts';
import { PART_SEPARATOR, slackAgentKind, slackSystemBaseParts } from './shared-prefix-layout.ts';
import { parseTestTurnInitialData, testTurnInstructions, type TestTurnInitialData } from './test-turn.ts';

export interface PracticeRead {
  name: string;
  description: string;
  inputSchema: object;
  call(args: Record<string, unknown>, callId?: string): Promise<string>;
  callWithImages?(args: Record<string, unknown>, callId?: string): Promise<import('../sandbox/native/practice-worker.ts').EngineReadResult>;
}

/** Only this projection crosses into the harness. The host keeps the plan and the MCP clients. */
export interface PrivateTurn {
  model: string;
  effort: RuntimePlanV2['effort'];
  maxThinkingTokens?: number;
  clientWindow?: number;
  instructions: string;
  message: string;
  exactReadHistory?: true;
  history?: import('../sandbox/native/thread-history.ts').ThreadHistory;
  onAnswerDelta?(text: string): void;
  /** A null name requests Claude's blank-reply continuation. */
  rejectedTool?(callId: string, name: string | number | null): Promise<void>;
  reads: readonly PracticeRead[];
  signal: AbortSignal;
}

export interface PracticeHost {
  /** Check the active run, its owner and the frozen Agent and memory revisions. */
  authorize(data: TestTurnInitialData): Promise<boolean>;
  execute(turn: PrivateTurn): Promise<string>;
  endExecution(): Promise<boolean>;
}

function requireTextOnly(data: TestTurnInitialData) {
  if (data.slack || data.routine || data.captured) throw new Error('Unsupported native practice plan.');
}

export function checkNativePracticeTurn(initialData: unknown): undefined {
  const data = parseTestTurnInitialData(initialData);
  requireTextOnly(data);
  checkNativePlan(data.runtimePlan);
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
  if (deriveRuntimePlanInstanceId(plan) !== instanceId) throw new Error('Unsupported native practice plan.');
  requireTextOnly(data);

  return practiceSession(plan, signal, () => host.authorize(data), async (access) => {
    const { memory, framing } = testTurnInstructions(data, 'mcp-only');
    const base = slackSystemBaseParts({
      kind: slackAgentKind(plan.agentId), managementMounted: false, memberToolsMounted: false,
    }).flatMap(([part, text]) => ['interaction', 'honesty', 'selfContained'].includes(part) ? [text] : []);
    const instructions = [...base, plan.instructions, memory, framing].filter(Boolean).join(PART_SEPARATOR);
    const text = await host.execute({
      model: plan.model, effort: plan.effort, instructions, message: dispatch.message, ...access,
    });
    return { text, earlier: [] };
  }, host.endExecution.bind(host));
}

export type PracticeAccess = Pick<PrivateTurn, 'reads' | 'signal'>;

function checkNativePlan(plan: RuntimePlanV2) {
  const authenticated = plan.mcpConnections.some((connection) => connection.authMode === 'bearer');
  if (!plan.actorMembershipId || !plan.installation || plan.conversation.surface !== 'test' ||
      plan.webSearch || plan.skills.length || plan.apiConnections.length || plan.managedConnections?.length ||
      plan.modelCredential || plan.runtimeModelRoute || (plan.runtimeModel && plan.runtimeModel !== plan.model) ||
      (authenticated && plan.mcpConnections.length !== 1) ||
      plan.mcpConnections.some((connection) => connection.transport !== 'streamable-http' ||
        connection.authMode === 'oauth' || connection.headerNames.length || connection.presetId || connection.credentialRef ||
        connection.writeTools?.length || connection.allowedTools.some((tool) => !connection.readOnlyTools?.includes(tool)))) {
    throw new Error('Unsupported native practice plan.');
  }
  return { authenticated, actorMembershipId: plan.actorMembershipId };
}

export async function practiceSession(
  plan: RuntimePlanV2,
  signal: AbortSignal,
  authorize: () => Promise<boolean>,
  execute: (access: PracticeAccess) => Promise<{ text: string; earlier: string[] }>,
  endExecution: () => Promise<boolean>,
): Promise<TestRunInstanceSettlement> {
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  async function requireAuthority() {
    active.throwIfAborted();
    if (!await authorize()) throw new Error('Practice turn no longer authorized.');
    active.throwIfAborted();
  }

  const { authenticated, actorMembershipId } = checkNativePlan(plan);
  await requireAuthority();
  const session = new PracticeReads(active, requireAuthority, (error) =>
    lifetime.abort(error instanceof McpConnectionChangedError ? error : undefined));
  const definitions = resolveRuntimePlanMcpConnections(plan.agentId, plan.mcpConnections, undefined, {
    workspaceId: plan.conversation.workspaceId, actorMembershipId,
  }, { readsOnly: true, privateRead: { context: 'flue', authorize: requireAuthority, screen: (sent) => session.screen(sent) } });
  if (authenticated && definitions.length !== 1) throw new Error('Missing practice connection.');
  let text: string;
  try {
    const reads = await session.open(plan, definitions).catch((error) => {
      if (authenticated) throw new Error('Practice tools unavailable.');
      throw error;
    });
    await requireAuthority();
    try {
      const result = await execute({ reads, signal: active });
      active.throwIfAborted();
      text = result.text;
      if (session.reflected(text)) throw new Error('Practice answer unavailable.');
      session.calls.unshift(...result.earlier.map((name) => {
        const toolName = session.names.get(name);
        if (!toolName) throw new Error('Unknown prior practice read.');
        return { toolName, input: undefined };
      }));
    } finally {
      lifetime.abort();
      if (!await endExecution()) throw new Error('Practice host exit unconfirmed.');
    }
  } finally {
    lifetime.abort();
    await session.close();
  }
  signal.throwIfAborted();
  if (!text.trim() || !await authorize()) throw new Error('Practice answer unavailable.');
  signal.throwIfAborted();
  return { kind: 'answered', ...practiceReply(text.trim()), ...practiceSteps(plan, session.calls) };
}

type Client = InstanceType<McpClientSdk['Client']>;

class PracticeReads {
  private readonly clients: Client[] = [];
  private readonly screens = new Map<string, CredentialScreen>();
  readonly calls: PracticeToolCall[] = [];
  readonly names = new Map<string, string>();

  constructor(
    private readonly signal: AbortSignal,
    private readonly requireAuthority: () => Promise<void>,
    private readonly abort: (error: Error) => void,
  ) {}

  async screen(sent: SentCredential) {
    const id = sha256HexNode(JSON.stringify(sent.headers));
    if (this.screens.has(id)) return;
    const screen = await credentialScreen(sent);
    if (!screen) throw new Error('Missing practice credential.');
    this.signal.throwIfAborted();
    this.screens.set(id, screen);
  }

  reflected(value: unknown, schema?: object) {
    for (const screen of this.screens.values()) {
      if (screen.holds(value) || (schema && screen.schemaHolds(schema))) return true;
    }
    return false;
  }

  async close() {
    this.screens.clear();
    await Promise.allSettled(this.clients.map((client) => client.close()));
  }

  async open(plan: RuntimePlanV2, definitions: ReturnType<typeof resolveRuntimePlanMcpConnections>) {
    const { Client, StreamableHTTPClientTransport, CfWorkerJsonSchemaValidator } = await mcpClientSdk.load();
    const validator = new CfWorkerJsonSchemaValidator();
    const { signal, requireAuthority } = this;
    const reads: PracticeRead[] = [];
    const grants = plan.mcpConnections.flatMap((connection) =>
      connection.allowedTools.map((tool) => `mcp__${connection.id}__${tool}`));
    for (const definition of definitions) {
      const policyFetch = definition.fetch;
      if (!policyFetch) throw new Error('Missing MCP policy.');
      const client = new Client({ name: 'chickpea', version: '1' }, { jsonSchemaValidator: validator });
      const grant = plan.mcpConnections.find(({ id }) => id === definition.name);
      client.onerror = this.abort;
      this.clients.push(client);
      const transport = new StreamableHTTPClientTransport(new URL(definition.url), {
        reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
        async fetch(input, init) {
          const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
          if (method.toUpperCase() !== 'POST') return new Response(null, { status: 405 });
          await requireAuthority();
          return policyFetch(input, init);
        },
      });
      await client.connect(transport as Parameters<typeof client.connect>[0], { signal });
      const listing = await client.listTools({}, { signal });
      if (listing.nextCursor) throw new Error('Unsupported paginated practice listing.');
      for (const tool of listing.tools) {
        const toolName = `mcp__${definition.name}__${tool.name}`;
        if (!grant?.readOnlyTools?.includes(tool.name) || !grant.allowedTools.includes(tool.name) ||
            tool.annotations?.readOnlyHint === false || tool.execution?.taskSupport === 'required' ||
            !/^[a-zA-Z0-9_-]{1,48}$/.test(tool.name)) {
          throw new Error('Unsupported practice tool.');
        }
        const schema = { ...tool.inputSchema, additionalProperties: false };
        const description = [grant.displayName, tool.description ?? tool.name].filter(Boolean).join('. ');
        if (this.reflected([description, tool.name], schema)) {
          throw new Error('Practice tools unavailable.');
        }
        const validate = validator.getValidator(schema as Parameters<typeof validator.getValidator>[0]);
        // Codex reserves mcp__ names. Discovery order can change on reconnect.
        const name = `read_${grants.indexOf(toolName) + 1}_${tool.name}`;
        if (this.names.has(name)) throw new Error('Ambiguous practice read.');
        this.names.set(name, toolName);
        reads.push({
          name,
          description,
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
    const result = await client.callTool({ name, arguments: args }, undefined, { signal: this.signal }).catch((error) => {
      if (this.screens.size) throw new Error('Practice read unavailable.');
      throw error;
    });
    await this.requireAuthority();
    if (result.isError || !Array.isArray(result.content) || result.content.some((item) => item.type !== 'text')) {
      throw new Error('Practice read unavailable.');
    }
    const output = result.content.map((item) => item.text).join('\n');
    if (!output || output.length > 32_000 || this.reflected(output)) throw new Error('Practice read unavailable.');
    return output;
  }
}
