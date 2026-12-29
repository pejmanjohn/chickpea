import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { configureInstallationAdmission, resetInstallationAdmissionForTests } from '../../src/config/installation-admission.ts';
import { wholeTurnOwner, wholeTurnAuthority, type WholeTurnGrant } from '../../src/slack/whole-turn-admission.ts';
import {
  createWholeTurnDriver, wholeTurnHost, wholeTurnTarget, type WholeTurnInput, type WholeTurnJournal, type WholeTurnRunner,
} from '../../src/slack/whole-turn-driver.ts';
import { prepareSlackShadowAdmission } from '../../src/slack/work-admission.ts';
import { slackConversationKey } from '../../src/slack/thread-key.ts';
import { opaqueId } from '../../src/work/opaque-id.ts';
import type { RunExecutionId } from '../../src/work/types.ts';
import { hostedOwner, transportEnv } from '../fixtures/hosted-claude.ts';
import { turnJob } from '../fixtures/state-db/maintenance.ts';

const model = 'google/gemini-4-neon';

export async function setup(t: TestContext) {
  const job = turnJob('turn_owned', 'ledger');
  const { turn, assignment } = job;
  const { stores, env } = await hostedOwner(t, transportEnv('fixture_a'), turn.workspaceId, false);
  const { identity, config } = stores;
  const owner = identity.resolveSlackIdentity(turn.workspaceId, 'U12345678')!;
  const { membership } = owner;
  turn.actorMembershipId = membership.id;
  turn.userId = owner.user.slackUserId;
  turn.channelId = assignment.channelId = 'D12345678';
  turn.channelType = 'im';
  turn.source = 'dm_message';
  turn.contextMode = 'dm_history';
  turn.speaker = { kind: 'chickpea_as_agent' };
  assignment.effort = 'low';
  assignment.model = model;
  assignment.runtimeContract = 'chickpea-v1';
  config.createAgent({
    id: assignment.agentId, name: 'Reader', instructions: 'Read.', enabled: true, lifecycle: 'active',
    creatorMembershipId: membership.id, skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  assignment.agent = config.getAgent(assignment.agentId);
  config.ensureWorkspaceInstallation({
    workspaceId: turn.workspaceId, transportMode: 'gateway', gatewayBindingId: 'synthetic',
    defaultAgentId: assignment.agentId, teamId: turn.workspaceId, appId: 'A12345678', botUserId: 'UBOT',
  });
  config.updateWorkspaceInstallation(turn.workspaceId, { health: 'healthy' });
  assignment.ownerIncarnation = config.putAgentThreadRoute({
    workspaceId: turn.workspaceId, channelId: turn.channelId, threadTs: turn.threadTs,
    agentId: assignment.agentId, agentGeneration: assignment.agent.configurationGeneration!,
  }).ownerIncarnation;
  const suspend = () => identity.setMembershipAccessOverlay({
    membershipId: membership.id, organizationId: membership.organizationId, accessStatus: 'suspended',
  });
  return { job, stores, env, membership, suspend };
}

export async function admitted(t: TestContext, apiRoute = false) {
  const { job, stores, env, suspend } = await setup(t);
  const flags = { installed: true, now: Date.now(), grant: true, grantDelay: 0, starts: 0, observations: 0, answer: 'Synthetic reply' };
  resetInstallationAdmissionForTests({ now: () => flags.now });
  configureInstallationAdmission(async () => flags.installed ? 'admitted' : 'refused');
  t.after(() => resetInstallationAdmissionForTests());
  const owner = wholeTurnOwner(stores, env, job);
  assert(owner);
  const { work, turnJobs } = stores;
  const now = flags.now;
  const { run } = work.admitShadowRun(prepareSlackShadowAdmission({
    turn: job.turn, assignment: job.assignment, sourceVisibility: 'private', admittedAt: now, executionAuthority: 'ledger',
  }));
  job.runId = run.id;
  assert(turnJobs.enqueue(job));
  const claim = work.claimNextInteractiveRun({
    ownerId: 'pilot_owner', authorityEpoch: 1, claimedAt: now, leaseDurationMs: 120_000,
  });
  assert(claim);
  const message = 'Prepared private question';
  work.prepareRunInput({ runId: run.id, preparedAt: now, body: message, sensitivity: 'private' });
  const executionId = opaqueId('execution', run.id) as RunExecutionId;
  work.createRunExecution({
    id: executionId, runId: run.id, attemptNumber: 1, fencingToken: claim.fencingToken,
    agentName: 'slack-thread', executorKind: 'agent', canonicalModel: model, startedAt: now,
  });
  work.recordRunExecutionRoute({ executionId, recordedAt: now,
    ...(apiRoute ? { providerAuthRoute: 'openai_api_key' as const } : {}),
  });
  const input: WholeTurnInput = {
    turnId: job.id, conversationKey: slackConversationKey(job.turn), message, requestedModel: 'gemini-4-neon',
    route: {
      ...owner, version: 1, executor: 'antigravity-acp', surface: 'direct_message', payer: 'member-subscription',
      profileRef: 'profile', profileGeneration: 'current', runnerId: 'runner', policyRevision: '1', catalogRevision: '1',
      model: 'gemini-4-neon', effort: 'low',
    },
    execution: { runId: run.id, executionId, fence: claim.fencingToken },
  };
  const target = wholeTurnTarget(input);
  const grant: WholeTurnGrant = { route: structuredClone(input.route), admitted: target, expiresAt: now + 60_000 };
  const { db } = stores.config;
  db.exec('CREATE TABLE pilot_reservations (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  function saved(key: string) {
    const row = db.get('SELECT body FROM pilot_reservations WHERE id = ?', key);
    return row && JSON.parse(String(row.body));
  }
  const { current, claim: claimLaunch } = wholeTurnAuthority(stores, env, {
    runId: run.id, executionId, leaseOwner: claim.leaseOwner, grant: async key => {
      flags.now += flags.grantDelay;
      return flags.grant && key === target.key ? grant : undefined;
    },
    reserved: candidate => {
      assert.deepEqual(candidate, target);
      return saved(candidate.key)?.checkpoint.kind === 'uncertain';
    },
  }, () => flags.now);
  const journal: WholeTurnJournal = {
    async edit(key, apply) {
      return db.transaction(() => {
        assert.deepEqual(key, { ...target, fence: key.fence });
        assert.equal(work.getRun(run.id)?.fencingToken, key.fence);
        const { result, entry } = apply(saved(key.key));
        if (entry) db.run('INSERT OR REPLACE INTO pilot_reservations VALUES (?, ?)', key.key, JSON.stringify(entry));
        return result;
      });
    },
  };
  const runner: WholeTurnRunner = {
    async start(candidate, message) {
      assert(await claimLaunch(candidate, message));
      const { key, digest, runnerId, profileGeneration } = candidate;
      flags.starts++;
      return { key, digest, runnerId, profileGeneration, receiptId: 'receipt' };
    },
    async observe() {
      flags.observations++;
      return { text: flags.answer, returnedModel: null, usage: null };
    },
    async lookup() { return undefined; },
    async stop() {},
  };
  const execute = () => createWholeTurnDriver(wholeTurnHost(journal, current), runner).execute(input);
  return { input, execute, flags, current, target, grant, stores, runner, suspend, executionId, job,
    saved, claimLaunch, host: wholeTurnHost(journal, current), env,
  };
}
