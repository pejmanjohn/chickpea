import { isDeepStrictEqual as same } from 'node:util';
import { installationScopeOf } from '../config/installation-scope.ts';
import { subscriptionFundingCurrent } from '../config/platform-funding.ts';
import { outsideTurnReads } from '../config/turn-reads.ts';
import { InstallationBindingLogic } from '../identity/installation-binding.ts';
import type { ApprovedReadCatalog } from '../sandbox/antigravity/read-catalog.ts';
import { shadowRunExecutionId } from '../work/lifecycle.ts';
import { READ_SLACK_FILE_TOOL_NAME } from './thread-files.ts';
import { inspectWorkspaceInvocation, prepareWorkspaceInvocation } from './workspace-invocation.ts';
import { workspaceSlackReaders, type WorkspaceReadPolicy } from './workspace-turn-readers.ts';
import type { WorkspaceReadContext } from './workspace-turn-runtime.ts';
import { workspaceWebAccess, type WorkspaceTurnRecovery } from './workspace-turn-usage.ts';

type Request = Pick<WorkspaceTurnRecovery, 'stores' | 'env' | 'read' | 'runId' | 'slack'> & {
  turnId: string;
  /** The trusted installation and registration that own this request. */
  ownerCurrent(): boolean;
};

async function prepare(request: Request) {
  const { stores, env, runId, turnId, slack } = request;
  const db = stores.config.db;
  const installation = stores.installationBinding.get();
  if (!installation || installation.installationId !== installationScopeOf(env)?.installationId || !turnId) return;
  const bound = () => request.ownerCurrent() === true && same(installation, InstallationBindingLogic.read(db));
  const subject = { runId, executionId: shadowRunExecutionId(runId, 1) };
  const prepared = await prepareWorkspaceInvocation(request, subject, bound, turnId);
  if (!prepared) return;
  const { original, plan: preparedTurn, web } = prepared;
  const { turn, assignment } = structuredClone(original.job);
  const execution = Object.freeze({ ...subject, fence: original.attempt.fencingToken });
  const projection = structuredClone(preparedTurn.plan);

  // Work changes only the invocation status, run timestamp and audit in
  // its atomic claim. The shared inspection checks that audit for each phase.
  function unchanged(phase: 'ready' | 'invoked' | 'either') {
    return db.transaction(() => {
      if (!bound() || !same(turn, original.job.turn) || !same(assignment, original.job.assignment) ||
          !same(projection, preparedTurn.plan)) return false;
      const live = inspectWorkspaceInvocation({ stores, env }, subject, web, Date.now(), phase);
      if (!live) return false;
      if (live.attempt.modelInvocationStatus === 'ready') return same(live, original);
      return same(live, {
        ...original, run: { ...original.run, updatedAt: live.run.updatedAt },
        attempt: { ...original.attempt, modelInvocationStatus: 'invoked' },
      });
    });
  }

  function check(phase: 'ready' | 'invoked' | 'either') {
    return outsideTurnReads(async () => {
      try {
        if (!unchanged(phase) || !await preparedTurn.current() || !bound()) return false;
        if (web) {
          const latest = await workspaceWebAccess(stores, web.chat, web.chat.runnerWorkspaceSubject(runId), slack);
          if (!latest || !same(latest.subject, web.subject) || !same(latest.authority, web.authority)) return false;
        }
        return subscriptionFundingCurrent(env) && unchanged(phase);
      } catch { return false; }
    });
  }

  if (!await check('ready')) return;
  const context: WorkspaceReadContext = {
    env, turnId, execution, turn, assignment, plan: projection, route: preparedTurn.route, current: () => check('either'),
  };
  return {
    ...context,
    invoked: () => check('invoked'),
    // Use the installation's checked declarations before claiming. The host
    // still verifies the original launch, including tool-free eligibility.
    messageFor(tools: ApprovedReadCatalog['tools']) {
      if (turn.attachments?.length || turn.attachmentIntake ||
          !Array.isArray(tools) || tools.some(tool => tool.name === READ_SLACK_FILE_TOOL_NAME) ||
          !subscriptionFundingCurrent(env) || !outsideTurnReads(() => unchanged('ready'))) {
        throw new Error('Workspace read unavailable');
      }
      return preparedTurn.input({ message: original.message, turnId, execution }, { tools }).message;
    },
    slackReaders(policy: WorkspaceReadPolicy) {
      if (!!web !== (policy.webChatThreadOnly === true)) throw new Error('Workspace read unavailable');
      return workspaceSlackReaders(context, policy);
    },
  };
}

/** Installation-local preparation for the original pending turn. No claim
 * or dispatch. The host must still require its live paid writer, original
 * receipt and deadline alongside invoked() for every exchange. */
export function prepareWorkspaceReadContext(request: Request) {
  return outsideTurnReads(async () => {
    try { return await prepare(request); }
    catch { return undefined; }
  });
}
