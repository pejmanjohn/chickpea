import { fileCheckDeniesTool } from '../slack/presentation-tool-policy.ts';
import { matchesEgressPrefix } from '../config/egress.ts';
import { mcpToolNamePart } from '../config/mcp-tool-name.ts';
import {
  extractCurlRequests,
  parseShellCommands,
  type CurlRequest,
  type ParsedShellCommand,
} from './curl-request-urls.ts';
import { SLACK_STREAM_ANSWER_TOOL_NAME } from '../slack/presentation-intent.ts';
import { ActivityLifecycleReducer } from './lifecycle.ts';
import { BROWSER_TOOL_ACTIVITY, type BrowserToolName } from '../browser/tools.ts';
import { ATTACH_FILE_TO_CONNECTION_TOOL_NAME } from '../connections/file-upload-tool.ts';
import { CONNECTION_REQUEST_TOOL_NAME } from '../connections/request-tool.ts';
import { READ_WEB_PAGE_TOOL_NAME, WEB_SEARCH_TOOL_NAME } from '../web/names.ts';
import {
  activityStatus,
  configuredSemanticDescriptor,
  genericSemanticDescriptor,
  isSafeConfiguredLabel,
  isSemanticActivityDescriptor,
  narrateSemanticActivity,
  safeActivityLabel,
  thinkingSemanticActivity,
  unknownSemanticDescriptor,
  webPageSemanticDescriptor,
  connectionTrySemanticDescriptor,
  webSearchSemanticDescriptor,
  type ActivityStatus,
  type SemanticActivityDescriptor,
  type SemanticInvocationFact,
  type SemanticTargetFamily,
  type TypedActivityStatus,
} from './semantic.ts';

export {
  activityShowsProgress,
  activityStatus,
  isSafeTypedActivityStatus,
  type ActivityKind,
  type ActivityStatus,
  type SemanticActivityPhase,
  type SemanticTargetFamily,
  type TypedActivityStatus,
} from './semantic.ts';

interface ActivitySkill {
  name: string;
  displayName?: string;
}

interface ActivityConnection {
  id: string;
  displayName: string;
}

interface ApiConnectionActivity {
  id?: string;
  displayName: string;
  allowedHosts: readonly string[];
  pathPrefixes: readonly string[];
  allowedMethods: readonly string[];
  matchesRequest?: (url: string) => boolean;
}

export interface ActivityToolDescriptor {
  toolName: string;
  descriptor: SemanticActivityDescriptor;
}

export interface ActivityContext {
  skills: readonly ActivitySkill[];
  mcpConnections: readonly ActivityConnection[];
  apiConnections: readonly ApiConnectionActivity[];
  /**
   * Exact product-trusted descriptors for tools mounted on this render.
   * Presence selects the closed semantic contract, even when the list is
   * empty; unregistered observations then degrade to fixed generic copy.
   */
  toolDescriptors?: readonly ActivityToolDescriptor[];
  /** Generic grants are policy evidence for invocation-owner facts, not copy. */
  enabledFamilies?: readonly SemanticTargetFamily[];
}

/**
 * Configured names an observed call may select by exact lookup: a skill by
 * its name, an MCP connection by the server id in its tool name, and an API
 * connection by the request it matches.
 */
export type ActivityNames = Partial<Pick<ActivityContext, 'skills' | 'mcpConnections' | 'apiConnections'>>;

/** Build the context shape shared by RuntimePlan and legacy assembly. */
export function buildSemanticActivityContext(
  toolDescriptors: readonly ActivityToolDescriptor[],
  enabledFamilies: readonly SemanticTargetFamily[] = [],
  names: ActivityNames = {},
): ActivityContext {
  return {
    skills: [...names.skills ?? []],
    mcpConnections: [...names.mcpConnections ?? []],
    apiConnections: [...names.apiConnections ?? []],
    toolDescriptors: toolDescriptors.map(({ toolName, descriptor }) => ({
      toolName,
      descriptor: cloneSemanticDescriptor(descriptor),
    })),
    enabledFamilies: [...new Set(enabledFamilies)],
  };
}

