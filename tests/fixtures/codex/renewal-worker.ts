import { configureInstallationAdmission, configureWorkspaceSubscriptionEnrollment } from '../../../src/config/installation-admission.ts';
import { installationOwnershipOf, scopeInstallationEnv } from '../../../src/config/installation-scope.ts';
import { configurePlatformFunding, type PlatformFundingPort } from '../../../src/config/platform-funding.ts';
import { slackTurnSubmissionId } from '../../../src/agents/turn-input.ts';
import { slackAgentThreadKey } from '../../../src/slack/thread-key.ts';
import { routeAssignment } from '../../../src/config/model-routing.ts';
import { DurableObject, type DurableObjectState } from 'cloudflare:workers';
import { engineRuntimeModel } from '../../../src/agents/engine-route.ts';
import { compileRuntimePlanV2 } from '../../../src/agents/runtime-plan.ts';
import { seedSubscription, workspaceEnv } from '../workspace-subscription.ts';
import { credential, setting, type Connection } from '../../../src/config/workspace-connection-record.ts';
import { digest } from '../../../src/config/codex-record.ts';
import { engineAuthorityRequest, prepareHostedFreeze, type EngineAuthorityRequest } from '../../../src/config/engine-authority.ts';
import { authorizeEngineSource } from '../../../src/config/engine-source.ts';
import { DoSqlStateDb } from '../../../src/state/do-state-db.ts';
import { buildTagStateStores, localGatewayAppStores } from '../../../src/state/tag-state-stores.ts';
import { createSlackOwner } from '../../helpers/slack-owner.ts';
import { enroll, unusedEngineBinding } from '../engine-binding.ts';
import { turnJob } from '../state-db/maintenance.ts';

const agentId = 'agent_fixture';
const model = 'openai/gpt-6.1-terra';
const route = (_ownerMembershipId: string) => ({ engine: 'codex' as const });
function bindings(owner: string) {
  return {
    ENGINE: unusedEngineBinding, CHICKPEA_NATIVE_ENGINES: JSON.stringify([route(owner)]),
    ...workspaceEnv,
  };
}

const installationId = 'fixture_hosted';
export class RenewalStore extends DurableObject<{ ISSUER_PORT: number; HOSTED: boolean }> {
  private platform = this.env.HOSTED ? scopeInstallationEnv({ ...workspaceEnv, ENGINE: unusedEngineBinding,
    CHICKPEA_TENANCY: 'installation' }, { installationId }) : undefined;
  private stores = buildTagStateStores(new DoSqlStateDb(this.ctx.storage), this.platform ?? {}, { gatewayLeaseOwner: 'fixture' });
  private starts = 0;

  async seed() {
    const { config, settings, turnJobs } = this.stores;
    const ports = localGatewayAppStores(this.stores);
    const job = turnJob('turn_fixture');
    const { turn, assignment } = job;
    const organizationId = 'fixture_org';
    if (this.platform) {
      this.stores.installationBinding.bind({ organizationId, installationId });
      configureInstallationAdmission(async () => 'admitted');
      configureWorkspaceSubscriptionEnrollment(async (_, provider) => provider === 'openai');
      configurePlatformFunding({ funding: async () => 'customer' } as unknown as PlatformFundingPort);
    }
    const { membership } = await createSlackOwner(ports.identity, { teamId: turn.workspaceId, userId: turn.userId,
      ...(this.platform && { organizationId }) });
    const owner = membership.id;
    await seedSubscription(config.db, 'openai', 600_000, this.platform);
    config.createAgent({ id: agentId, name: 'Fixture', instructions: 'Read.', enabled: true,
      creatorMembershipId: owner, lifecycle: 'active', model, skills: [], mcpServers: [], apiConnections: [], repositories: [] });
    await enroll(ports.config, agentId, model, 'codex');
    const agent = config.getAgent(agentId);
    Object.assign(turn, { actorMembershipId: owner });
    Object.assign(assignment, { agent, agentId, model });
    const routed = await routeAssignment(assignment, ports.config, this.platform ?? bindings(owner), turn);
    const plan = compileRuntimePlanV2({ turn, assignment: routed, instructions: agent.instructions, memoryEpoch: 1,
      ...(this.platform && { installation: installationOwnershipOf(this.platform)! }), ...engineRuntimeModel(route(owner), model) });
    turnJobs.enqueue(this.platform ? { ...job, assignment: routed } : job);
    if (this.platform) {
      turnJobs.assignRunner(job.id);
      turnJobs.confirmRunner(job.id);
    }
    const verify = this.platform && await prepareHostedFreeze(this.stores, this.platform, 'openai');
    const { instanceId } = turnJobs.freezeRuntimePlan(job.id, plan, verify);
    turnJobs.prepareFlueDispatch(job.id, 'Fixture', { generation: job.id, ...(this.platform && {
      executor: 'runner', runnerKey: turnJobs.runnerThreadKey(job.id, slackAgentThreadKey)! }) });
    const submissionId = this.platform ? await slackTurnSubmissionId(instanceId, job.id) : 'submission';
    const subject = engineAuthorityRequest({ instanceId, submissionId, turnJobId: job.id }, plan, owner);
    if (this.platform) Object.assign(subject, { kind: 'slack_turn',
      hosted: { v: 1, phase: 'permit', harnessRevision: plan.harnessRevision } });
    settings.setSetting('fixture.subject', JSON.stringify(subject));
    // Capture committed revisions even if a second write supersedes the first
    // before any of the callers can read it. Rollbacks discard their observations.
    config.db.exec('CREATE TABLE fixture_revisions (revision TEXT)');
    for (const event of ['INSERT', 'UPDATE']) {
      config.db.exec(`CREATE TRIGGER fixture_${event} AFTER ${event} ON app_encrypted_credential_revisions
        BEGIN INSERT INTO fixture_revisions VALUES (NEW.revision); END`);
    }
    return this.read();
  }

