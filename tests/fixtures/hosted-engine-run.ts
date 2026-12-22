import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import type { TestContext } from 'node:test';
import { fauxAssistantMessage, normalizeContext, type Message } from '@earendil-works/pi-ai';
import { lookupAttemptModelAccess } from '../../src/agents/model-access-lookup.ts';
import { nativeEngineInterceptor } from '../../src/agents/native-engine-gate.ts';
import type { RuntimePlanV2 } from '../../src/agents/runtime-plan.ts';
import { createSlackTurnInput, serializeSlackTurnInput, useAgentObjectStorageForTests, writeStagedTurnInput } from '../../src/agents/turn-input.ts';
import type { EngineAuthorityRequest } from '../../src/config/engine-authority.ts';
import { engineAuthorityReply, rejectEngineCredential } from '../../src/config/engine-source.ts';
import { requireInstallationScope } from '../../src/config/installation-scope.ts';
import { configureModelRequestRecorder, createModelAccessInterceptor, modelAccessRequest, resetModelAccessForTests,
  withModelRequestPurpose } from '../../src/config/model-access.ts';
import { registeredPiProvider } from '../../src/config/pi-provider-registry.ts';
import { runFeeInterceptor } from '../../src/config/run-fee-interceptor.ts';
import type { PlatformEnv } from '../../src/config/state-backend.ts';
import { serializeCurrentRequestEnvelope } from '../../src/memory/tool-policy.ts';
import { engineSandboxId } from '../../src/sandbox/native/engine-config.ts';
import type { EngineLinkCall } from '../../src/sandbox/native/engine-contract.ts';
import { engineOutbound } from '../../src/sandbox/native/engine-outbound.ts';
import type { TagStateStores } from '../../src/state/tag-state-stores.ts';
import { createWorkModelInvocationInterceptor } from '../../src/work/model-invocation.ts';
import { sqlStorage } from '../helpers/agent-object-sql.ts';
import { inputSchema } from './codex/request.ts';
import { setup } from './engine-container.ts';
import { EngineMemory } from './engine-storage.ts';
import { transport } from './workspace-source.ts';

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== 'cloudflare:workers') return next(specifier, context);
    const source = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' +
      'export class WorkerEntrypoint extends DurableObject {}';
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  },
});
const { NativeEngine, EngineOwner } = await import('../../src/sandbox/native/engine-worker.ts').finally(() => hooks.deregister());
const messagesRequest = JSON.parse(readFileSync(new URL('./claude-code/h0-messages-request.json', import.meta.url), 'utf8'));
const id = (name: string) => ({ name, toString: () => createHash('sha256').update(name).digest('hex') });
const operation = { type: 'agent', operationKind: 'prompt', operationId: 'op' } as const;