interface RegisteredActivityContext {
  skills: Map<string, string>;
  mcpConnections: Map<string, string>;
  apiConnections: Array<{
    id?: string;
    displayName: string;
    allowedHosts: string[];
    pathPrefixes: string[];
    allowedMethods: Set<string>;
    matchesRequest?: (url: string) => boolean;
  }>;
  semanticDescriptors?: Map<string, SemanticActivityDescriptor>;
  enabledFamilies: Set<SemanticTargetFamily>;
}

interface ActivityObservation {
  type: string;
  instanceId?: string | undefined;
  submissionId?: string | undefined;
  toolName?: string | undefined;
  args?: unknown;
  contentIndex?: number | undefined;
  delta?: string | undefined;
  toolCallId?: string | undefined;
  isError?: boolean | undefined;
  attemptCount?: number | undefined;
}

// Durable agent instances can outlive individual turns, and Flue observation
// events carry only the instance id. Keep a small, bounded policy-only catalog
// so tool events can be narrated with human names without ever inspecting
// credentials or persisting profile data indefinitely.
const MAX_ACTIVITY_CONTEXTS = 256;
const activityContexts = new Map<string, RegisteredActivityContext>();
const activityLifecycle = new ActivityLifecycleReducer();

export function registerActivityContext(instanceId: string, context: ActivityContext): void {
  const semanticDescriptors = context.toolDescriptors === undefined
    ? undefined
    : new Map(context.toolDescriptors.flatMap(({ toolName, descriptor }) => {
        if (!toolName || !isSemanticActivityDescriptor(descriptor)) return [];
        return [[toolName, cloneSemanticDescriptor(descriptor)] as const];
      }));
  const registered: RegisteredActivityContext = {
    skills: new Map(
      context.skills.map((skill) => [
        skill.name,
        safeActivityLabel(skill.displayName ?? humanizeIdentifier(skill.name)),
      ]),
    ),
    mcpConnections: new Map(
      context.mcpConnections.map((connection) => [
        connection.id,
        safeActivityLabel(connection.displayName),
      ]),
    ),
    apiConnections: context.apiConnections.map((connection) => ({
      ...(connection.id ? { id: connection.id } : {}),
      displayName: safeActivityLabel(connection.displayName),
      allowedHosts: [...connection.allowedHosts],
      pathPrefixes: [...connection.pathPrefixes],
      allowedMethods: new Set(
        connection.allowedMethods.map((method) => method.trim().toUpperCase()).filter(Boolean),
      ),
      ...(connection.matchesRequest ? { matchesRequest: connection.matchesRequest } : {}),
    })),
    ...(semanticDescriptors ? { semanticDescriptors } : {}),
    enabledFamilies: new Set(context.enabledFamilies ?? []),
  };

  // Refresh insertion order so safe degradation evicts the oldest registered
  // conversation when the bounded cache fills.
  activityContexts.delete(instanceId);
  activityContexts.set(instanceId, registered);
  while (activityContexts.size > MAX_ACTIVITY_CONTEXTS) {
    const oldest = activityContexts.keys().next().value;
    if (oldest === undefined) break;
    activityContexts.delete(oldest);
    activityLifecycle.clearInstance(oldest);
  }
}

/**
 * Turn an observation into a concise operational summary. Thinking deltas and
 * their content are deliberately ignored: users get a useful activity trace,
 * not raw private reasoning. Tool arguments are used only for exact allowlist
 * matching and are never copied into the returned text.
 */
