import { claudeSource, codexSource } from './fixtures/workspace-source.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bash, defineTool, init, instrument, useModel, usePersistentState, useSandbox, useTool, type FlueExecutionInterceptor } from '@flue/runtime';
import { start } from '@flue/runtime/node';
import type { WebClient } from '@slack/web-api';
import * as v from 'valibot';
import { Bash, InMemoryFs } from 'just-bash';

import { createRuntimePlanCodingTools } from '../src/agents/coding-worker-task.ts';
import { engineAccess } from '../src/agents/engine-route.ts';
import { openEngineTurn } from '../src/agents/engine-turn.ts';
import { CHICKPEA_SLACK_AGENT_NAME } from '../src/agents/names.ts';
import { registerNativeEngineModel, withEngineTurn } from '../src/agents/native-engine-provider.ts';
import { createRuntimePlanArtifactTools, runtimePlanWorkspaceResolver, runtimePlanWorkspaceToolsMounted } from '../src/agents/slack-thread.ts';
import { GITHUB_SETTING_KEYS } from '../src/config/github-app.ts';
import { configureModelAccessResolver, configureModelRequestRecorder, createModelAccessInterceptor } from '../src/config/model-access.ts';
import { SANDBOX_SETTING_KEYS } from '../src/config/sandbox-settings.ts';
import { bindCurrentRequestConversation, memoryToolPolicyInterceptor, observeMemoryToolPolicy, serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import { engineSandboxId } from '../src/sandbox/native/engine-config.ts';
import { engineHost } from '../src/sandbox/native/engine-host.ts';
import { createWorkspaceRoster, EMPTY_WORKSPACE_ROSTER } from '../src/sandbox/workspace-limits.ts';
import { currentWorkspaceRegistry, runWithWorkspaceRegistry } from '../src/sandbox/workspace-registry.ts';
import { WORKSPACE_DIRECT_TOOL_NAMES } from '../src/sandbox/workspace-tools.ts';
import { useSlackArtifactReceipts } from '../src/slack/artifact-receipts.ts';
import { useFileDeliveryCompletion } from '../src/slack/file-delivery-completion.ts';
import { observePresentationToolPolicy, presentationToolPolicyInterceptor } from '../src/slack/presentation-tool-policy.ts';
import { resultFromAgentReply } from '../src/slack/flue-dispatch.ts';
import { freezeRuntimePlanForTurn } from '../src/slack/run-turn.ts';
import { WebClientPresenter } from '../src/slack/web-client-presenter.ts';
import { enroll, unusedEngineBinding, useOfflineEngineLaneForTests } from './fixtures/engine-binding.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { engineSandboxStandIn } from './helpers/engine-sandbox.ts';
import { binary, branch, checkout, clone, codingSandbox, edit, repository } from './helpers/engine-workspace.ts';
import { AGENT, OWNER, PUBLIC_CHANNEL, TEAM, withLane } from './helpers/web-chat-lane.ts';

const target = { workspaceId: TEAM, channelId: PUBLIC_CHANNEL, agentId: AGENT, threadTs: '1793440000.000100' };
const fileId = 'F123456789';
const permalink = 'https://fixture.slack.com/files/U12345678/' + fileId + '/result.bin';
const source = { path: checkout + '/export.bin', filename: 'result.bin', workspace: 'main' };
const command = (command: string, cwd?: string) => ({ name: 'workspace_exec', args: { command, ...(cwd ? { cwd } : {}) } });
const read = { name: 'workspace_read', args: { path: checkout + '/main.txt' } };
const stage = { name: 'post_artifact', args: source };
const complete = { name: 'complete_file_delivery', args: { files: [{ path: source.path, filename: source.filename }] } };
const scratch = { name: 'bash', args: { command: 'printf done' } };
const open = { name: 'workspace_open', args: {} };

for (const engine of ['claude-code', 'codex'] as const) {
  test(`${engine} codes through its own Flue turn and delivers the workspace file once`, { timeout: 60_000 }, async t => {
    const info = console.info;
    t.mock.method(console, 'info', (entry: { event?: string }, ...args: unknown[]) => {
      if (entry?.event !== 'chickpea.native_engine.trace') info(entry, ...args);
    });
    const standIn = await engineSandboxStandIn(() => true);
    const { seen } = standIn;
    let revoked = false;
    let refreshed = false;
    const workspace = codingSandbox(cmd => {
      if (cmd === 'expire') seen.elapsed = 10_000_000;
      if (cmd === 'build') seen.elapsed = 720_000;
      if (cmd === 'revoke') revoked = true;
      if (cmd === 'refresh') {
        refreshed = true;
        seen.script = { calls: [scratch], reply: 'OK' };
      }
    });
    const uploads: Uint8Array[] = [];
    const posts: unknown[] = [];
    let completedUploads = 0;
    const forbidden: string[] = [];
    const unexpected = (what: string): never => { forbidden.push(what); throw new Error(what); };
    const fetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      const value = url instanceof Request ? url.url : String(url);
      if (value.endsWith('/files.getUploadURLExternal')) {
        return Response.json({ ok: true, file_id: fileId, upload_url: 'https://uploads.slack.test/fixture' });
      }
      if (value === 'https://uploads.slack.test/fixture') {
        uploads.push(new Uint8Array(await new Response(init?.body).arrayBuffer()));
        return new Response('OK');
      }
      if (value.endsWith('/files.completeUploadExternal')) {
        completedUploads++;
        return Response.json({ ok: true, files: [{ id: fileId, permalink, size: binary.length }] });
      }
      if (new URL(value).hostname !== '127.0.0.1') return unexpected('external send');
      return fetch(url, init);
    });
    try {
      await withLane(async lane => {
        const { config, settings } = lane.stores;
        const ownerMembershipId = lane.owner.membership.id;
        const route = { engine };
        const { workspaceEnv, workspaceIdentity } = await import('./fixtures/engine-binding.ts');
        await workspaceIdentity(config, TEAM);
        const env = { ...workspaceEnv, ENGINE: unusedEngineBinding, CHICKPEA_NATIVE_ENGINES: JSON.stringify([route]), SANDBOX: workspace.binding };
        const model = engine === 'codex' ? 'openai/gpt-6.1-terra' : 'anthropic/claude-sonnet-5-5';
        await settings.setSetting(GITHUB_SETTING_KEYS.appId, '42');
        await settings.setSetting(GITHUB_SETTING_KEYS.privateKey, 'fixture');
        await settings.setSetting(SANDBOX_SETTING_KEYS.enabled, 'true');
        await enroll(config, AGENT, model, engine);
        useOfflineEngineLaneForTests(env);
        const agent = await config.getAgent(AGENT);
        const { decision } = await withCloudflareUserAgent(() => freezeRuntimePlanForTurn({
          turn: { ...target, actorMembershipId: ownerMembershipId, messageTs: target.threadTs, eventId: 'Ev123',
            text: 'Test the change.', userId: OWNER, source: 'app_mention', contextMode: 'thread' },
          assignment: { ...target, model, agent: { ...agent, repositories: [repository] } },
          memoryEpoch: Promise.resolve(1), configStore: config, settingsStore: settings, platformEnv: env,
        }));
        const { runtimePlan: plan, instanceId } = decision;
        assert.deepEqual(plan.codingWorkspace, { available: true });
        assert.equal(plan.modelCredential, undefined);
        let turnJobId = '';
        let active = false;
        const operations: string[] = [];
        const sends: string[] = [];
        configureModelRequestRecorder(async record => { sends.push(record.provider); });
        configureModelAccessResolver({ resolve: async () => unexpected('workspace key') });
        const access = createModelAccessInterceptor({
          lookup: async () => engineAccess(env, plan, turnJobId),
          installationGrants: async () => unexpected('installation grants'),
        });
        const bridge: FlueExecutionInterceptor = async (op, ctx, next) => {
          if (op.type !== 'agent') return next();
          if (ctx.agentName !== CHICKPEA_SLACK_AGENT_NAME) return unexpected('other agent');
          if (active) return next();
          const submissionId = ctx.submissionId!;
          const turn = openEngineTurn({
            plan, env, instanceId, submissionId, turnJobId,
            host: engineHost(env, turnJobId, { sandbox: standIn.forTurn(engineSandboxId(turnJobId)) }),
            authority: {
              staged: () => ({ turnJobId, instanceId, submissionId, runtimePlan: plan }),
              route: () => route, check: async () => revoked ? 'agent_changed' : { kind: 'workspace', source: engine === 'codex' ? codexSource : claudeSource },
            },
          });
          active = true;
          try {
            return await withEngineTurn(turn, () => runWithWorkspaceRegistry(async () => {
              currentWorkspaceRegistry()!.register(workspace.session(AGENT, turnJobId), workspace.end);
              return next();
            }));
          } finally {
            await turn.close();
            active = false;
          }
        };
        // Node has no Worker binding. Mount the production tools around a registered
        // fake workspace and switch targets only for the synchronous declarations.
        function Agent() {
          useModel(plan.runtimeModel!);
          bindCurrentRequestConversation(target);
          const { accumulator, writeReceipts } = useSlackArtifactReceipts();
          const completion = useFileDeliveryCompletion(plan, ids =>
            writeReceipts({ schemaVersion: 1, receipts: accumulator.remove(ids) }));
          // A changed tool set forces Codex to restore history in a fresh process.
          if (refreshed && !completion.repairing) useTool(defineTool({
            name: 'fixture_lookup', description: 'Fixture lookup', input: v.object({}), output: v.boolean(),
            async run() { return { output: true }; },
          }));
          useSandbox(completion.wrapSandbox(bash(() => new Bash({ fs: new InMemoryFs() }))));
          const [state, update] = usePersistentState('codingWorkspaceRoster', EMPTY_WORKSPACE_ROSTER);
          const roster = createWorkspaceRoster(state, update);
          const resolve = runtimePlanWorkspaceResolver(plan, { roster, release: false });
          const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
          Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Cloudflare-Workers' } });
          try {
            if (runtimePlanWorkspaceToolsMounted(plan, completion.repairing)) {
              for (const tool of createRuntimePlanCodingTools({
                plan, coordinatorId: instanceId, roster, resolve, taskRunning: () => false,
                onWorkerStarted: () => unexpected('worker'), onWorkerUsage: () => unexpected('worker usage'),
                onMilestone: () => unexpected('milestone'),
              })) useTool(tool);
            }
            for (const tool of createRuntimePlanArtifactTools(plan, accumulator, writeReceipts, {
              resolveWorkspace: resolve, fileCompletion: completion,
            })) useTool(tool);
          } finally { Object.defineProperty(globalThis, 'navigator', previous); }
        }
        const runtime = await start({ agents: [{ agent: Agent, name: CHICKPEA_SLACK_AGENT_NAME }], providers: [] });
        const dispose = [access, bridge, memoryToolPolicyInterceptor, presentationToolPolicyInterceptor].map(interceptor => instrument({
          interceptor, dispose() {},
          observe(event, context) {
            if (interceptor === presentationToolPolicyInterceptor) observePresentationToolPolicy(event, context);
            if (interceptor !== memoryToolPolicyInterceptor) return;
            observeMemoryToolPolicy(event, context);
            if (event.type === 'tool') operations.push(event.toolName);
          },
        }));
        registerNativeEngineModel(engine, model.split('/')[1]!);
        const handle = init(Agent, { id: instanceId });
        const run = async (calls: NonNullable<typeof seen.script>['calls']) => {
          const index = seen.toolResults.length;
          const before = operations.length;
          turnJobId = 'turn_' + crypto.randomUUID();
          seen.mode = 'script';
          seen.script = { calls, reply: 'OK' };
          const receipt = await handle.dispatch({
            idempotencyKey: turnJobId, message: {
              kind: 'signal', type: 'slack.message', tagName: 'slack_message',
              body: 'Test the change.\n\n' + serializeCurrentRequestEnvelope('', false, OWNER, target.threadTs),
              attributes: { ...target, turnJobId, slackUserId: OWNER, eventId: 'Ev123', messageTs: target.threadTs },
            },
          });
          const reply = await handle.read(receipt);
          assert.deepEqual(await handle.read(receipt), reply);
          assert.equal(standIn.grant(), undefined);
          const result = resultFromAgentReply(reply, model);
          assert.equal(result.codingWorkerUsage, undefined);
          return { result, outputs: seen.toolResults.slice(index), tools: operations.slice(before) };
        };
        try {
          const calls = [
            open, { name: 'workspace_list', args: {} }, command(clone), command(branch, checkout), read,
            { name: 'workspace_write', args: { ...read.args, content: edit } }, read, command('npm test', checkout),
            { name: 'workspace_list_files', args: { path: checkout } },
            { name: 'workspace_read', args: { path: checkout + '/result.bin', to: '/home/user/temp.bin' } },
            { name: 'workspace_write', args: { path: source.path, from: '/home/user/temp.bin' } },
            stage, complete,
            { name: 'workspace_close', args: {} },
          ];
          const first = await run(calls);
          assert.deepEqual(seen.catalogs[0]?.filter(n => n.startsWith('workspace_')), WORKSPACE_DIRECT_TOOL_NAMES);
          assert.deepEqual(first.tools, calls.map(c => c.name));
          assert.deepEqual(workspace.commands, [clone, branch, 'npm test']);
          assert.deepEqual(workspace.writes, [read.args.path, source.path]);
          assert.equal(JSON.parse(first.outputs[6]!).content, edit);
          assert.match(first.outputs[7]!, /passed/);
          assert.match(first.outputs[8]!, /result.bin/);
          assert.equal(JSON.parse(first.outputs[12]!).checked, true);
          assert.match(first.outputs[13]!, /closed/);
          assert.deepEqual(workspace.bytes(source.path), binary);
          assert.deepEqual(uploads, [binary]);
          assert.equal(completedUploads, 1);
          assert.equal(first.result.artifacts?.length, 1);
          const presenter = new WebClientPresenter({ chat: { async postMessage(body: unknown) {
            posts.push(body); return { ok: true, ts: '1793440002.000100' };
          } } } as unknown as WebClient, { ...target, userId: OWNER, agentName: 'Sprout', modelLabel: model });
          await presenter.deliverFinal(first.result.text, 'markdown', 'complete', undefined, first.result.artifacts);
          assert.equal(posts.length, 1);
          assert.ok(JSON.stringify(posts).includes(permalink));
          const later = await run([open, read, command(clone.replace('example', 'denied')),
            { name: 'workspace_read', args: { path: '/etc/passwd' } },
            { name: 'workspace_read', args: { path: checkout + '/large.txt' } }, command('disconnect'), read]);
          assert.match(later.outputs[0]!, /warm/);
          assert.equal(JSON.parse(later.outputs[1]!).content, edit);
          assert.match(later.outputs[2]!, /repository-denied/);
          assert.match(later.outputs[3]!, /invalid_path/);
          assert.equal(JSON.parse(later.outputs[4]!).content, 'A'.repeat(140_000));
          assert.match(later.outputs[5]!, /connection_dropped/);
          assert.equal(JSON.parse(later.outputs[6]!).content, edit);
          assert.equal(workspace.commands.filter(c => c === 'disconnect').length, 1);
          assert.equal(workspace.reservations.size, 1);
          assert.equal(workspace.endings.length, 2);
          const stopped = run([command('slow test')]);
          await Promise.race([workspace.waiting, stopped.then(() => assert.fail('command did not start'))]);
          const spent = seen.spends;
          const destroyed = seen.destroyed;
          await handle.abort();
          await assert.rejects(stopped, { outcome: 'aborted' });
          assert.equal(workspace.aborted, true);
          assert.equal(seen.spends, spent);
          assert.equal(seen.destroyed, destroyed + 1);
          assert.equal(standIn.grant(), undefined);
          assert.ok(seen.link.includes('stop'));
          assert.equal(workspace.endings.length, 3);
          for (const fault of ['revoke', 'expire']) {
            const spends = seen.spends;
            const destroys = seen.destroyed;
            await assert.rejects(run([command(fault), read]), { outcome: 'failed' });
            assert.equal(seen.destroyed, destroys + 1);
            assert.equal(seen.spends, spends + 1);
            assert.equal(workspace.commands.filter(c => c === fault).length, 1);
            assert.equal(standIn.grant(), undefined);
            revoked = false;
            seen.elapsed = 0;
          }
          const last = await run([command('build'), ...Array.from({ length: 34 }, () => read)]);
          assert.equal(last.outputs.length, 35);
          assert.equal(seen.launches.at(-1)?.spent, 36);
          assert.equal(seen.elapsed, 720_000);
          seen.elapsed = 0;
          const launch = seen.launches.length;
          seen.repair = [stage, complete];
          const repair = await run(engine === 'codex' ? [command('refresh')] : [scratch]);
          assert.deepEqual(repair.tools, [...(engine === 'codex' ? ['workspace_exec'] : []),
            'bash', 'post_artifact', 'complete_file_delivery']);
          const launches = seen.launches.slice(launch);
          assert.equal(launches.length, engine === 'codex' ? 3 : 2);
          if (engine === 'codex') {
            assert.ok(seen.catalogs.at(-2)?.includes('fixture_lookup'));
            assert.equal(workspace.commands.filter(c => c === 'refresh').length, 1);
          }
          for (const replacement of launches.slice(1)) assert.equal(replacement.previousAllowed, false);
          assert.deepEqual(seen.catalogs.at(-1)?.filter(n => n.startsWith('workspace_')), []);
          assert.equal(JSON.parse(repair.outputs.at(-1)!).checked, true);
          assert.equal(repair.result.artifacts?.length, 1);
          assert.deepEqual(uploads, [binary, binary]);
          assert.equal(completedUploads, 2);
          assert.equal(posts.length, 1);
          assert.ok(seen.catalogs.every(names => !names.some(name => name.startsWith('workspace_task'))));
          assert.deepEqual(workspace.writes, [read.args.path, source.path]);
          assert.equal(new Set(seen.launches.map(l => l.placeholder)).size, seen.launches.length);
          assert.deepEqual(workspace.tasks, []);
          assert.deepEqual(forbidden, []);
          assert.deepEqual([...new Set(sends)], [engine]);
        } finally {
          for (const stop of dispose) await stop();
          await runtime.stop();
        }
      });
    } finally {
      standIn.close();
      useOfflineEngineLaneForTests(undefined);
    }
  });
}
