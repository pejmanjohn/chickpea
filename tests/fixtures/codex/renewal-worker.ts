import { DurableObject, type DurableObjectState } from 'cloudflare:workers';
import { engineRuntimeModel } from '../../../src/agents/engine-route.ts';
import { compileRuntimePlanV2 } from '../../../src/agents/runtime-plan.ts';
import { bindTurnPayerEnv } from '../../../src/config/agent-funding-read.ts';
import { replaceCodexPair, saveCodexControl } from '../../../src/config/codex-connection.ts';
import { digest, parse } from '../../../src/config/codex-record.ts';
import { engineAuthorityRequest, type EngineAuthorityRequest } from '../../../src/config/engine-authority.ts';
import { CODEX_STATE_PREFIX, codexKeys } from '../../../src/config/engine-credential-keys.ts';
import { authorizeEngineSource } from '../../../src/config/engine-source.ts';
import { GATEWAY_DEPLOYMENT_IDENTITY_SETTING } from '../../../src/slack/gateway/identity.ts';
import { encodeCredentialKey, encryptSlackSecretEnvelope } from '../../../src/slack/secret-envelope.ts';
import { DoSqlStateDb } from '../../../src/state/do-state-db.ts';
import { buildTagStateStores, localGatewayAppStores } from '../../../src/state/tag-state-stores.ts';
import { createSlackOwner } from '../../helpers/slack-owner.ts';
import { enroll, unusedEngineBinding } from '../engine-binding.ts';
import { turnJob } from '../state-db/maintenance.ts';

const agentId = 'agent_fixture';
const model = 'openai/gpt-6.1-terra';
const keyId = 'engine_fixture';
// The synthetic key must survive a hard restart of the isolate.
const key = encodeCredentialKey(new Uint8Array(32).fill(7));
const route = (ownerMembershipId: string) => ({ ownerMembershipId, agentId, engine: 'codex' as const });
function bindings(owner: string) {
  return {
    ENGINE: unusedEngineBinding, CHICKPEA_NATIVE_ENGINES: JSON.stringify([route(owner)]),
    CHICKPEA_ENGINE_MEMBER_KEY_ID: keyId, CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: keyId,
    CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE: key,
  };
}

export class RenewalStore extends DurableObject<{ ISSUER_PORT: number }> {
  private stores = buildTagStateStores(new DoSqlStateDb(this.ctx.storage), {}, { gatewayLeaseOwner: 'fixture' });
  private starts = 0;

  async seed() {
    const { config, settings, turnJobs } = this.stores;
    const ports = localGatewayAppStores(this.stores);
    const job = turnJob('turn_fixture');
    const { turn, assignment } = job;
    const { membership } = await createSlackOwner(ports.identity, { teamId: turn.workspaceId, userId: turn.userId });
    const owner = membership.id;
    const installationId = 'deployment_' + 'x'.repeat(32);
    const active = { generation: crypto.randomUUID(), revision: crypto.randomUUID(), expiresAt: Date.now() + 600_000 };
    const seal = (appId: string, fields: Record<string, string>) => encryptSlackSecretEnvelope(
      { currentKeyId: keyId, keys: { [keyId]: key } }, {
        purpose: 'engine_subscription', identityClass: 'workspace_installation', identityId: installationId,
        teamId: owner, deploymentId: active.generation, revision: active.revision, appId,
      }, { ...fields, accountId: 'fabricated_account', expiresAt: String(active.expiresAt) });
    const access = await seal('codex', { accessToken: 'fabricated_access' });
    const refresh = await seal('codex-refresh', { refreshToken: 'fabricated_refresh' });
    config.db.transaction(() => {
      settings.setSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING, JSON.stringify({ version: 1, deploymentId: installationId }));
      replaceCodexPair(settings, owner, null, active, access, refresh);
      saveCodexControl(settings, owner, { version: 1, active });
    });

    bindTurnPayerEnv(() => bindings(owner));
    config.createAgent({ id: agentId, name: 'Fixture', instructions: 'Read.', enabled: true,
      creatorMembershipId: owner, lifecycle: 'active', model, skills: [], mcpServers: [], apiConnections: [], repositories: [] });
    await enroll(ports.config, agentId, model, 'codex');
    const agent = config.getAgent(agentId);
    Object.assign(turn, { actorMembershipId: owner });
    Object.assign(assignment, { agent, agentId, model });
    const plan = compileRuntimePlanV2({ turn, assignment, instructions: agent.instructions, memoryEpoch: 1,
      ...engineRuntimeModel(route(owner), model) });
    turnJobs.enqueue(job);
    const { instanceId } = turnJobs.freezeRuntimePlan(job.id, plan);
    turnJobs.prepareFlueDispatch(job.id, 'Fixture', { generation: job.id });
    const subject = engineAuthorityRequest({ instanceId, submissionId: 'submission', turnJobId: job.id }, plan, owner);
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
    const owner = this.subject().actorMembershipId;
    const active = parse(settings.getSetting(CODEX_STATE_PREFIX + owner))!.active!;
    const [access, refresh] = codexKeys(owner);
    const row = (key: string) => {
      const { revision, envelope } = settings.getEncryptedCredentialRevision(key)!;
      return { revision, seal: digest(envelope.ciphertext) };
    };
    const revisions = this.stores.config.db.all('SELECT DISTINCT revision FROM fixture_revisions').map(row => row.revision);
    return { active, revisions, access: row(access), refresh: row(refresh), starts: this.starts };
  }

  async start(held: boolean, bound: number) {
    const subject = this.subject();
    const env = bindings(subject.actorMembershipId);
    bindTurnPayerEnv(() => env);
    const state = this.ctx as DurableObjectState & { waitUntil(task: Promise<void>): void };
    const began = Date.now();
    this.starts++;
    const result = await authorizeEngineSource(this.stores, env, { ...subject, claimBy: began + bound }, true, {
      fetch: (_, init) => fetch('http://127.0.0.1:' + this.env.ISSUER_PORT + '/token', init),
      ...(held && { waitUntil: (task: Promise<void>) => state.waitUntil(task) }),
    });
    const decision = typeof result === 'string' ? result : result.kind;
    const revision = typeof result === 'object' && result.kind === 'member' ? result.member.revision : null;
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
