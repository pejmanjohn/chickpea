import { configureInstallationAdmission, configureWorkspaceSubscriptionEnrollment, resetInstallationAdmissionForTests } from '../../src/config/installation-admission.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../../src/config/platform-funding.ts';
import { installationObjectName, installationOwnershipOf, scopeInstallationEnv } from '../../src/config/installation-scope.ts';
import { seedSubscription } from '../fixtures/workspace-subscription.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './platform-funding.ts';
import { routeAssignment } from '../../src/config/model-routing.ts';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { engineRuntimeModel } from '../../src/agents/engine-route.ts';
import { CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME } from '../../src/agents/names.ts';
import { compileRuntimePlanV2 } from '../../src/agents/runtime-plan.ts';
import { keyedSubmissionId } from '../../src/agents/turn-input.ts';
import { engineAuthorityRequest } from '../../src/config/engine-authority.ts';
import { resolveEffectiveConnectionAccounts } from '../../src/connections/runtime.ts';
import type { RoutineAgentSettlementV1 } from '../../src/routines/types.ts';
import { buildTagStateStores, localGatewayAppStores } from '../../src/state/tag-state-stores.ts';
import { enroll, workspaceEnv, unusedEngineBinding, useOfflineEngineLaneForTests } from '../fixtures/engine-binding.ts';
import { turnJob } from '../fixtures/state-db/maintenance.ts';
import { START, WORKSPACE, CHANNEL } from './agent-recipe-setup.ts';
import { scheduleKit } from './funded-schedule.ts';
import { createSlackOwner } from './slack-owner.ts';

const failure: RoutineAgentSettlementV1 = {
  schemaVersion: 1, outcome: 'failed', settledAt: START + 5, failureClass: 'tool_failed',
  publicError: 'Task failed.', toolCallCount: 0, usage: null,
};

