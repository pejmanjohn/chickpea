import { selectWorkspaceTurn, type SelectedWorkspaceTurn, type WorkspaceTurnReader, type WorkspaceTurnRoute } from '../config/whole-turn-selection.ts';
import type { StateDb } from '../state/state-db.ts';
import type { ScreenPolicy } from '../sandbox/antigravity/screened-reads.ts';
import type { ApprovedReadCatalog } from '../sandbox/antigravity/read-catalog.ts';
import { checkReadCatalog, readDescriptorDigest } from '../sandbox/antigravity/read-session.ts';
import {
  WholeTurnFailure, workspaceTurnTarget, createWorkspaceTurnDriver,
  type WholeTurnHost, type WholeTurnInput, type WholeTurnRunner, type WholeTurnTarget,
} from './whole-turn-driver.ts';
import { webTurnSubject, type SlackInstallationExecutionContext } from './installation-execution.ts';
import { isWebConversationId } from './web-conversation-id.ts';
import { prepareWorkspaceTurn } from './workspace-turn.ts';
import type { WorkspaceInvocationFactory } from './workspace-invocation.ts';
import type { WorkspaceRecoveryFactory } from './workspace-recovery.ts';
import type { WorkspaceFilePolicy } from './whole-turn-files.ts';
import { READ_SLACK_FILE_TOOL_NAME, type FileHandle } from './thread-files.ts';
import {
  workspaceFileReaders, workspaceManagedReaders, workspaceSkillReaders, workspaceSlackReaders, workspaceWebReaders,
  type WorkspaceManagedPolicy, type WorkspaceReadPolicy, type WorkspaceWebPolicy,
} from './workspace-turn-readers.ts';

// A first preparation rejected here never reached the runner or its grant.
class FreshCatalogRefusal extends WholeTurnFailure {
  constructor() { super('refused'); }
}

type Prepared = Awaited<ReturnType<typeof prepareWorkspaceTurn>>;
type Input = WholeTurnInput<WorkspaceTurnRoute>;
export type Request = Pick<Parameters<typeof prepareWorkspaceTurn>[0], 'env' | 'turn' | 'assignment' | 'memoryEpoch'> &
  Pick<SlackInstallationExecutionContext, 'confirmWebTurn'>;
export type WorkspaceReadContext = Pick<Request, 'env' | 'turn' | 'assignment'> & Pick<Prepared, 'plan' | 'route' | 'current'> &
  Pick<Input, 'execution' | 'turnId'> & { signal?: AbortSignal };
type Context = WorkspaceReadContext & {
  /** A fresh prompt with complete visible context and no file references.
   * The host may choose a tool-free answer before attempting any mounts. */
  readonly contextOnlyAvailable: boolean;
  /** Empty on a restored prompt, where the original order is unknown. */
  fileReaders(policy: WorkspaceFilePolicy): ApprovedReadCatalog;
  skillReaders(policy: ScreenPolicy): ApprovedReadCatalog;
  slackReaders(policy: WorkspaceReadPolicy): ApprovedReadCatalog;
  webReaders(policy: WorkspaceWebPolicy): ApprovedReadCatalog;
  managedReaders(policy: WorkspaceManagedPolicy): ReturnType<typeof workspaceManagedReaders>;
};

/** A comparison with the original launch, never authority to run a tool.
 * Keep this with the owner. Only the normal read descriptor goes to the guest. */
export interface WorkspaceTurnLaunch {
  readonly memoryEpoch: number;
  /** Absent when a restored prompt cannot establish the original order. */
  readonly uploads?: readonly FileHandle[];
  readonly descriptorDigest: string;
}

// Freeze the checked JSON copy, without freezing a host's own declarations
// or capturing its callbacks in the descriptor.
function freezeJson(value: unknown) {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeJson(child);
  }
}

function checkedCatalog(source: ApprovedReadCatalog) {
  const { descriptor, prepare, reviewWithoutRead } = checkReadCatalog(source);
  freezeJson(descriptor.tools);
  const catalog: ApprovedReadCatalog = Object.freeze({
    tools: descriptor.tools, prepare,
    ...(descriptor.contextOnly && { contextOnly: descriptor.contextOnly }),
    ...(reviewWithoutRead && { reviewWithoutRead }),
  });
  return { catalog, digest: readDescriptorDigest(descriptor) };
}

/** Installed once by a host with an isolated runner. Neither opening the
 * catalog nor binding a target may start a session. The host must check
 * live Slack authority, Stop and the Work fence on every operation. Check
 * these atomically with claiming the invocation, and revoke the grant and
 * stop its runner on a stored Stop even when no observer is attached.
 * A lost observer alone must never cancel an execution. */