export function activityStatusForObservation(
  event: ActivityObservation,
): ActivityStatus | undefined {
  if ((event.type === 'tool_start' || event.type === 'tool') && event.toolName && fileCheckDeniesTool(event.toolName)) return;
  const context =
    typeof event.instanceId === 'string' ? activityContexts.get(event.instanceId) : undefined;
  if (!context) {
    return undefined;
  }
  if (typeof event.submissionId === 'string') {
    const descriptor = event.type === 'tool_start' || event.type === 'tool'
      ? descriptorForObservation(context, event.toolName, event.args)
      : undefined;
    return activityLifecycle.observe({
      type: event.type,
      instanceId: event.instanceId,
      submissionId: event.submissionId,
      ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
      ...(descriptor ? { descriptor } : {}),
      ...(event.isError === undefined ? {} : { isError: event.isError }),
      ...(event.attemptCount === undefined ? {} : { attemptCount: event.attemptCount }),
    });
  }
  if (event.type === 'thinking_start') {
    // The turn already publishes an admission activity before model work
    // starts. A thinking event contains no new user-facing fact and must not
    // replace a more specific action such as "Drafting the initial skill".
    return undefined;
  }
  if (
    event.type !== 'tool_start' ||
    typeof event.instanceId !== 'string' ||
    typeof event.toolName !== 'string'
  ) {
    return undefined;
  }
  if (context.semanticDescriptors) {
    const descriptor = descriptorForObservation(context, event.toolName, event.args);
    return narrateSemanticActivity(
      descriptor ?? unknownSemanticDescriptor(),
      { phase: 'started' },
    );
  }
  return toolActivityStatus(event.toolName, event.args, context);
}

export function registeredToolDescriptor(
  instanceId: string | undefined,
  toolName: string,
): SemanticActivityDescriptor | undefined {
  const context = instanceId === undefined ? undefined : activityContexts.get(instanceId);
  return context && descriptorForObservation(context, toolName, undefined);
}

/** Register an invocation-owner fact only when the exact plan grants its family. */
export function registerActivityInvocationFact(
  instanceId: string,
  submissionId: string,
  fact: SemanticInvocationFact,
): ActivityStatus | undefined {
  const context = activityContexts.get(instanceId);
  if (!context || !descriptorIsGranted(context, fact.descriptor)) return undefined;
  return activityLifecycle.registerInvocationFact(instanceId, submissionId, fact);
}

function descriptorIsGranted(
  context: RegisteredActivityContext,
  descriptor: SemanticActivityDescriptor,
): boolean {
  if (descriptor.target !== 'managed_connector') {
    return context.enabledFamilies.has(descriptor.target) &&
      (!descriptor.label || isRegisteredName(context, descriptor.label));
  }
  for (const granted of context.semanticDescriptors?.values() ?? []) {
    if (sameSemanticDescriptor(granted, descriptor)) return true;
  }
  return false;
}

/** A configured name in a fact must be one this Agent registered. */
function isRegisteredName(
  context: RegisteredActivityContext,
  { kind, id, label }: NonNullable<SemanticActivityDescriptor['label']>,
): boolean {
  if (kind === 'skill') return context.skills.get(id) === label;
  if (kind !== 'custom_connection') return false;
  return context.mcpConnections.get(id) === label || context.apiConnections.some((connection) =>
    connection.id === id && connection.displayName === label);
}

function sameSemanticDescriptor(
  left: SemanticActivityDescriptor,
  right: SemanticActivityDescriptor,
): boolean {
  return left.operation === right.operation && left.target === right.target &&
    left.object === right.object && left.effect === right.effect &&
    left.role === right.role && left.trust === right.trust &&
    left.label?.kind === right.label?.kind && left.label?.id === right.label?.id &&
    left.label?.label === right.label?.label;
}

function descriptorForObservation(
  context: RegisteredActivityContext,
  toolName: string | undefined,
  args: unknown,
): SemanticActivityDescriptor | undefined {
  if (!toolName || !context.semanticDescriptors) return undefined;
  const registered = context.semanticDescriptors.get(toolName);
  if (registered) return namedDescriptor(context, toolName, registered, args);
  if (toolName.startsWith('mcp__') && context.enabledFamilies.has('custom_connection')) {
    const connection = mcpConnectionForTool(context, toolName);
    return connection
      ? configuredSemanticDescriptor('custom_connection', connection.id, connection.displayName)
      : genericSemanticDescriptor('custom_connection');
  }
  return unknownSemanticDescriptor();
}

/**
 * Name the configured skill or API connection a call selects. Arguments are
 * lookup keys only; the copy is always the configured name, and a call that
 * matches nothing keeps the generic family descriptor.
 */