export function linkedRunner(t: TestContext, f: {
  session?: boolean; failure?: () => Promise<Response>; fromSlack?: boolean; env: PlatformEnv; stores: TagStateStores; request: EngineAuthorityRequest; plan: RuntimePlanV2;
}, limits?: string) {
  const { instanceId, submissionId, turnJobId } = f.request;
  const installationId = requireInstallationScope(f.env)!.installationId;
  const target = engineSandboxId(turnJobId, installationId);
  const context = { instanceId, submissionId, agentName: 'chickpea-slack-v2' };
  // In the limits case the scripted model repeats the capability sentence it received.
  const runtime = setup(t, f.failure || limits ? async () => ({
    async execute(turn, permit) {
      await permit();
      if (!limits) throw new Error('Model request failed.');
      assert.ok(turn.instructions.includes(limits));
      return limits.split(' Say so')[0]!;
    },
    async stop() { return true; },
    async erase() {},
  }) : undefined);
  const { container } = runtime;
  const tasks: Promise<unknown>[] = [];
  const waitUntil = (task: Promise<unknown>) => { tasks.push(task); };
  const settle = async () => { while (tasks.length) await Promise.all(tasks.splice(0)); };
  const phases: string[] = [], commands: string[] = [], records: string[] = [];
  const sends: boolean[] = [];
  let carriedHistory = false;
  container.state.history = true;
  const outbound = engineOutbound({ now: Date.now, async fetch(input, init) {
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    sends.push(headers.get('authorization') === 'Bearer sk-ant-oat01-' + 'synthetic'.repeat(5));
    if (f.failure) return f.failure();
    const events = [{ type: 'message_start', message: { id: 'msg', usage: { input_tokens: 4 } } },
      { type: 'message_delta', usage: { output_tokens: 1 } }];
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  } });
  const seats = new EngineMemory();
  let owner: InstanceType<typeof EngineOwner>;
  let engine: InstanceType<typeof NativeEngine>;
  const companion = { ...transport, CHICKPEA_TENANCY: 'installation', CHICKPEA_NATIVE_ENGINES: '[{"engine":"claude-code"}]',
    CHICKPEA_ENGINE_UNTIL: String(runtime.deps.until), CHICKPEA_ENGINE_OWNER_CAP: '2',
    ENGINE_OWNER: { idFromName: id, getByName: (name: string) => owner ??= new EngineOwner({
      id: id(name), storage: seats, waitUntil, blockConcurrencyWhile: (work: () => unknown) => work(),
    } as never, companion as never) },
    ENGINE: { idFromName: id, idFromString: String, get: () => engine },
  };
  const wake = () => engine = new NativeEngine({
    id: id(target), storage: runtime.storage, container: container.api, waitUntil,
    blockConcurrencyWhile: (work: () => Promise<void>) => waitUntil(work()),
    exports: { EngineOutbound: ({ props }: { props: unknown }) => ({ props, fetch: (r: Request) => outbound(r, companion, props) }) },
  } as never, companion as never);
  wake();
  const spend = () => outbound(new Request('https://api.anthropic.com' + messagesRequest.url, {
    method: 'POST', headers: { ...messagesRequest.headers, authorization: 'Bearer ' + container.launches[0]!.placeholder },
    body: JSON.stringify({ ...messagesRequest.body, output_config: { effort: 'medium' } }),
  }), companion, { containerId: String(id(target)), installationId, engine: 'claude-code' });
  container.state.beforeFetch = async body => {
    const wire = JSON.parse(body);
    if (wire.request?.command.kind === 'start') {
      const prior = JSON.stringify(wire.request.command.turn.history ?? []);
      carriedHistory = prior.includes('Earlier order') && prior.includes('Number 43');
    }
    if (!(wire.kind === 'claim' ? wire.firstPermit : wire.request?.command.kind === 'permit')) return;
    const response = await spend();
    if (!f.failure) assert.equal(response.status, 200);
    await response.text();
    assert.equal((await spend()).status, 520);
  };
  const links = {
    id: id(target),
    async engineLink(call: EngineLinkCall, max?: number) {
      const kind = call.op === 'exchange' ? call.request.command.kind : call.op;
      if (kind !== 'poll') commands.push(kind);
      assert.ok(call.installationId === installationId && call.deploymentId === installationId);
      if (call.op === 'claim') assert.ok(call.turn.installation === installationId && !call.replaces);
      return engine.engineLink(call, max);
    },
  };
  const rpc = {
    async engineRejected(engine: 'claude-code' | 'codex', digest: string, proof?: string) {
      return { ok: true, value: await rejectEngineCredential(f.stores, f.env, engine, digest, proof) };
    },
    async engineAuthority(request: EngineAuthorityRequest, scoped?: true) {
      phases.push(request.hosted?.phase ?? 'legacy');
      return engineAuthorityReply(fn => ({ ok: true, value: fn(f.stores) }), f.env, request, scoped, { waitUntil } as never);
    },
  };
  const env = { ...f.env, TAG_STATE: { getByName: () => rpc }, ENGINE: {
    idFromName: id, get(key: ReturnType<typeof id>) { assert.equal(key.name, target); return links; },
  } };
  const sql = sqlStorage();
  t.after(() => { useAgentObjectStorageForTests(undefined); sql.db.close(); resetModelAccessForTests(); });
  const observation = { generation: turnJobId, harnessRevision: f.plan.harnessRevision,
    workCorrelation: { runId: 'run', runExecutionId: 'execution', mode: 'observe' as const } };
  const stage = (plan = f.plan) => writeStagedTurnInput(sql, serializeSlackTurnInput(createSlackTurnInput({
    turnJobId, instanceId, submissionId, runtimePlan: plan, observation,
  })), 1);
  const stageInput = async (input: import('../../src/agents/turn-input.ts').SlackTurnInputV1) => {
    assert.ok(!input.early);
    writeStagedTurnInput(sql, serializeSlackTurnInput(input), 1);
  };
  if (!f.fromSlack) stage();
  const work = createWorkModelInvocationInterceptor({
    markInvocation: async () => {},
    resolveTarget: async () => ({ turnJobId, instanceId, submissionId, ...observation }),
  });
  const access = createModelAccessInterceptor({
    lookup: async attempt => {
      const access = await lookupAttemptModelAccess(attempt, async () => env);
      assert.ok(!Object.keys(access).includes('env'));
      return access;
    },
    installationGrants: async () => assert.fail('unexpected key'),
  });
  configureModelRequestRecorder(async row => { records.push(row.fundingSource); });
  const envelope = serializeCurrentRequestEnvelope('Order?', false, 'U12345678', '1800000000.000001', { schemaVersion: 2 });
  const user = '<slack_message type="slack.message" turnJobId="' + turnJobId +
    '" slackUserId="U12345678" messageTs="1800000000.000001">\nOrder?\n' + envelope + '\n</slack_message>';
  async function run(tool = async () => {}, prior = '') {
    const { session } = f;
    useAgentObjectStorageForTests(() => ({ env, storage: { sql } }));
    let result = '';
    // Flue wraps the submission, then the session prompt. Only the outer operation
    // carries submissionId (runtime/docs/reference/events.md, execution context).
    const inner = { instanceId, agentName: context.agentName, conversationId: 'conversation',
      harness: 'default', session: 'default', operationId: operation.operationId };
    const chain = (op: Parameters<typeof work>[0], ctx: Parameters<typeof work>[1], next: () => Promise<void>) =>
      work(op, ctx, () => access(op, ctx, () => nativeEngineInterceptor(op, ctx, next)));
    const execute = async () => {
      const provider = registeredPiProvider('claude-code')!;
      const models = provider.getModels();
      assert.deepEqual(models.map(m => m.id), [f.plan.model.split('/')[1]]);
      const model = models[0]!;
      if (!session) {
        await assert.rejects(withModelRequestPurpose('compaction', async () => modelAccessRequest('claude-code', model, {})));
        assert.throws(() => modelAccessRequest('claude-code', { ...model, id: 'foreign' }, {}));
      }
      const messages: Message[] = [
        { role: 'system', content: limits ?? 'Answer.', timestamp: 0, toolsAdded: [
          { name: 'read_slack_channel', description: 'Read', parameters: inputSchema },
        ] },
        { role: 'user', timestamp: 0, content: user },
      ];
      if (prior) messages.unshift({ role: 'user', timestamp: 0,
        content: user.replace(turnJobId, 'previous').replace('messageTs=', 'requesterText="Earlier order" messageTs=') },
        fauxAssistantMessage(prior));
      const request = async () => {
        const stream = () => provider.streamSimple(model, normalizeContext({ messages }), {}).result();
        let reply: Awaited<ReturnType<typeof stream>> | undefined;
        const send = async () => { reply = await stream(); };
        const step = { type: 'model', turnId: 'step' } as const;
        if (session) await chain(step, { ...inner, turnId: step.turnId }, send);
        else await access(step, context, send);
        return reply!;
      };
      const first = await request();
      if (first.stopReason !== 'toolUse') {
        result = first.content.map(part => part.type === 'text' ? part.text : '').join('') || first.stopReason;
        return;
      }
      await runFeeInterceptor({ type: 'tool', toolName: 'read_slack_channel' } as never, context, tool);
      messages.push(first, { role: 'toolResult', toolName: 'read_slack_channel', toolCallId: 'toolu_1', isError: false,
        timestamp: 0, content: [{ type: 'text', text: 'shipped' }] });
      const last = await request().catch(error => {
        if (error?.code === 'scope_missing') return undefined;
        throw error;
      });
      if (!last) { result = 'error'; return; }
      result = last.content.map(part => part.type === 'text' ? part.text : '').join('') || last.stopReason;
    };
    await chain({ ...operation, operationId: submissionId }, context,
      session ? () => chain(operation, inner, execute) : execute);
    await settle();
    return result;
  }
  const invoke = (toolName: string, next: () => Promise<void>) => access({ type: 'tool', toolName } as never, context, next);
  const nested = (identity: 'absent' | 'joined') => access(operation, identity === 'absent'
    ? { submissionId, agentName: context.agentName } : { ...context, submissionId: 'joined' }, async () => {});
  const replacePlan = (plan: RuntimePlanV2) => {
    sql.exec('DELETE FROM chickpea_turn_inputs WHERE turn_job_id = ?', turnJobId);
    stage(plan);
  };
  return { get engine() { return engine; }, run, invoke, nested, replacePlan, env, stageInput, observation, history: () => carriedHistory, phases, links, rpc, stage, commands, sends, records, seats, wake, container, settle, spend };
}