export interface WorkspaceTurnHost {
  read: WorkspaceTurnReader;
  /** Construct local ports only. Do not open a grant, dispatch or do I/O here. */
  recovery?: WorkspaceRecoveryFactory;
  /** Optional installation-local authority for an already reserved invocation. */
  invocation?: WorkspaceInvocationFactory;
  /** Optional with an invocation factory. Install the host's additive tables
   * synchronously inside the state owner's versioned install transaction.
   * Use idempotent DDL (CREATE IF NOT EXISTS) on every new version and on
   * each unmarked start. Install only tables excluded from object export.
   * Register before constructing any objects, consistently across isolates.
   * An attach never runs this hook. Refuse turns if the schema is missing. */
  installSchema?(db: Pick<StateDb, 'schema' | 'exec'>): undefined;
  catalog(context: Context): Promise<ApprovedReadCatalog>;
  connect(context: Context, input: Input, target: WholeTurnTarget, catalog: ApprovedReadCatalog, launch: WorkspaceTurnLaunch):
    Promise<{ host: WholeTurnHost; runner: WholeTurnRunner }>;
  /** Release only this observation's local handles, after publication or
   * abandonment. The original runner still owns any in-flight execution.
   * A catalog that throws can also have acquired resources. Return values
   * are ignored. The host owns any asynchronous cleanup. */
  release?(context: Context): void;
  /** Delivery only. Verify the original settled reply and render, current
   * requester, speaker, Stop, destination and new Work delivery lease.
   * Never issue an execution grant or start a runner here. */
  confirmRedelivery?(request: Redelivery & { selected: SelectedWorkspaceTurn }): Promise<boolean>;
}

export type Redelivery = Omit<Request, 'memoryEpoch' | 'confirmWebTurn'> & {
  turnId: string;
  execution: Input['execution'];
  approvedOutput: string;
  renderedPayload: string;
};

type Binding = {
  host: WorkspaceTurnHost | undefined;
  current(): boolean;
  key(selection: SelectedWorkspaceTurn): string;
};

async function pinnedSelection(binding: Binding, { env, assignment, turn }: Omit<Request, 'memoryEpoch'>) {
  const { host, key } = binding;
  const { workspaceTurnKey, modelUnavailable, ...plain } = assignment;
  const { workspaceId, model, effort } = plain;
  if (!host || !binding.current() || !workspaceTurnKey || modelUnavailable !== true || !model || !turn.speaker ||
      turn.speaker.kind === 'unavailable' || !turn.actorMembershipId || workspaceId !== turn.workspaceId ||
      assignment.channelId !== turn.channelId || plain.modelRoute || plain.modelCredential || plain.modelProblem) {
    throw new WholeTurnFailure('refused');
  }
  const selected = await selectWorkspaceTurn(env, host.read, { workspaceId, model, ...(effort && { effort }) });
  if (!binding.current() || selected?.kind !== 'subscription' || key(selected) !== workspaceTurnKey) {
    throw new WholeTurnFailure('authority');
  }
  return { host, selected, plain };
}

export async function confirmWorkspaceRedelivery(binding: Binding, request: Redelivery) {
  // Web Chat uses the legacy queue, never the Slack ledger redelivery path.
  if (isWebConversationId(request.turn.channelId)) return false;
  const { host, selected } = await pinnedSelection(binding, request);
  return await host.confirmRedelivery?.({ ...request, selected }) === true && binding.current();
}

/** Reconstruct from the current trusted selection, never from a credential
 * or an ordinary held plan. The projection lives only for this observation. */