function namedDescriptor(
  context: RegisteredActivityContext,
  toolName: string,
  registered: SemanticActivityDescriptor,
  args: unknown,
): SemanticActivityDescriptor {
  if (registered.label) return registered;
  if (toolName === 'activate_skill' && registered.target === 'skill') {
    const name = objectString(args, 'name');
    const label = name === undefined ? undefined : context.skills.get(name);
    return name && label ? configuredSemanticDescriptor('skill', name, label) : registered;
  }
  if (toolName === CONNECTION_REQUEST_TOOL_NAME && registered.target === 'custom_connection') {
    const connection = apiConnectionForRequestArgs(args, context.apiConnections);
    return connection?.id
      ? configuredSemanticDescriptor('custom_connection', connection.id, connection.displayName)
      : registered;
  }
  if (toolName === READ_WEB_PAGE_TOOL_NAME && registered.target === 'web') {
    return webPageSemanticDescriptor(objectString(args, 'url'));
  }
  if (toolName === 'try_connection' && registered.target === 'connection_setup') {
    return connectionTrySemanticDescriptor(tryConnectionHost(args, context.apiConnections));
  }
  if (toolName === WEB_SEARCH_TOOL_NAME && registered.target === 'web') {
    return webSearchSemanticDescriptor(objectString(args, 'query'));
  }
  return registered;
}

/** The first host a try_connection call sends to: its draft's, or else its named connection's. */
function tryConnectionHost(
  args: unknown,
  apiConnections: RegisteredActivityContext['apiConnections'],
): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined;
  const { draft, connectionId } = args as { draft?: unknown; connectionId?: unknown };
  const hosts = typeof draft === 'object' && draft !== null ? (draft as { allowedHosts?: unknown }).allowedHosts : undefined;
  if (Array.isArray(hosts)) return typeof hosts[0] === 'string' ? hosts[0] : undefined;
  return typeof connectionId === 'string'
    ? apiConnections.find(({ id }) => id === connectionId)?.allowedHosts[0]
    : undefined;
}

/** Flue names MCP tools `mcp__<server>__<tool>` with a sanitized server id. */
function mcpConnectionForTool(
  context: RegisteredActivityContext,
  toolName: string,
): { id: string; displayName: string } | undefined {
  const serverId = mcpServerId(toolName);
  if (!serverId) return undefined;
  const [match, extra] = [...context.mcpConnections].filter(([id]) => mcpToolNamePart(id) === serverId);
  return match && !extra ? { id: match[0], displayName: match[1] } : undefined;
}

function cloneSemanticDescriptor(
  descriptor: SemanticActivityDescriptor,
): SemanticActivityDescriptor {
  return {
    operation: descriptor.operation,
    target: descriptor.target,
    ...(descriptor.label
      ? {
          label: {
            kind: descriptor.label.kind,
            id: descriptor.label.id,
            label: descriptor.label.label,
          },
        }
      : {}),
    object: descriptor.object,
    effect: descriptor.effect,
    role: descriptor.role,
    trust: descriptor.trust,
  };
}

