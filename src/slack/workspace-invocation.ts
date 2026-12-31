import { isDeepStrictEqual as same } from 'node:util';
import { INSTALLATION_ADMISSION_TTL_MS } from '../config/installation-admission.ts';
import { installationScopeOf } from '../config/installation-scope.ts';
import { subscriptionFundingCurrent } from '../config/platform-funding.ts';
import { outsideTurnReads } from '../config/turn-reads.ts';
import { antigravityModel, selectWorkspaceTurn } from '../config/whole-turn-selection.ts';
import { InstallationBindingLogic } from '../identity/installation-binding.ts';
import { interactiveUsageAdmission } from '../usage/runtime-recorder.ts';
import { readRunnerWorkspaceJob } from './held-workspace-turn.ts';
import { workspaceTurnTarget } from './whole-turn-driver.ts';
import { parseWorkspaceInvocation, type ParsedWorkspaceInvocation as Command } from './workspace-invocation-command.ts';
import { prepareWorkspaceTurn } from './workspace-turn.ts';
import { workspaceTurnKeyFor } from './workspace-turn-host.ts';
import type { WorkspaceTurnHost } from './workspace-turn-runtime.ts';
import {
  workspaceExecution, workspaceJobFacts, workspaceWebAccess, type WorkspaceTurnRecovery,
} from './workspace-turn-usage.ts';

type Local = Pick<WorkspaceTurnRecovery, 'env' | 'stores'>;
type Owner = Local & { ownerCurrent(): boolean };

interface Grant extends Omit<WorkspaceTurnRecovery['binding'], 'receipt'> {
  readonly deadline: number;
  /** The original reservation and catalog, assignment, requester, destination,
   * permissions, selection, funding and deadline must all still be current. */
  currentInTransaction(): boolean;
  /** Write the protected launch and this receipt against the exact prior
   * revision on the installation connection. Only a fresh write returns true.
   * Both callbacks are synchronous. No nested transaction or dispatch. */
  commitInTransaction(): boolean;
}

interface Authority extends Pick<WorkspaceTurnRecovery, 'slack'> {
  /** Open only an existing reservation. Prepare the write without consuming
   * the reservation, retaining a connection, or starting any external work. */
  open(subject: Command): Promise<Grant | undefined>;
}

export type WorkspaceInvocationFactory = (
  context: Local & Pick<Command, 'installationId' | 'runId'>,
) => Authority | undefined;

type Request = Owner & Authority & Pick<WorkspaceTurnRecovery, 'read'>;

type Subject = Pick<Command, 'runId' | 'executionId'>;
type Phase = 'ready' | 'invoked' | 'either';

// A prepared reader may follow its one invocation. Only the ready state can
// open a reader or compete for the original launch.
function pendingWorkspaceInvocation(
  { stores }: Local, { runId, executionId }: Subject, phase: Phase,
) {
  const execution = workspaceExecution(stores, runId);
  if (!execution || execution.run.executionAuthority !== 'legacy') return;
  const { attempt } = execution;
  const status = attempt.modelInvocationStatus;
  if (attempt.id !== executionId || attempt.outcome !== 'pending' || attempt.rawSettlementRef !== null ||
      attempt.rawSettlementStatus !== null || attempt.finishedAt !== null ||
      (phase !== 'either' && status !== phase)) return;
  if (status === 'ready') {
    if (!stores.work.hasUninvokedWorkspaceHistory(runId)) return;
  } else if (status !== 'invoked' || !stores.work.hasUndeliveredWorkspaceHistory(runId, false)) return;
  const source = readRunnerWorkspaceJob(stores.config.db, runId);
  if (!source || stores.turnJobs.queuedBehind(source.job.id)) return;
  return { ...execution, ...source };
}

type WebAccess = Awaited<ReturnType<typeof workspaceWebAccess>>;

// Compare the installation's own queue, prepared input and active membership.
// No RPC field supplies a conversation, requester, route or billing decision.
export function inspectWorkspaceInvocation(
  request: Local, command: Subject, web: WebAccess, at: number, phase: Phase,
) {
  const { stores, env } = request;
  const { runId } = command;
  const execution = pendingWorkspaceInvocation(request, command, phase);
  if (!execution || (execution.mode === 'web') !== !!web) return;
  const job = web ? web.chat.runnerWorkspaceTurnInTransaction(runId, web.subject, web.authority) : execution.job;
  if (!job || !same(job, execution.job)) return;
  const { turn, assignment } = job;
  const memoryEpoch = stores.memory.getAgentMemory(assignment.agentId).revision + 1;
  const facts = workspaceJobFacts(stores, env, execution, job, memoryEpoch, at, 'invoke');
  if (!facts || assignment.threadGuest || !Number.isSafeInteger(memoryEpoch) || memoryEpoch < 1 ||
      memoryEpoch === Number.MAX_SAFE_INTEGER) return;
  const admission = interactiveUsageAdmission({
    turn, assignment, operationId: job.id, runId, platformEnv: env, requestedModel: antigravityModel, engine: 'antigravity',
  }, () => at);
  const usage = stores.usage.getOperation(job.id);
  if (!stores.usage.hasWorkspaceTurnAdmission(admission) || usage?.operation.status !== 'admitted' ||
      usage.measurements.length) return;
  return { ...facts, memoryEpoch, appRevision: stores.config.getWorkspaceInstallation(turn.workspaceId)?.revision };
}