export async function fixture(t: TestContext, receipt = true, engine: 'claude-code' | 'codex' = 'claude-code', installationId?: string) {
  const kit = await scheduleKit();
  t.after((await import('../fixtures/engine-binding.ts')).fixtureKeyring());
  const { db, actor } = kit;
  t.after(() => db.close());
  const routine = await kit.add();
  const run = await kit.manual();
  const afterEngineStop = t.mock.fn(() => state().stopPending);
  const route = { engine };
  const raw = { ...workspaceEnv, CHICKPEA_NATIVE_ENGINES: JSON.stringify([route]), ENGINE: unusedEngineBinding };
  const env = installationId ? scopeInstallationEnv({ ...raw, CHICKPEA_TENANCY: 'installation' }, { installationId }) : raw;
  const stores = buildTagStateStores(db, installationId ? env : {}, { gatewayLeaseOwner: 'fixture', afterEngineStop });
  if (installationId) {
    // Node SQLite cannot nest the hosted welcome flow's transaction.
    const { IdentityStoreLogic } = await import('../../src/identity/store.ts');
    stores.identity = new IdentityStoreLogic(db, { installation: () => stores.installationBinding.get()! });
  }
  const ports = localGatewayAppStores(stores);
  const { routines, turnJobs, config } = stores;
  const job = turnJob(run.id);
  const { turn, assignment } = job;
  const organizationId = installationId ? 'org_' + installationId : 'org_oss';
  if (installationId) {
    stores.installationBinding.bind({ organizationId, installationId });
    configureInstallationAdmission(async () => 'admitted');
    configureWorkspaceSubscriptionEnrollment(async () => true);
    configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
      admit: async () => assert.fail(), charge: async () => assert.fail() });
    t.after(() => { resetInstallationAdmissionForTests(); resetPlatformFundingForTests(); });
  }
  const owner = await createSlackOwner(ports.identity, { organizationId, teamId: WORKSPACE, userId: turn.userId });
  const payer = owner.membership.id;
  Object.assign(turn, { workspaceId: WORKSPACE, channelId: CHANNEL, actorMembershipId: payer });
  const agentId = 'agent_engine';
  const model = engine === 'codex' ? 'openai/gpt-6.1-terra' : 'anthropic/claude-sonnet-4-6';
  config.createAgent({ id: agentId, name: 'Reader', instructions: 'Read.', enabled: true,
    creatorMembershipId: payer, lifecycle: 'active', model, skills: [], mcpServers: [], apiConnections: [], repositories: [] });
  useOfflineEngineLaneForTests(env);
  t.after(() => useOfflineEngineLaneForTests(undefined));
  if (installationId) {
    config.putAgentChannelGrant({ agentId, workspaceId: WORKSPACE, channelId: CHANNEL, status: 'active',
      channelLabel: 'fixture', createdByMembershipId: payer });
    await seedSubscription(db, engine === 'codex' ? 'openai' : 'anthropic', undefined, env);
  } else await enroll(ports.config, agentId, model, engine);
  const account = config.putConnectionAccount({
    id: 'connection_orders', providerId: 'orders-mcp', label: 'Orders', workspaceId: WORKSPACE,
    ownerKind: 'team', createdByMembershipId: payer, secretRefId: 'secret_orders', lifecycle: 'ready',
    policy: { kind: 'mcp', url: 'https://203.0.114.10/mcp', transport: 'streamable-http', authMode: 'none',
      headerNames: [], discoveredTools: [{ name: 'lookup' }], allowedTools: ['lookup'], toolPolicies: { lookup: { effect: 'read' } } },
  }, 0);
  config.putAgentConnectionBinding({ agentId, connectionAccountId: account.id, providerId: account.providerId,
    allowedCapabilities: [], enabled: true });
  const agent = config.getAgent(agentId);
  Object.assign(assignment, { workspaceId: WORKSPACE, channelId: CHANNEL, agent, agentId, model });
  const plan = compileRuntimePlanV2({ turn, assignment: await routeAssignment(assignment, ports.config, env, 'occurrence'),
    ...(installationId ? { installation: installationOwnershipOf(env)! } : {}), instructions: agent.instructions, memoryEpoch: 1,
    ...engineRuntimeModel(route, model), effectiveConnections: await resolveEffectiveConnectionAccounts({
      config: ports.config, workspaceId: WORKSPACE, actorMembershipId: payer, agentId,
    }) });
  let slackInstance = 'unused';
  if (!installationId) {
    turnJobs.enqueue(job);
    slackInstance = turnJobs.freezeRuntimePlan(job.id, plan).instanceId;
    turnJobs.prepareFlueDispatch(job.id, 'Fixture', { generation: job.id });
  }
  const slack = engineAuthorityRequest({ instanceId: slackInstance, submissionId: 'submission', turnJobId: job.id }, plan, payer);

  // Simulate a future writer on the ordinary fixture without enabling funded admission.
  db.run("UPDATE config_agent_schedule_references SET agent_id = ?, runs_as_membership_id = ?, authority_receipt_id = 'receipt' WHERE schedule_id = ?",
    agentId, payer, routine.id);
  const marker = { v: 2, agentId, runsAsMembershipId: payer, requesterMembershipId: payer };
  db.run('UPDATE routine_runs SET engine_run_json = ? WHERE id = ?', JSON.stringify(marker), run.id);
  const state = () => JSON.parse(String(db.get('SELECT engine_run_json FROM routine_runs WHERE id = ?', run.id)!.engine_run_json));
  const occurrenceId = run.id;
  const { attempt, attemptId } = routines.startAdmissionAttempt({
    occurrenceId, owner: 'test', invokeStartedAt: START, leaseUntil: START + 1000,
  });
  const instanceId = installationObjectName(env, 'instance_test');
  const submissionId = await keyedSubmissionId(CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME, instanceId, attemptId);
  const subject = { kind: 'occurrence' as const, v: 1 as const, occurrenceId, attemptId, instanceId, submissionId };
  const prepare = () => routines.prepareAgentDispatch({
    occurrenceId, attempt, startedAt: START, resolvedAccessHash: 'a'.repeat(64), resolvedAgentId: agentId,
    resolvedAuthorityReceiptId: 'receipt', resolvedRunsAsMembershipId: payer, model, traceId: occurrenceId,
    envelope: { schemaVersion: 2, attemptId, instanceId, idempotencyKey: attemptId,
      initialData: { runtimePlan: plan, requestedModel: model },
      message: { kind: 'signal', type: 'schedule', body: 'Read.', attributes: {
        routineId: routine.id, occurrenceId, workspaceId: WORKSPACE, conversationId: CHANNEL, destinationKind: 'channel',
        ownerAgentId: agentId, ownerMembershipId: payer, threadTs: '', triggerSource: 'run_now', scheduledFor: String(START),
      } } },
  }, true);
  assert.equal(prepare(), 'started');
  const attach = () => routines.recordAgentReceipt({ occurrenceId, attempt, at: START + 1,
    receipt: { submissionId, acceptedAt: new Date(START).toISOString() } });
  if (receipt) attach();
  const settle = () => routines.recordAgentSettlement({ occurrenceId, settlement: failure });
  const control = (action: 'pause' | 'disable' | 'resume', expectedVersion = 1) => routines.execute({
    kind: 'control', input: { ...actor, action, expectedVersion, routineId: routine.id, idempotencyKey: 'old:' + action },
  });
  return { ...kit, stores, env, afterEngineStop, subject, slack, prepare, attach, settle, control, marker, state, payer, account, agent, plan };
}