export function toolActivityStatus(
  toolName: string,
  args?: unknown,
  context?: RegisteredActivityContext,
): ActivityStatus {
  if (toolName === SLACK_STREAM_ANSWER_TOOL_NAME) {
    return activityStatus('writing', 'Drafting', 'the response');
  }
  if (toolName === 'activate_skill') {
    const name = objectString(args, 'name');
    const displayName = name ? context?.skills.get(name) : undefined;
    return displayName
      ? activityStatus('preparing', 'Loading', `the ${displayName} skill`)
      : activityStatus('preparing', 'Loading', 'a skill');
  }
  if (toolName === 'bash') {
    return bashActivityStatus(args, context?.apiConnections ?? []);
  }
  if (toolName === 'read') {
    return activityStatus('reading', 'Reading', 'a workspace file');
  }
  if (toolName === 'write') {
    return activityStatus('writing', 'Writing', 'a workspace file');
  }
  if (toolName === 'edit') {
    return activityStatus('updating', 'Editing', 'a workspace file');
  }
  if (toolName === 'grep') {
    return activityStatus('checking', 'Searching', 'the workspace');
  }
  if (toolName === 'glob') {
    return activityStatus('checking', 'Finding', 'workspace files');
  }
  if (toolName === 'read_skill_resource') {
    return activityStatus('reading', 'Reading', 'a skill resource');
  }
  if (toolName.startsWith('mcp__')) {
    const serverId = mcpServerId(toolName);
    const displayName = serverId ? context?.mcpConnections.get(serverId) : undefined;
    return displayName
      ? activityStatus('checking', 'Checking', displayName)
      : activityStatus('checking', 'Checking', 'a connection');
  }
  if (toolName === 'lookup_thread_history') {
    return activityStatus('checking', 'Checking', 'thread history');
  }
  if (toolName === 'post_artifact' || toolName === 'complete_file_delivery') {
    return activityStatus('finishing', 'Sharing', 'a workspace artifact');
  }
  // Non-terminal: the provider call runs before anything is staged, and the
  // status publishes once at tool start.
  if (toolName === 'generate_image') {
    return activityStatus('running', 'Creating', 'an image');
  }
  if (toolName === 'recover_image') {
    return activityStatus('finishing', 'Attaching', 'a saved image');
  }
  if (toolName === CONNECTION_REQUEST_TOOL_NAME) {
    const connection = apiConnectionForRequestArgs(args, context?.apiConnections ?? []);
    return activityStatus('checking', 'Calling', connection?.displayName ?? 'a connected service');
  }
  if (toolName === ATTACH_FILE_TO_CONNECTION_TOOL_NAME) {
    return activityStatus('running', 'Uploading', 'a file');
  }
  if (Object.hasOwn(BROWSER_TOOL_ACTIVITY, toolName)) {
    const [kind, action, object] = BROWSER_TOOL_ACTIVITY[toolName as BrowserToolName].status;
    return activityStatus(kind, action, object);
  }
  return activityStatus('running', 'Working with', 'a tool');
}

/** Name the connection being opened when its configured name fits the copy rules. */
export function connectingActivityStatus(displayName: string): ActivityStatus {
  return activityStatus(
    'checking',
    'Connecting to',
    isSafeConfiguredLabel(displayName) ? displayName : 'a connected service',
  );
}

/** Fixed truthful admission activity; request content never selects its copy. */
export function initialActivityStatus(
  _taskLabels?: readonly string[],
  _requestText?: string,
): TypedActivityStatus {
  return thinkingSemanticActivity();
}

function bashActivityStatus(
  args: unknown,
  apiConnections: RegisteredActivityContext['apiConnections'],
): ActivityStatus {
  const command = objectString(args, 'command');
  if (!command) return activityStatus('running', 'Running', 'a workspace command');

  const commands = parseShellCommands(command);
  const curlRequests = extractCurlRequests(command);
  if (!commands || !curlRequests) {
    return activityStatus('running', 'Running', 'a workspace command');
  }

  if (commands.some((parsed) => isGitCommand(parsed, 'clone'))) {
    return activityStatus('running', 'Cloning', 'the repository');
  }
  if (commands.some(isDependencyInstallCommand)) {
    return activityStatus('running', 'Installing', 'dependencies');
  }
  if (commands.some(isTestCommand)) {
    return activityStatus('running', 'Running', 'the test suite');
  }
  if (commands.some(isScreenshotCommand)) {
    return activityStatus('running', 'Capturing', 'a screenshot');
  }
  if (commands.some(isStartCommand)) {
    return activityStatus('running', 'Starting', 'the app');
  }
  if (curlRequests.some(isGitHubPullCreation) || commands.some(isGhPullCreateCommand)) {
    return activityStatus('finishing', 'Opening', 'the pull request');
  }
  if (commands.some((parsed) => isGitCommand(parsed, 'push'))) {
    return activityStatus('finishing', 'Pushing', 'the branch');
  }
  if (commands.some((parsed) => isGitCommand(parsed, 'commit'))) {
    return activityStatus('finishing', 'Committing', 'the changes');
  }
  const connection = apiConnectionForRequests(curlRequests, apiConnections);
  if (connection) {
    return activityStatus('checking', 'Checking', connection.displayName);
  }
  if (commands.some(isEditCommand)) {
    return activityStatus('updating', 'Editing', 'the code');
  }
  if (commands.some(isInspectionCommand)) {
    return activityStatus('checking', 'Inspecting', 'the workspace');
  }

  return activityStatus('running', 'Running', 'a workspace command');
}