  private subject(): EngineAuthorityRequest {
    return JSON.parse(this.stores.settings.getSetting('fixture.subject')!);
  }

  async read() {
    const { settings } = this.stores;
    const active = (JSON.parse(settings.getSetting(setting('openai'))!) as Connection).subscription!;
    const access = credential('openai', 'access'), refresh = credential('openai', 'refresh');
    const row = (key: string) => {
      const { revision, envelope } = settings.getEncryptedCredentialRevision(key)!;
      return { revision, seal: digest(envelope.ciphertext) };
    };
    const revisions = this.stores.config.db.all('SELECT DISTINCT revision FROM fixture_revisions').map(row => row.revision);
    return { active, revisions, access: row(access), refresh: row(refresh), starts: this.starts };
  }

  async start(held: boolean, bound: number) {
    const subject = this.subject();
    const env = this.platform ?? bindings(subject.actorMembershipId!);
    const state = this.ctx as DurableObjectState & { waitUntil(task: Promise<void>): void };
    const began = Date.now();
    this.starts++;
    const result = await authorizeEngineSource(this.stores, env, this.platform ? subject : { ...subject, claimBy: began + bound }, true, {
      fetch: (_, init) => fetch('http://127.0.0.1:' + this.env.ISSUER_PORT + '/token', init),
      ...(held && { waitUntil: (task: Promise<void>) => state.waitUntil(task) }),
    });
    const decision = typeof result === 'string' ? result : result.kind;
    const revision = typeof result === 'object' && result.kind === 'workspace' ? result.source.revision : null;
    return { began, elapsed: Date.now() - began, decision, revision };
  }
}

export default {
  async fetch(request: Request, env: { STORE: { getByName(name: string): RenewalStore } }) {
    const url = new URL(request.url);
    if (url.pathname === '/') return new Response('ready');
    const store = env.STORE.getByName(url.searchParams.get('id')!);
    if (url.pathname === '/seed') return Response.json(await store.seed());
    if (url.pathname === '/read') return Response.json(await store.read());
    // '/drop' is '/abort' without the state object's waitUntil.
    const dropped = url.pathname === '/drop';
    const result = await store.start(url.pathname !== '/plain' && !dropped, url.pathname === '/join' ? 15_000 : 3_000);
    if (url.pathname === '/abort' || dropped) {
      // Expose the completed RPC but leave the HTTP response open for a real client abort.
      let timer: ReturnType<typeof setTimeout>;
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1]));
          timer = setTimeout(() => controller.close(), 10_000);
        },
        cancel() { clearTimeout(timer); },
      }), { headers: { 'x-start': JSON.stringify(result) } });
    }
    return Response.json(result);
  },
};