export async function resumeWorkspaceTurn(
  binding: Binding, { env, assignment, turn, memoryEpoch, confirmWebTurn }: Request,
  stopped: () => Promise<boolean> = async () => false,
) {
  // Subscription selection is workspace-wide. The chat stays with the
  // person, Agent and generation the executor's web client authorized.
  const web = isWebConversationId(turn.channelId);
  const chat = web ? webTurnSubject(turn, assignment.agentId) : undefined;
  const chatCurrent = async () => !!chat && await confirmWebTurn?.(chat) === true;
  if (web && !await chatCurrent()) throw new WholeTurnFailure('authority');
  const { host, selected, plain } = await pinnedSelection(binding, { env, assignment, turn });
  const prepared = await prepareWorkspaceTurn({ env, read: host.read, selected, assignment: plain, turn, memoryEpoch });
  const release = host.release?.bind(host);
  const observations = new Set<Context>();
  let ended = false;
  let confirm: (() => Promise<void>) | undefined;
  let revoke: (() => Promise<void>) | undefined;
  const current = async () => binding.current() && await prepared.current() &&
    (!chat || await chatCurrent()) && binding.current();
  return {
    plan: prepared.plan, route: prepared.route, current,
    release() {
      if (ended) return;
      ended = true;
      if (!release) return;
      for (const context of observations) {
        try {
          const result: unknown = release(context);
          if (result !== undefined) void Promise.resolve(result).catch(() => {});
        } catch { /* Cleanup cannot change a delivery or a held outcome. */ }
      }
      observations.clear();
    },
    refusedBeforeConnect(error: unknown) { return error instanceof FreshCatalogRefusal; },
    async stopIfRequested() {
      if (!await stopped()) return false;
      await revoke?.();
      return true;
    },
    async confirmDelivery() {
      if (!confirm || !await current()) throw new WholeTurnFailure('authority');
      await confirm();
      if (!await current()) throw new WholeTurnFailure('authority');
    },
    async execute({ message, turnId, execution, threadFileIds, contextComplete, ...observer }:
      Omit<Input, 'requestedModel' | 'route' | 'conversationKey' | 'dispatchAllowed'> & {
        threadFileIds?: readonly string[]; contextComplete?: true;
      }) {
      const request: WorkspaceReadContext = {
        env, assignment, turn, plan: prepared.plan, route: prepared.route, current, turnId, execution,
        ...(observer.observationSignal && { signal: observer.observationSignal }),
      };
      const original = threadFileIds && Object.freeze([...threadFileIds]);
      let files: ReturnType<typeof workspaceFileReaders> | undefined;
      let contextOnlyAvailable = contextComplete === true && original?.length === 0 &&
        !turn.attachments?.length && !turn.attachmentIntake;
      let contextOnly = false;
      function mount() {
        if (contextOnly) throw new WholeTurnFailure('refused');
        contextOnlyAvailable = false;
      }
      const context: Context = {
        ...request,
        get contextOnlyAvailable() { return contextOnlyAvailable; },
        fileReaders(policy) {
          mount();
          if (!original) return { tools: [], prepare: () => undefined };
          if (files) throw new WholeTurnFailure('refused');
          files = workspaceFileReaders(request, original, policy);
          return files.catalog;
        },
        skillReaders(policy) { mount(); return workspaceSkillReaders(request, policy); },
        slackReaders(policy) { mount(); return workspaceSlackReaders(request, policy); },
        webReaders(policy) { mount(); return workspaceWebReaders(request, policy); },
        managedReaders(policy) { mount(); return workspaceManagedReaders(request, policy); },
      };
      observer.observationSignal?.throwIfAborted();
      if (!await current() || ended) throw new WholeTurnFailure('authority');
      if (release) observations.add(context);
      const source = await host.catalog(context);
      let checked: ReturnType<typeof checkedCatalog>;
      // Only a deliberate file-free first preparation may omit every reader.
      // Never turn a failed mount or a restored prompt into a new permission.
      try {
        checked = checkedCatalog(source);
        contextOnly = checked.catalog.contextOnly === true;
        if (contextOnly && !contextOnlyAvailable) throw new WholeTurnFailure('refused');
      } catch {
        // A restored prompt cannot establish what happened on an earlier attempt.
        if (original) throw new FreshCatalogRefusal();
        throw new WholeTurnFailure('refused');
      }
      const { catalog, digest } = checked;
      const launch = Object.freeze({
        memoryEpoch, descriptorDigest: digest,
        ...(original && { uploads: Object.freeze([...(files?.uploads ?? [])]) }),
      });
      if (chat && !await chatCurrent()) throw new WholeTurnFailure('authority');
      const mounted = catalog.tools.some(tool => tool.name === READ_SLACK_FILE_TOOL_NAME);
      if (mounted && !files?.catalog.tools.length) throw new WholeTurnFailure('refused');
      const input = prepared.input({ message, turnId, execution }, catalog, launch.uploads);
      const target = workspaceTurnTarget(input);
      if (ended) throw new WholeTurnFailure('authority');
      const ports = await host.connect(context, input, target, catalog, launch);
      let authorized: (() => Promise<void>) | undefined;
      const driver = createWorkspaceTurnDriver(ports.host, ports.runner, check => { authorized = check; });
      revoke = () => driver.stop(target);
      const result = await driver.execute({
        ...observer, ...input, dispatchAllowed: async () => await current() && !await stopped(),
      });
      if (!authorized || !await current()) throw new WholeTurnFailure('authority');
      const verify = authorized;
      const inventory = mounted && files?.confirm;
      confirm = inventory ? async () => {
        await verify();
        const signal = request.signal ?? new AbortController().signal;
        signal.throwIfAborted();
        if (await inventory(signal) !== true) throw new WholeTurnFailure('authority');
        signal.throwIfAborted();
      } : verify;
      return result;
    },
  };
}