function apiConnectionForRequestArgs(
  args: unknown,
  apiConnections: RegisteredActivityContext['apiConnections'],
): RegisteredActivityContext['apiConnections'][number] | undefined {
  const url = objectString(args, 'url');
  return url
    ? apiConnectionForRequests(
        [{ url, method: (objectString(args, 'method') ?? 'GET').toUpperCase() }],
        apiConnections,
      )
    : undefined;
}

function apiConnectionForRequests(
  requests: readonly CurlRequest[],
  apiConnections: RegisteredActivityContext['apiConnections'],
): RegisteredActivityContext['apiConnections'][number] | undefined {
  if (requests.length === 0 || apiConnections.length === 0) {
    return undefined;
  }

  let matchedConnection: RegisteredActivityContext['apiConnections'][number] | undefined;
  for (const request of requests) {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return undefined;
    }
    const matches = apiConnections.filter((connection) => {
      if (!connection.allowedMethods.has(request.method)) return false;
      const prefixes = connection.pathPrefixes.length > 0 ? connection.pathPrefixes : [''];
      const matchesPrefix = connection.allowedHosts.some((host) =>
        prefixes.some((prefix) => matchesEgressPrefix(url.href, `https://${host}${prefix}`)),
      );
      if (!matchesPrefix) return false;
      try {
        return connection.matchesRequest === undefined || connection.matchesRequest(url.href);
      } catch {
        return false;
      }
    });
    if (matches.length !== 1) {
      return undefined;
    }
    const [connection] = matches;
    if (!connection || (matchedConnection && matchedConnection !== connection)) {
      return undefined;
    }
    matchedConnection = connection;
  }
  return matchedConnection;
}

function executableWords(command: ParsedShellCommand): readonly string[] {
  let commandIndex = 0;
  while (isShellAssignment(command.words[commandIndex])) commandIndex += 1;
  if (command.words[commandIndex] === 'command') commandIndex += 1;
  return command.words.slice(commandIndex);
}