// The installation reconstructs the same ready turn both when preparing
// its readers and when later claiming the launch. Neither step can reopen
// a running guest, a held job or a settled answer.
export async function prepareWorkspaceInvocation(
  request: Local & Pick<WorkspaceTurnRecovery, 'slack' | 'read'>, command: Subject,
  bound: () => boolean, turnId?: string,
) {
  const { env, stores, read, slack } = request;
  const db = stores.config.db;
  const { runId } = command;
  const start = Date.now();
  if (!bound()) return;
  const initial = db.transaction(() => pendingWorkspaceInvocation(request, command, 'ready'));
  if (!initial || (turnId !== undefined && initial.job.id !== turnId)) return;
  const chat = initial.mode === 'web' ? await stores.webChat() : undefined;
  const web = chat && await workspaceWebAccess(stores, chat, chat.runnerWorkspaceSubject(runId), slack);
  if (!bound() || (initial.mode === 'web' && !web)) return;
  const original = db.transaction(() => inspectWorkspaceInvocation(request, command, web, start, 'ready'));
  if (!original || !same(original.job, initial.job) || !same(original.run, initial.run) ||
      !same(original.attempt, initial.attempt)) return;
  const { job, memoryEpoch } = original;
  const { workspaceTurnKey, modelUnavailable: _, ...assignment } = job.assignment;
  const selected = await selectWorkspaceTurn(env, read, {
    workspaceId: job.turn.workspaceId, model: antigravityModel, ...(assignment.effort && { effort: assignment.effort }),
  });
  if (!bound() || selected?.kind !== 'subscription' || workspaceTurnKeyFor(selected) !== workspaceTurnKey) return;
  const plan = await prepareWorkspaceTurn({ env, read, selected, turn: job.turn, assignment, memoryEpoch });
  if (!bound()) return;
  return { start, original, plan, web };
}

async function claim(request: Request, command: Command) {
  const { env, stores, slack } = request;
  const db = stores.config.db;
  const { runId, installationId, executionId, fence } = command;
  const bound = () => request.ownerCurrent() === true &&
    installationScopeOf(env)?.installationId === installationId &&
    InstallationBindingLogic.read(db)?.installationId === installationId;
  const prepared = await prepareWorkspaceInvocation(request, command, bound);
  if (!prepared || !bound()) return false;
  const { start, original, plan, web } = prepared;
  const { job, message, memoryEpoch } = original;
  const grant = await request.open(command);
  if (!grant || !bound() || grant.memoryEpoch !== memoryEpoch || !Number.isSafeInteger(grant.deadline) ||
      grant.deadline <= Date.now() || !Array.isArray(grant.tools) || !Array.isArray(grant.uploads)) return false;
  const { deadline, currentInTransaction, commitInTransaction } = grant;
  const { target, tools, uploads } = structuredClone({ target: grant.target, tools: grant.tools, uploads: grant.uploads });
  const input = plan.input({ message, turnId: job.id, execution: { runId, executionId, fence } }, { tools }, uploads);
  if (target.digest !== command.targetDigest || !same(workspaceTurnTarget(input), target) || !await plan.current()) return false;

  const current = () => {
    const now = Date.now();
    return now >= start && now - start < INSTALLATION_ADMISSION_TTL_MS && now < deadline &&
      bound() && subscriptionFundingCurrent(env) &&
      grant.currentInTransaction === currentInTransaction && grant.commitInTransaction === commitInTransaction &&
      grant.deadline === deadline && grant.memoryEpoch === memoryEpoch &&
      same(grant.target, target) && same(grant.tools, tools) && same(grant.uploads, uploads);
  };
  if (web) {
    if (!current()) return false;
    // The member's Slack access can change while opening the reservation.
    const latest = await workspaceWebAccess(stores, web.chat, web.chat.runnerWorkspaceSubject(runId), slack);
    if (!latest || !same(latest.subject, web.subject) || !same(latest.authority, web.authority)) return false;
  }
  return current() && stores.work.claimRunExecutionInvocation(
    { executionId, fencingToken: fence, invokedAt: Date.now() },
    () => current() && currentInTransaction.call(grant) === true &&
      same(inspectWorkspaceInvocation(request, command, web, Date.now(), 'ready'), original) && current(),
    invoked => invoked.id === executionId && invoked.runId === runId && invoked.fencingToken === fence &&
      invoked.modelInvocationStatus === 'invoked' && invoked.outcome === 'pending' && current() &&
      commitInTransaction.call(grant) === true && current(),
  ) === true;
}

/** A false result, an exception or a lost response never authorizes
 * execution or another request. Resolve the original from durable state. */
export function claimWorkspaceInvocation(request: Request, input: unknown): Promise<boolean> {
  return outsideTurnReads(async () => {
    try {
      const command = parseWorkspaceInvocation(input);
      return command ? await claim(request, command) : false;
    } catch {
      return false;
    }
  });
}

export async function claimRegisteredInvocation(owner: Owner, host: WorkspaceTurnHost, command: Command) {
  const { env, stores } = owner;
  const { runId, installationId } = command;
  if (!owner.ownerCurrent() || installationScopeOf(env)?.installationId !== installationId ||
      InstallationBindingLogic.read(stores.config.db)?.installationId !== installationId) return false;
  const ports = host.invocation?.({ env, stores, runId, installationId });
  if (!ports || !owner.ownerCurrent()) return false;
  return claimWorkspaceInvocation({
    ...owner, read: host.read, open: ports.open.bind(ports), ...(ports.slack && { slack: ports.slack }),
  }, command);
}