function isShellAssignment(word: string | undefined): boolean {
  return typeof word === 'string' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

function isGitCommand(command: ParsedShellCommand, subcommand: string): boolean {
  const words = executableWords(command);
  return words[0] === 'git' && words[1] === subcommand;
}

function isGhPullCreateCommand(command: ParsedShellCommand): boolean {
  const words = executableWords(command);
  return words[0] === 'gh' && words[1] === 'pr' && words[2] === 'create';
}

function isDependencyInstallCommand(command: ParsedShellCommand): boolean {
  const words = executableWords(command);
  const executable = words[0];
  if (executable === 'npm' || executable === 'pnpm' || executable === 'yarn' || executable === 'bun') {
    const [subcommand] = packageManagerArgs(words);
    return subcommand === 'ci' || subcommand === 'install' || subcommand === 'i';
  }
  if (executable === 'pip' || executable === 'pip3') return words[1] === 'install';
  return (
    (executable === 'python' || executable === 'python3') &&
    words[1] === '-m' &&
    words[2] === 'pip' &&
    words[3] === 'install'
  );
}

function isTestCommand(command: ParsedShellCommand): boolean {
  const words = executableWords(command);
  const executable = words[0];
  if (executable === 'pytest' || executable === 'vitest' || executable === 'jest') return true;
  if (executable === 'playwright') return words[1] === 'test';
  if (executable !== 'npm' && executable !== 'pnpm' && executable !== 'yarn' && executable !== 'bun') {
    return false;
  }
  const args = packageManagerArgs(words);
  return args[0] === 'test' || (args[0] === 'run' && args[1] === 'test');
}

function isScreenshotCommand(command: ParsedShellCommand): boolean {
  const words = executableWords(command);
  const executable = words[0] ?? '';
  if (executable === 'playwright') return words[1] === 'screenshot';
  if (executable === 'npx' && words[1] === 'playwright') return words[2] === 'screenshot';
  if (executable === 'chromium' || executable === 'google-chrome') {
    return words.slice(1).some((word) => word === '--screenshot' || word.startsWith('--screenshot='));
  }
  if (executable !== 'node') return false;
  const script = words[1];
  return typeof script === 'string' && !script.startsWith('-') && /(?:playwright|screenshot|capture)/i.test(script);
}

function isStartCommand(command: ParsedShellCommand): boolean {
  const words = executableWords(command);
  const executable = words[0];
  if (executable === 'wrangler') return words[1] === 'dev';
  if (executable !== 'npm' && executable !== 'pnpm' && executable !== 'yarn' && executable !== 'bun') {
    return false;
  }
  const args = packageManagerArgs(words);
  const script = args[0] === 'run' ? args[1] : args[0];
  return script === 'dev' || script === 'start';
}

function packageManagerArgs(words: readonly string[]): readonly string[] {
  const executable = words[0];
  const valueFlags =
    executable === 'pnpm'
      ? new Set(['-C', '--dir', '-F', '--filter'])
      : executable === 'npm'
        ? new Set(['--prefix', '-w', '--workspace'])
        : executable === 'yarn'
          ? new Set(['--cwd'])
          : executable === 'bun'
            ? new Set(['--cwd', '--filter'])
            : new Set<string>();
  const booleanFlags =
    executable === 'pnpm'
      ? new Set(['-w', '--workspace-root', '-r', '--recursive'])
      : executable === 'npm'
        ? new Set(['--workspaces', '--include-workspace-root'])
        : new Set<string>();
  let index = 1;
  while (index < words.length) {
    const word = words[index];
    if (word !== undefined && valueFlags.has(word)) {
      index += 2;
      continue;
    }
    if (word !== undefined && booleanFlags.has(word)) {
      index += 1;
      continue;
    }
    const equalsAt = word?.indexOf('=') ?? -1;
    if (word !== undefined && equalsAt > 0 && valueFlags.has(word.slice(0, equalsAt))) {
      index += 1;
      continue;
    }
    break;
  }
  return words.slice(index);
}

function isGitHubPullCreation(request: CurlRequest): boolean {
  if (request.method !== 'POST') return false;
  try {
    const url = new URL(request.url);
    return (
      url.origin === 'https://api.github.com' &&
      /^\/repos\/[^/]+\/[^/]+\/pulls\/?$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

function isEditCommand(command: ParsedShellCommand): boolean {
  const words = executableWords(command);
  const executable = words[0];
  if (executable === 'apply_patch' || executable === 'tee') return true;
  if (executable === 'cat') return command.hasOutputRedirection;
  if (executable === 'sed') {
    return words.slice(1).some((word) => word === '-i' || word.startsWith('-i.'));
  }
  if (executable === 'perl') {
    return words.slice(1).some((word) => /^-[A-Za-z]*i[A-Za-z]*$/.test(word));
  }
  return false;
}

function isInspectionCommand(command: ParsedShellCommand): boolean {
  const words = executableWords(command);
  const executable = words[0];
  if (executable === 'git') {
    return words[1] === 'status' || words[1] === 'log' || words[1] === 'diff' || words[1] === 'branch';
  }
  return (
    executable === 'ls' ||
    executable === 'find' ||
    executable === 'cat' ||
    executable === 'head' ||
    executable === 'tail' ||
    executable === 'rg' ||
    executable === 'grep' ||
    executable === 'pwd'
  );
}

function mcpServerId(toolName: string): string | undefined {
  const rest = toolName.slice('mcp__'.length);
  const separator = rest.indexOf('__');
  return separator > 0 ? rest.slice(0, separator) : undefined;
}

function objectString(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null || !(key in value)) return undefined;
  const candidate = (value as Record<string, unknown>)[key];
  return typeof candidate === 'string' ? candidate : undefined;
}

function humanizeIdentifier(value: string): string {
  return value
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (lower === 'api') return 'API';
      if (lower === 'github') return 'GitHub';
      if (lower === 'mcp') return 'MCP';
      return lower;
    })
    .join(' ');
}
