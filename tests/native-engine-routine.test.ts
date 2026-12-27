import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from '@earendil-works/pi-ai';
import { init, instrument, type AgentInstanceHandle, type FlueExecutionInterceptor } from '@flue/runtime';
import { start, sqlite } from '@flue/runtime/node';
import { resolveCodingWorkspaceDecision } from '../src/agents/run-plan-resolution.ts';
import { workspaceRegistryInterceptor } from '../src/sandbox/workspace-registry.ts';
import { WORKSPACE_DIRECT_TOOL_NAMES } from '../src/sandbox/workspace-tools.ts';
import { readMonthlySandboxSessions } from '../src/sandbox/session-cap.ts';
import { SANDBOX_SETTING_KEYS } from '../src/config/sandbox-settings.ts';
import { PROVIDER_KEY_SETTING_KEYS } from '../src/config/provider-keys.ts';
import { ChickpeaRoutineExecution } from '../src/agents/routine-execution.ts';
import { bindEngineEnv, configureInstallationAdmission, configureWorkspaceSubscriptionEnrollment, resetInstallationAdmissionForTests } from '../src/config/installation-admission.ts';
import { configurePlatformFunding, resetPlatformFundingForTests } from '../src/config/platform-funding.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { verifySource } from '../src/config/engine-transport-keys.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { seedSubscription, syntheticAccess } from './fixtures/workspace-subscription.ts';
import { resolveModelRoute } from '../src/config/model-routing.ts';
import { resolveActiveCatalogRoute } from '../src/model-catalog/catalog.ts';
import { activateEngineModels } from '../src/model-catalog/engines.ts';
import { loadModelCatalog } from '../src/model-catalog/refresh.ts';
import { lookupAttemptModelAccess } from '../src/agents/model-access-lookup.ts';
import { createNativeEngineInterceptor } from '../src/agents/native-engine-provider.ts';
import { type OccurrenceAuthority } from '../src/config/engine-authority.ts';
import { configureModelRequestRecorder, configureModelAccessResolver, createModelAccessInterceptor, observeModelAccess } from '../src/config/model-access.ts';
import { memoryToolPolicyInterceptor, observeMemoryToolPolicy } from '../src/memory/tool-policy.ts';
import { presentationToolPolicyInterceptor, observePresentationToolPolicy } from '../src/slack/presentation-tool-policy.ts';
import { observeResponseMetadata, responseMetadataInterceptor } from '../src/usage/response-metadata.ts';
import { buildTagStateStores, localGatewayAppStores } from '../src/state/tag-state-stores.ts';
import { routineDestinationBindingDigest } from '../src/routines/ids.ts';
import { EVENT_TRIGGER_SCHEDULE } from '../src/routines/schedule-signal.ts';
import { drainRoutinePauseNotices, renderRoutineDelivery } from '../src/routines/delivery.ts';
import { executeRoutineOccurrence } from '../src/routines/execution.ts';
import { executeSlackScheduleCommand } from '../src/routines/slack-command.ts';
import { resolveSlackInstallationExecutionContext } from '../src/slack/installation-execution.ts';
import { resolveRoutineRuntimeAccess } from '../src/routines/runtime.ts';
import { drainEngineStops } from '../src/routines/engine-stop.ts';
import { engineReportReply } from '../src/routines/engine-report.ts';
import { executionReply } from '../src/routines/engine-execution.ts';
import type { RoutineRpcRequest } from '../src/routines/types.ts';
import type { Claim, EngineLinkCall } from '../src/sandbox/native/engine-contract.ts';
import { enroll, workspaceEnv, hostedPin, installHostedPin, useOfflineEngineLaneForTests } from './fixtures/engine-binding.ts';
import { RoutineWithSandbox, routineWorkspace, codingScript, openAndClone, workerRender } from './helpers/engine-routine-workspace.ts';
import { binary, branch, checkout, clone } from './helpers/engine-workspace.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { routineFiles } from './helpers/engine-routine-files.ts';
import { enableHostedBrowser, look, openPicturePage } from './helpers/engine-picture.ts';
import { engineSandboxStandIn } from './helpers/engine-sandbox.ts';
import { AGENT, OWNER, OWNER_DM, PUBLIC_CHANNEL, TEAM, withLane } from './helpers/web-chat-lane.ts';

/** Everything an event run's engine may call. A tool added here reaches text that strangers wrote. */
const EVENT_RUN_TOOLS = ['read', 'write', 'edit', 'bash', 'grep', 'glob', 'task', 'read_web_page',
  'present_table', 'present_cards', 'present_chart', 'present_details', 'submit_routine_result'];
const submit = { name: 'submit_routine_result', args: { outcome: 'succeeded', message: 'The total is 42.' } };
const inspect = { name: 'inspect_memory', args: { agentId: AGENT } };
const cases = [
  ...['success', 'repair', 'release', 'failure', 'pause', 'disable', 'expiry', 'cap'].flatMap(mode =>
    ['Claude', 'Codex'].map(engine => 'coding ' + mode + ' ' + engine)),
  'images Claude', 'images Codex',
  'archived ordinary', 'archived engine', 'needs attention',
  'archived DM ordinary', 'archived DM engine', 'archived once ordinary', 'archived once engine',
  'event', 'Codex event',
  ...['schedule', 'default', 'manual', 'event', 'look', 'empty', 'no op', 'capacity', 'limit', 'monthly', 'route', 'stop', 'close'].flatMap(mode =>
    ['Claude', 'Codex'].map(engine => 'installation ' + mode + ' ' + engine)),
  ...['member', 'agent', 'revoked', 'stopped'].flatMap(reason =>
    ['tool', 'answer'].map(phase => 'installation ' + reason + ' ' + phase + ' Claude')),
  'installation unanswered Claude', 'installation timeout Codex', 'installation paid RPC Claude',
  'installation paused Claude', 'installation paused Codex', 'installation busy event Claude',
  'installation renew Codex', 'installation stale Claude', 'installation resumed Claude',
  'hosted pin', 'workspace default', 'channel', 'rejected tool', 'empty', 'thinking', 'max_tokens',
  'direct Codex', 'Codex look', 'once', 'manual', 'recurring', 'no op', 'plain text', 'memory save',
  'edited before claim', 'edited before claim Codex', 'unrelated edit',
  ...['stop', 'erase', 'release'].flatMap(kind => ['Claude', 'Codex'].map(engine => 'lost ' + kind + ' ' + engine)),
  'Pause during tool', 'stop', 'erase', 'release', 'cleanup never confirmed', 'missing receipt', 'receipt race', 'lost dispatch',
  'lost delivery', 'old Agent', 'old state', 'plan refusal', 'long Claude', 'long Codex', 'deadline',
  'changed task', 'changed plan', 'changed principal', 'file correction', 'guard and ordinary',
  'memory replacement', 'file continuation', 'Disable during tool', 'old lookup', 'malformed signal', 'duplicate observer',
  'no op erase', 'edited during close', 'subscription disconnected', 'old claimer', 'old executor', 'edited at prepare',
  'subscription disconnected at prepare', 'subscription disconnected at prepare Codex', 'member appeared before permit',
] as const;

for (const scenario of cases) {
  test('scheduled engine - ' + scenario, async t => withLane(async lane => {
    const installationId = scenario.startsWith('installation ') ? 'fixture_scope' : undefined;
    const mode = installationId && scenario.split(' ').slice(1, -1).join(' ');
    const boundary = mode?.match(/^(member|agent|revoked|stopped) (tool|answer)$/);
    const rpcFailure = mode === 'unanswered' || mode === 'timeout' || mode === 'paid RPC';
    const busy = mode === 'capacity' || mode === 'busy event';
    if (scenario === 'installation schedule Claude') {
      const { SlackHarnessTurn } = await import('../src/agents/slack-harness.ts');
      const steps = t.mock.method(SlackHarnessTurn.prototype, 'step');
      t.after(() => {
        const turn = steps.mock.calls[0]!.this as InstanceType<typeof SlackHarnessTurn>;
        const submission = turn['submission'];
        assert.throws(() => submission.open(undefined, 'summary'), { reason: 'engine_launch_refused' });
        assert.throws(() => submission.prompt!([]), { reason: 'engine_turn_invalid' });
        assert.throws(() => submission.prompt!([{ role: 'user', content: [], timestamp: 1 }]), { reason: 'engine_turn_invalid' });
      });
    }
    if (installationId) {
      const logs = (['log', 'warn', 'info', 'error'] as const).map(level => t.mock.method(console, level, () => {}));
      t.after(() => {
        const output = JSON.stringify(logs.flatMap(log => log.mock.calls.map(call => call.arguments)));
        if (mode === 'close') {
          const failures = logs.flatMap(log => log.mock.calls.map(call => call.arguments[0]))
            .filter(line => line?.event === 'run.failed');
          assert.deepEqual(failures.map(line => line.cause), ['engine_link_unavailable']);
        }
        if (boundary || rpcFailure || busy) {
          assert.match(output, /chickpea.native_engine.hosted_refusal/);
          assert.match(output, /"turnRef":"turn_[a-f0-9]+"/);
        }
        assert.doesNotMatch(output, /The total is 42|Report the total|T0WEBCHAT1|fabricated_|sk-ant-oat01-|fixture_next/);
      });
    }
    const direct = (mode !== 'event' && scenario.endsWith('Codex')) || scenario.startsWith('archived DM');
    const images = scenario.startsWith('images ');
    const coding = scenario.startsWith('coding ') ? scenario.split(' ')[1] : undefined;
    const files = images || coding ? routineFiles(t) : undefined;
    const looking = mode === 'look' || scenario === 'guard and ordinary' || scenario === 'Codex look';
    if (mode === 'look') enableHostedBrowser(t);
    const event = mode === 'event' || mode === 'busy event' || scenario === 'event' || scenario === 'Codex event';
    const engine = scenario.endsWith('Codex') || scenario.startsWith('Codex ') ? 'codex' : 'claude-code';
    const hosted = scenario === 'hosted pin';
    const model = hosted ? hostedPin : engine === 'codex' ? 'openai/gpt-6.1-terra' : 'anthropic/claude-sonnet-5-5';
    const { config, routines: store, usage } = lane.stores;
    const state = buildTagStateStores(lane.db, {}, { gatewayLeaseOwner: 'offline' });
    const payer = lane.owner.membership.id;
    const channelId = direct ? OWNER_DM : PUBLIC_CHANNEL;
    const destination = direct ? { kind: 'direct_thread' as const, conversationId: channelId,
      threadTs: '1787853827.722389', ownerMembershipId: payer } : undefined;
    const once = scenario === 'once' || scenario.startsWith('archived once');
    const at = Math.ceil((Date.now() + 30_000) / 60_000) * 60_000;
    const localDateTime = new Date(at).toISOString().slice(0, 16);
    const expression = images ? '*/30 * * * *' : '0 * * * *';
    const routineId = event ? 'trigger_funded' : 'routine_funded';
    const saved = await store.save({
      actorId: OWNER, actorClass: 'member', workspaceId: TEAM, channelId, ...(destination ? { destination } : {}),
      draft: {
        action: 'create', routineId, definition: {
          name: 'Hourly', description: '', taskText: 'Report the total. Remember the new total.',
          triggerKind: once ? 'once' : 'schedule', scheduleInput: once ? localDateTime : expression,
          scheduleJson: JSON.stringify(once ? { version: 1, kind: 'once', localDateTime, at }
            : { version: 1, kind: 'cron', expression }),
          timezone: 'UTC', outputPolicy: images ? 'post_on_change' : 'post', authorityMode: direct ? 'live_direct_member_v1' : 'live_channel_v1',
          ...(event ? { triggerKind: 'event' as const, ...EVENT_TRIGGER_SCHEDULE } : {}),
        }, ...(event ? { nextRunAt: null, projectedDailyStarts: 0, reservations: [] }
          : { nextRunAt: at, projectedDailyStarts: once ? 0 : images ? 48 : 24, reservations: [{ windowStart: at, count: 1 }] }),
      }, idempotencyKey: 'create:fixture', sourceVisibility: direct ? 'private' : 'public',
    });
    const digest = destination ? routineDestinationBindingDigest(routineId, TEAM, destination) : null;
    const ref = await config.putAgentScheduleReference({
      boundRoutineVersion: saved.authorityBindingVersion ?? saved.version, scheduleId: routineId, agentId: AGENT,
      workspaceId: TEAM, channelId, destinationKind: direct ? 'direct_thread' : 'channel', destinationBindingDigest: digest,
      createdByMembershipId: payer, runsAsMembershipId: payer, authorityReceiptId: 'receipt_fixture',
      requiredConnectionAccountIds: [], state: 'active',
    }, undefined);
    const routine = digest ? await store.activateDirectRoutine({
      routineId, expectedVersion: saved.version, expectedReferenceRevision: ref.revision, destinationBindingDigest: digest,
    }) : saved;
    let occurrenceId = 'run_ordinary';
    if (scenario === 'guard and ordinary') await store.createOccurrence({
      runId: occurrenceId, idempotencyKey: 'run:' + occurrenceId, routineId, routineVersion: routine.version,
      scheduledFor: at - 3600_000, triggerSource: 'schedule', queuedAt: at, deadlineAt: at + 900_000,
    });
    const sandbox = await engineSandboxStandIn(() => true, installationId);
    t.after(() => sandbox.close());
    const { seen } = sandbox;
    const events: string[] = [];
    const catalogs: Claim['request']['command']['turn'][] = [];
    const blocked = Promise.withResolvers<void>();
    const workspace = coding ? await routineWorkspace(t, lane, events, command => {
      if (command === 'slow test') blocked.resolve();
    }) : undefined;
    if (coding === 'cap') await lane.stores.settings.setSetting(SANDBOX_SETTING_KEYS.monthlySessionCap, '1');
    const checks: OccurrenceAuthority[] = [];
    const fees = new Map<string, string>();
    const admitted: string[] = [];
    const refunds: string[] = [];
    const historical = mode === 'stale' || mode === 'resumed';
    let renewals = 0;
    let clockOffset = 0;
    if (historical || mode === 'renew' || mode === 'timeout') {
      const now = Date.now;
      t.mock.method(Date, 'now', () => now() + clockOffset);
    }
    let changedAt: number | undefined;
    const withdraw = async () => {
      assert.equal(changedAt, undefined);
      changedAt = checks.length;
      switch (boundary?.[1]) {
        case 'member': lane.db.run("UPDATE identity_memberships SET status = 'removed' WHERE membership_id = ?", payer); break;
        case 'agent': lane.db.run('UPDATE config_agents SET enabled = 0 WHERE id = ?', AGENT); break;
        case 'revoked': lane.db.run("DELETE FROM app_settings WHERE key LIKE 'provider.%.connection'"); break;
        case 'stopped':
          await store.control({ routineId, action: 'pause', expectedVersion: state.routines.getRoutine(routineId)!.version,
            idempotencyKey: 'stop', actorId: OWNER, actorClass: 'member' });
          break;
      }
    };
    const raw = {
      ...(workspace ? { SANDBOX: workspace.binding } : {}),
      ...(looking ? {
        BROWSERBASE_API_KEY: 'bb_test_not_a_key', BROWSERBASE_PROJECT_ID: 'project_test', EXA_API_KEY: 'exa_test_not_a_key',
      } : {}),
      ...(workspaceEnv),
      CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine }]),
      ENGINE: { idFromName: String, get: (name: string) => ({
        async engineLink(call: EngineLinkCall) {
          assert.ok(occurrenceId !== 'run_ordinary', 'ordinary reached engine');
          const kind = call.op === 'exchange' ? call.request.command.kind : call.op;
          events.push(kind);
          if (installationId) {
            assert.equal(call.installationId, installationId);
            if ('source' in call) assert.ok(verifySource(env, call.source));
            if (call.op === 'claim') {
              assert.equal(admitted.at(-1), call.turn.flueSubmissionId);
              if (busy) {
                if (events.filter(e => e === 'claim').length === 1) t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
                setImmediate(() => t.mock.timers.tick(45_000));
                return { ok: false, reason: 'capacity' };
              }
              if (mode === 'monthly') return { ok: false, reason: 'capacity', monthlyHours: 150 };
            }
          }
          if (call.op === 'claim') {
            if (scenario.startsWith('long ')) assert.equal(call.request.command.turn.effort, 'high');
            if (files || installationId) catalogs.push(call.request.command.turn);
            assert.equal(call.attachBy, undefined);
            assert.equal(call.request.job.expiresAt, state.routines.getRun(occurrenceId)!.deadlineAt);
          }
          if (scenario === 'deadline' && kind === 'permit') seen.elapsed = 1_000_000;
          if (scenario.startsWith('long ') && kind === 'result') seen.elapsed = 720_000;
          const result = await sandbox.forTurn(name).engineLink(call);
          if (boundary?.[2] === 'tool' && result.ok && (result.reply as { progress?: { kind: string } })?.progress?.kind === 'read') await withdraw();
          if (call.op === 'claim' && !call.replaces && (scenario === 'file continuation' || scenario === 'memory replacement')) {
            seen.script = { calls: [...scenario === 'file continuation' ? [{ name: 'complete_file_delivery', args: { files: [] } }] : [], submit], reply: '' };
          }
          if (scenario.startsWith('lost ' + kind + ' ') && events.filter(event => event === kind).length === 1) {
            throw new Error('lost confirmation');
          }
          if (mode === 'close' && kind === 'erase' || scenario === kind || (coding === 'release' && kind === 'release') || (scenario === 'no op erase' && kind === 'erase')) throw new Error('lost ' + kind);
          if (scenario === 'edited during close' && kind === 'erase') change();
          return result;
        },
      }) },
      FLUE_CHICKPEA_ROUTINE_EXECUTION_V2_AGENT: { idFromName: String, get: () => ({
        async chickpeaRoutineEngine() { events.push('capability'); return scenario === 'old Agent' ? undefined : 1; },
      }) },
      TAG_STATE: { getByName: () => ({
        async settingGetMany(keys: readonly string[]) {
          return { ok: true, value: state.settings.getSettings(keys).map(value => value ?? null) };
        },
        async routinesExecute(request: RoutineRpcRequest) {
          events.push(request.kind);
          if (hosted && request.kind === 'engine_prepare') activateEngineModels(undefined);
          if (scenario === 'edited at prepare' && request.kind === 'engine_prepare') {
            change();
          }
          if (scenario.startsWith('subscription disconnected at prepare') && request.kind === 'engine_prepare') {
            await (await import('./helpers/funded-schedule.ts')).clearFunding(config, AGENT);
          }
          if (scenario === 'old state') return { ok: true, value: undefined };
          if (request.kind === 'engine_execution') return { ok: true, value: executionReply(state.routines, scenario === 'old lookup'
            ? { kind: request.kind, v: 1, instanceId: request.instanceId, submissionId: request.submissionId } : request) };
          if (request.kind === 'engine_report') return { ok: true, value: await engineReportReply(state.routines, env, request) };
          return { ok: true, value: state.routines.execute(request as never) };
        },
        async engineAuthority(request: OccurrenceAuthority) {
          checks.push(structuredClone(request));
          if (mode === 'unanswered') return undefined;
          if (mode === 'paid RPC' && request.nonce) throw new Error('unanswered');
          if (mode === 'timeout') {
            clockOffset += 15_001;
            return { ok: true, value: { kind: 'occurrence', v: 1, decision: 'route_changed' } };
          }
          if (scenario === 'member appeared before permit' && checks.length > 1) {
            return { ok: true, value: { kind: 'occurrence', v: 1, decision: { kind: 'member', member: {
              contextId: crypto.randomUUID(), scope: { membershipId: payer, installationId: 'fixture', engine },
            } } } };
          }
          if (hosted) activateEngineModels(undefined);
          return { ok: true, value: { kind: 'occurrence', v: 1, decision: await withCloudflareUserAgent(async () =>
            (await import('../src/config/engine-source.ts')).authorizeEngineSource(state, env, request, true, {
              fetch: async () => {
                assert.equal(mode, 'renew');
                if (++renewals === 1) return new Response(null, { status: 503 });
                return Response.json({ access_token: syntheticAccess(Date.now() + 172_800_000), refresh_token: 'fixture_next' });
              },
            })) } };
        },
      }) },
    };
    const env = installationId ? scopeInstallationEnv({ ...raw, CHICKPEA_TENANCY: 'installation' }, { installationId }) : raw;
    if (installationId) {
      bindEngineEnv(lane.db, env);
      // The Node Slack fixture already owns the organization. Give its two database handles the same scope.
      bindEngineEnv((config as unknown as { db: object }).db, env);
      new (await import('../src/identity/installation-binding.ts')).InstallationBindingLogic(lane.db, env);
      lane.db.run("INSERT INTO installation_binding VALUES ('installation', ?, ?, ?)",
        state.identity.getOrganization()!.id, installationId, Date.now());
      configureInstallationAdmission(async () => 'admitted');
      configureWorkspaceSubscriptionEnrollment(async id => id === installationId && mode !== 'route' && !historical);
      configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
        admit: async () => assert.fail(), charge: async () => { events.push('charge'); assert.fail(); },
        admitTask: async ({ runId }) => { admitted.push(runId); return mode === 'empty' ? 'refused' : 'admitted'; },
        creditBack: async ({ runId }, reason) => {
          refunds.push(runId + ':' + reason);
          return { kind: 'credited', usageMicros: 1 as import('../src/usage/usage-display.ts').UsageMicros };
        },
        postFee: async ({ tier, runId }) => {
          if (fees.has(runId)) return { kind: 'duplicate' };
          fees.set(runId, tier);
          return { kind: 'posted' };
        },
      });
      t.after(() => { resetInstallationAdmissionForTests(); resetPlatformFundingForTests(); });
    }
    useOfflineEngineLaneForTests(env);
    const unexpected = async () => { events.push('workspace'); throw new Error('Workspace key touched'); };
    let imageGrants = 0;
    if (images) {
      await lane.stores.settings.setSetting(PROVIDER_KEY_SETTING_KEYS.openai, 'sk-offline-image-decoy');
      await config.putWorkspaceModelRole({ workspaceId: TEAM, role: 'image', modelId: 'openai/gpt-image-2.5-flare' }, 0);
    }
    configureModelRequestRecorder(record => usage.recordModelRequest(record));
    configureModelAccessResolver({ async resolve(grant) {
      if (images && grant.providerId === 'openai' && grant.runId === 'image-generation') {
        imageGrants++;
        return { apiKey: 'offline-image-only', baseUrl: 'https://image.invalid' };
      }
      return unexpected();
    } });
    const ordinary: string[] = [];
    if (scenario === 'guard and ordinary') {
      const faux = fauxProvider({ models: [{ id: 'ordinary' }] });
      faux.setResponses([ctx => {
        ordinary.push(...getCurrentTools(ctx.messages).map(t => t.name));
        return fauxAssistantMessage([fauxToolCall(submit.name, { outcome: 'no_op', message: '' })], { stopReason: 'toolUse' });
      }]);
      const runtime = await start({ agents: [ChickpeaRoutineExecution], providers: [faux.provider], db: sqlite() });
      const release = [createModelAccessInterceptor({ lookup: ctx => lookupAttemptModelAccess(ctx, async () => env),
        installationGrants: unexpected }), createNativeEngineInterceptor({ env: () => env })].map(interceptor =>
        instrument({ interceptor, observe() {}, dispose() {} }));
      try {
        const id = occurrenceId;
        const admission = await store.startAdmissionAttempt({ occurrenceId: id, owner: 'ordinary', invokeStartedAt: at, leaseUntil: at + 30_000 });
        let handle: AgentInstanceHandle;
        await executeRoutineOccurrence({ env, store, occurrenceId: id, attempt: admission.attempt }, {
          resolveAccess: async (...args) => {
            const access = await resolveRoutineRuntimeAccess(...args);
            const { modelRoute: _, ...config } = access.config;
            return { ...access, config: { ...config, model: 'faux/ordinary' } };
          },
          resolveModel: async () => ({ model: 'faux/ordinary' }), resolveCredential: async () => null,
          handle: { id, async dispatch(req) {
            handle = init(ChickpeaRoutineExecution, { id: state.routines.getRun(id)!.flueAgentEnvelope!.instanceId });
            return handle.dispatch(req);
          }, async read(receipt, opts) { return handle.read(receipt, opts); }, async abort() { await handle.abort(); } },
        });
        assert.deepEqual(events, []);
        assert.equal(state.routines.getRun(id)!.status, 'no_op');
      } finally {
        await runtime.stop();
        for (const stop of release) await stop();
      }
    }
    if (hosted) {
      t.after(() => { activateEngineModels(undefined); });
      activateEngineModels(undefined);
      assert.equal(resolveActiveCatalogRoute(model, 'anthropic_api_key'), undefined);
      await installHostedPin(lane.stores.settings);
    }
    if (scenario.startsWith('long ')) {
      const agent = await config.getAgent(AGENT);
      await config.updateAgent(AGENT, { model, modelEffort: 'high' }, agent.revision);
    }
    if (!scenario.startsWith('archived') || !scenario.endsWith('ordinary')) await enroll(config, AGENT, model, engine);
    if (mode === 'default' || scenario === 'workspace default') {
      await config.updateAgent(AGENT, { model: null }, (await config.getAgent(AGENT)).revision);
      const current = await config.getWorkspaceModelDefault(TEAM);
      await config.putWorkspaceModelDefault({ workspaceId: TEAM, modelId: model, provenance: 'admin_selected',
        lastChangedByMembershipId: payer }, current?.revision ?? 0);
    }
    if (installationId) await seedSubscription(lane.db, engine === 'codex' ? 'openai' : 'anthropic', mode === 'renew' ? 90_000 : undefined, env);
    if (hosted) {
      await loadModelCatalog(lane.stores.settings, env);
      const chat = await resolveModelRoute(model, config, env);
      assert.equal(chat?.harness, 'claude-code');
      activateEngineModels(undefined);
    }
    if (scenario.startsWith('archived') || scenario === 'needs attention') {
      t.after(() => useOfflineEngineLaneForTests(undefined));
      const archived = scenario === 'needs attention' ? undefined : await config.archiveAgent(AGENT, {});
      if (!archived) await config.putAgentScheduleReference({ ...ref, state: 'needs_attention' }, ref.revision);
      const heartbeat = { now: at, owner: 'timer', limit: 1 };
      const [claimed] = (await store.claimDueSchedules(heartbeat)).runs;
      assert.ok(claimed);
      await store.claimDueSchedules(heartbeat);
      assert.equal((await store.getRun(claimed.id))?.status, 'queued');
      const { attempt } = await store.startAdmissionAttempt({ occurrenceId: claimed.id, owner: 'timer',
        invokeStartedAt: at, leaseUntil: at + 30_000 });
      await executeRoutineOccurrence({ env, store, occurrenceId: claimed.id, attempt }, {
        resolveModel: unexpected, resolveCredential: unexpected,
      });
      const settled = (await store.getRun(claimed.id))!;
      assert.equal(settled.failureClass, 'assignment_missing');
      assert.equal(settled.status, direct ? 'failed' : 'skipped');
      if (!direct) assert.equal(settled.skipReason, 'unresolved_assignment');
      assert.equal((await store.getRoutine(routineId))?.pausedReason, 'assignment_missing');
      if (archived) await config.restoreAgent(AGENT, archived.revision, undefined);
      assert.equal((await store.getRoutine(routineId))?.state, once ? 'completed' : direct ? 'disabled' : 'paused');
      assert.deepEqual((await store.claimDueSchedules({ ...heartbeat, now: at + 3600_000 })).runs, []);
      assert.deepEqual(events, []);
      return;
    }
    if (scenario === 'memory replacement') {
      await lane.stores.memory.putAgentMemory({ agentId: AGENT, body: 'Previously 37.', expectedRevision: 0 });
    }
    assert.equal((await store.getRoutineOrTrigger(routineId))!.state, 'active');
    const due = async (now: number) => {
      const { runs } = await store.claimDueSchedules({ now, owner: 'heartbeat', limit: 25 });
      assert.equal(runs.length, 1);
      return runs[0]!.id;
    };
    if (scenario.startsWith('edited before claim')) {
      await config.updateAgent(AGENT, { instructions: 'Use metric units.' }, undefined);
    }
    if (mode === 'paused') {
      await store.control({ routineId, action: 'pause', expectedVersion: routine.version,
        idempotencyKey: 'pause', actorId: OWNER, actorClass: 'member' });
    }
    if (scenario === 'manual' || mode === 'manual' || mode === 'paused') {
      const result = await executeSlackScheduleCommand({
        kind: 'run', actionKey: 'fixture', itemId: 'run', actorUserId: OWNER, actorMembershipId: payer,
        routineId,
      }, { config, routines: store, identity: lane.stores.identity, env, schedulingAvailable: true });
      assert.ok(result.effect === 'run_queued');
      occurrenceId = result.runId;
      assert.equal((await store.getRoutine(routineId))!.nextRunAt, at);
    } else if (event) {
      occurrenceId = (await store.createOccurrence({ runId: 'run_event', idempotencyKey: 'run:event', routineId,
        routineVersion: routine.version, scheduledFor: at, triggerSource: 'event', queuedAt: at, deadlineAt: at + 900_000 })).id;
      await store.enqueueEvent({ routineId, dedupeKey: 'delivery-1', eventType: 'issues.opened', receivedAt: at, body: '{"title":"It broke"}' });
      lane.db.run("UPDATE routine_events SET status = 'started', occurrence_id = ?", occurrenceId);
    } else occurrenceId = await due(at);
    const { attempt } = await store.startAdmissionAttempt({
      occurrenceId, owner: 'heartbeat', invokeStartedAt: at, leaseUntil: at + 30_000,
    });
    if (scenario === 'subscription disconnected') {
      await (await import('./helpers/funded-schedule.ts')).clearFunding(config, AGENT);
    }
    if (scenario === 'old claimer') lane.db.run('UPDATE routine_runs SET engine_run_json=? WHERE id=?', JSON.stringify({ v: 1, agentId: AGENT, runsAsMembershipId: payer }), occurrenceId);
    if (scenario === 'old executor') lane.db.run('UPDATE routine_runs SET engine_run_json=? WHERE id=?', JSON.stringify({ v: 2, agentId: AGENT, runsAsMembershipId: payer }), occurrenceId);
    if (scenario === 'old executor') t.mock.method(store, 'listAdmissions', async (id: string) => {
      const reply = state.routines.execute({ kind: 'list_admissions', occurrenceId: id });
      assert.ok(reply.kind === 'admissions');
      return reply.admissions;
    });
    const original = state.config.getAgent(AGENT);
    const change = () => state.config.updateAgent(AGENT, { description: 'Counts items' }, original.revision);
    const Agent = workspace ? RoutineWithSandbox : ChickpeaRoutineExecution;
    const runtime = await start({ agents: [Agent], providers: [], db: sqlite() });
    let handle: AgentInstanceHandle;
    const accessInterceptor = createModelAccessInterceptor({
      lookup: ctx => lookupAttemptModelAccess(ctx, async () => env), installationGrants: unexpected,
    });
    const tool: FlueExecutionInterceptor = async (op, context, next) => {
      if (mode === 'schedule' && op.type === 'tool' && op.toolName === submit.name) {
        for (const toolName of ['workspace_read', 'workspace_write', 'generate_image', 'recover_image']) {
          await assert.rejects(async () => accessInterceptor({ ...op, toolName }, context, unexpected), /No model access/);
          events.push('refused:' + toolName);
        }
      }
      if (boundary?.[2] === 'answer' && op.type === 'tool' && op.toolName === submit.name) await withdraw();
      if (workspace && op.type === 'tool' && op.toolName.startsWith('workspace_')) return withCloudflareUserAgent(next);
      if (op.type === 'tool' && op.toolName === 'inspect_memory') {
        events.push('inspect');
        if (scenario === 'unrelated edit') change();
        if (mode === 'stop' || scenario.endsWith('during tool')) {
          await store.control({ routineId, action: scenario === 'Disable during tool' ? 'disable' : 'pause', expectedVersion: state.routines.getRoutine(routineId)!.version, idempotencyKey: 'pause',
            actorId: OWNER, actorClass: 'member' });
        }
      }
      return next();
    };
    const hooks: [FlueExecutionInterceptor, Parameters<typeof instrument>[0]['observe']?][] = [
      ...(installationId ? [[workerRender(t, env, lane)] as [FlueExecutionInterceptor]] : []),
      [workspaceRegistryInterceptor], [responseMetadataInterceptor, observeResponseMetadata], [memoryToolPolicyInterceptor, observeMemoryToolPolicy],
      [presentationToolPolicyInterceptor, observePresentationToolPolicy],
      [accessInterceptor, observeModelAccess],
      [createNativeEngineInterceptor({ env: () => env })], [tool],
    ];
    const dispose = hooks.map(([interceptor, observe = () => {}]) => instrument({ interceptor, observe, dispose() {} }));
    const viewport = Buffer.from('ffd8ff123456', 'hex');
    if (looking) openPicturePage(t, () => viewport);
    seen.mode = looking || images ? 'picture-script' : 'script';
    seen.limit = scenario === 'plan refusal' || mode === 'limit';
    if (scenario === 'cleanup never confirmed') seen.lose = 'cleanup';
    const recovery = ['empty', 'thinking', 'max_tokens'].includes(scenario);
    const before = recovery ? [{ name: '$ENDING', args: { reason: scenario } }]
      : scenario === 'rejected tool' ? [{ name: '$REJECT', args: { outcome: 'no_op', message: '' } }]
      : looking ? [look]
      : scenario.startsWith('long ') ? Array.from({ length: 34 }, () => inspect)
      : scenario === 'memory replacement' ? [inspect, { name: 'update_agent_memory', args: { expectedRevision: 1, body: '42' } }]
      : scenario === 'memory save' ? [inspect, { name: 'update_agent_memory', args: { expectedRevision: 0, body: '42' } }]
      : scenario === 'file correction' || scenario === 'file continuation' ? [{ name: 'write', args: { path: 'scratch.txt', content: 'scratch' } }]
      : mode === 'stop' || boundary?.[2] === 'tool' || ['channel', 'unrelated edit', 'Pause during tool', 'Disable during tool'].includes(scenario) ? [inspect] : [];
    const last = mode === 'no op' || scenario.startsWith('no op') ? { name: submit.name, args: { outcome: 'no_op', message: '' } } : submit;
    seen.script = { calls: scenario === 'plain text' ? [] : scenario === 'file continuation' ? before : [...before, last,
      ...scenario === 'file correction' ? [{ name: 'complete_file_delivery', args: { files: [] } }, submit] : []],
      reply: 'Never deliver plain text.' };
    const generate = { name: 'generate_image', args: { prompt: 'Draw a pea.', count: 1 } };
    const post = (changeKey: string) => ({ name: submit.name, args: { ...submit.args, changeKey } });
    if (images) seen.script = { calls: [{ ...generate, args: { ...generate.args, count: 2 } }, post('first')], reply: '' };
    if (coding) {
      const script = codingScript(coding, submit);
      seen.script = script.script;
      seen.repair = script.repair;
    }
    let expired = false;
    const input = { env, store, occurrenceId, attempt };
    const run = () => state.routines.getRun(occurrenceId)!;
    const posts = () => lane.wire().filter(entry => entry.method === 'chat.postMessage');
    const proxy: AgentInstanceHandle = {
      id: 'fixture',
      async dispatch(req) {
        events.push('dispatch');
        if (hosted) activateEngineModels(undefined);
        handle = init(Agent, { id: run().flueAgentEnvelope!.instanceId });
        const copy = structuredClone(req) as typeof req & {
          message: { body: string; attributes: Record<string, string>; tagName?: string };
          initialData: { requestedModel: string };
        };
        if (scenario === 'malformed signal') copy.message.tagName = 'slack_message';
        if (scenario === 'changed task') copy.message.body = 'Unrelated task\n' + copy.message.body;
        if (scenario === 'changed principal') copy.message.attributes.namedPeople = 'UOTHER';
        if (scenario === 'changed plan') copy.initialData.requestedModel = 'other/model';
        const receipt = await handle.dispatch(copy);
        if (scenario === 'lost dispatch' && events.filter(x => x === 'dispatch').length === 1) throw new Error('lost');
        if (scenario === 'receipt race') await new Promise(resolve => setTimeout(resolve, 100));
        return receipt;
      },
      async read(receipt, opts) {
        const reply = handle.read(receipt, opts);
        if (coding === 'expiry' || coding === 'pause' || coding === 'disable') {
          await Promise.race([blocked.promise, reply]);
          if (coding === 'expiry') {
            expired = true;
            void reply.catch(() => {});
            throw new DOMException('The read timed out.', 'TimeoutError');
          }
          await store.control({ routineId, action: coding, expectedVersion: state.routines.getRoutine(routineId)!.version,
            idempotencyKey: coding, actorId: OWNER, actorClass: 'member' });
          await drainEngineStops(state.routines, env, () => handle.abort());
        }
        const result = await reply;
        events.push('reply');
        return result;
      },
      async abort() { events.push('abort'); await handle.abort(); },
    };
    const resolveAccess: typeof resolveRoutineRuntimeAccess = (run, routine, platform, options) =>
      resolveRoutineRuntimeAccess(run, routine, platform, {
        ...options, installationExecution: workspace => resolveSlackInstallationExecutionContext(workspace),
      });
    const execute = () => executeRoutineOccurrence(input, {
      handle: proxy, usageRecordingEnabled: true, resolveCredential: unexpected,
      ...(installationId ? {
        resolveAccess: (...args: Parameters<typeof resolveRoutineRuntimeAccess>) =>
          historical && args[3]?.notice ? Promise.reject(new Error('old observer')) : resolveAccess(...args),
      } : {}),
      resolveModel: scenario === 'subscription disconnected' ? async (...args) => {
        events.push('standard');
        return (await import('../src/config/runtime-model.ts')).resolveRuntimeModel(...args);
      } : unexpected,
      now: () => expired ? run().deadlineAt : Date.now(),
      ...(workspace ? { resolveWorkspaceDecision: (...args: Parameters<typeof resolveCodingWorkspaceDecision>) =>
        withCloudflareUserAgent(() => resolveCodingWorkspaceDecision(...args)) } : {}),
      modelRoleReader: {
        getAgentModelRole: (id, role) => role === 'image' ? config.getAgentModelRole(id, role) : unexpected(),
        getWorkspaceModelRole: (id, role) => role === 'image' ? config.getWorkspaceModelRole(id, role) : unexpected(),
      },
    });
    const nextOccurrence = async (calls: NonNullable<typeof seen.script>['calls']) => {
      const next = (await store.getRoutine(routineId))!.nextRunAt!;
      input.occurrenceId = occurrenceId = await due(next);
      input.attempt = (await store.startAdmissionAttempt({ occurrenceId, owner: 'heartbeat',
        invokeStartedAt: next, leaseUntil: next + 30_000 })).attempt;
      seen.script = { calls, reply: '' };
      await execute();
      assert.ok(!events.includes('workspace'));
    };
    try {
      if (scenario === 'missing receipt') t.mock.method(store, 'recordAgentReceipt', async () => ({}));
      if (scenario === 'lost delivery') {
        const write = store.recordAgentSettlement.bind(store);
        const mock = t.mock.method(store, 'recordAgentSettlement', async (...args: Parameters<typeof write>) => {
          await write(...args);
          throw new Error('lost checkpoint response');
        });
        await assert.rejects(execute, /lost checkpoint response/);
        mock.mock.restore();
      }
      if (scenario === 'lost dispatch') assert.equal(await execute(), 'resumable');
      if (coding === 'pause' || coding === 'disable') {
        await execute().catch(() => {});
      } else if (mode === 'stop' || boundary?.[1] === 'stopped' || scenario.endsWith('during tool')) {
        await execute().catch(() => {});
        assert.equal(lane.db.get("SELECT json_extract(engine_run_json, '$.stopPending') AS pending FROM routine_runs WHERE id = ?", occurrenceId)?.pending, 1);
        await drainEngineStops(state.routines, env, () => handle.abort());
      } else if (scenario === 'duplicate observer') {
        const outcomes = await Promise.all([execute(), execute()]);
        assert.ok(outcomes.includes('completed'));
      } else await execute();
      assert.ok(!events.includes('workspace'), events.join(' '));
      if (installationId) {
        if (mode === 'renew') {
          assert.equal(run().status, 'failed');
          assert.equal(renewals, 1);
          assert.equal(seen.starts, 0);
          assert.match(JSON.stringify(posts()), /could not renew the ChatGPT sign-in in time/);
          clockOffset = 61_000;
          await nextOccurrence([submit]);
          assert.equal(run().status, 'succeeded');
          assert.equal(renewals, 2);
          assert.equal(fees.size, 1);
          assert.equal(posts().length, 2);
          return;
        }
        if (historical || mode === 'route') {
          await nextOccurrence([submit]);
          await nextOccurrence([submit]);
          const paused = (await store.getRoutine(routineId))!;
          assert.equal(paused.pausedReason, 'consecutive_failures');
          assert.equal(paused.consecutiveFailures, 3);
          assert.equal(posts().length, historical ? 0 : 3);
          assert.equal(seen.starts + admitted.length + fees.size, 0);
          assert.equal((await config.getAgentScheduleReference(routineId))?.state, 'active');
          if (!historical) {
            assert.match(JSON.stringify(posts()[2]), /model provider needs setup/);
            assert.match(JSON.stringify(posts()[2]), /paused/i);
            return;
          }
          assert.equal((await store.listPendingRecoveryDeliveries(10)).length, 1);
          clockOffset = run().scheduledFor + 60_000 - Date.now();
          t.mock.method(state.routines, 'now', () => Date.now());
          const resume = async () => {
            configureWorkspaceSubscriptionEnrollment(async id => id === installationId);
            const result = await executeSlackScheduleCommand({
              kind: 'control', action: 'resume', actionKey: 'resume', itemId: 'resume', actorUserId: OWNER,
              routineId, expectedVersion: paused.version,
            }, { config, routines: localGatewayAppStores(state).routines, identity: lane.stores.identity, env, schedulingAvailable: true });
            assert.ok(result.effect === 'controlled' && result.routine.state === 'active');
          };
          if (mode === 'resumed') await resume();
          const sweep = () => drainRoutinePauseNotices({ store, env }, { resolveAccess, now: () => Date.now() + 3600_000 });
          assert.equal((await sweep()).settled, 1);
          assert.equal((await sweep()).scanned, 0);
          if (mode === 'stale') {
            assert.match(JSON.stringify(posts()), /paused scheduled work after repeated failures/);
            await resume();
          } else assert.equal(posts().length, 0);
          await nextOccurrence([submit]);
          assert.equal(run().status, 'succeeded');
          return;
        }
        if (boundary || rpcFailure) {
          assert.equal(fees.size, 0);
          assert.ok(!events.includes('inspect'));
          assert.doesNotMatch(JSON.stringify(posts()), /The total is 42/);
          if (boundary) {
            assert.equal(seen.spends, 1);
            assert.ok(changedAt !== undefined && checks.length > changedAt, JSON.stringify(events));
            assert.equal(checks[changedAt]!.nonce, undefined);
          }
          if (boundary?.[1] === 'stopped') {
            assert.equal(run().status, 'skipped');
            return;
          }
          const refusal = lane.db.get("SELECT json_extract(engine_run_json, '$.refusal.kind') AS reason FROM routine_runs WHERE id = ?", occurrenceId)?.reason;
          if (rpcFailure) {
            assert.equal(posts().length, 1);
            assert.doesNotMatch(JSON.stringify(posts()), /model provider needs setup/);
          }
          const actual = [refusal, run().failureClass, run().publicError];
          assert.deepEqual(actual, boundary?.[1] === 'member'
            ? ['member_inactive', 'creator_ineligible', 'The schedule Runs as member is no longer active.']
            : boundary?.[1] === 'agent' ? ['agent_changed', 'assignment_missing', 'The schedule Agent is unavailable.']
            : boundary?.[1] === 'revoked' ? ['route_changed', 'tool_failed', 'The model provider needs setup before this routine can run.']
            : [null, 'tool_failed', 'The routine could not complete safely.']);
          return;
        }
        if (mode === 'stop') {
          assert.ok(events.includes('inspect') && events.includes('release'));
          assert.equal(run().status, 'skipped');
          assert.equal(seen.spends, 1);
          assert.equal(posts().length + fees.size, 0);
          return;
        }
        if (mode === 'close') {
          assert.equal(run().failureClass, 'internal_error');
          assert.deepEqual(refunds, [admitted[0] + ':chickpea']);
          assert.equal(fees.size, 0);
          return;
        }
        const failed = mode !== 'look' && mode !== 'schedule' && mode !== 'default' && mode !== 'paused' && mode !== 'manual' && mode !== 'event' && mode !== 'no op';
        assert.equal(run().status, failed ? 'failed' : mode === 'no op' ? 'no_op' : 'succeeded',
          JSON.stringify([events, run().publicError, run().flueAgentSettlement]));
        assert.equal(await execute(), 'superseded');
        assert.equal(posts().length, mode === 'no op' ? 0 : 1, JSON.stringify(events));
        assert.equal(admitted.length, 1);
        assert.deepEqual([...fees], failed || mode === 'no op' ? [] : [[admitted[0], 'task']]);
        assert.ok(!events.includes('charge'));
        if (busy) {
          assert.equal(events.filter(e => e === 'claim').length, 2);
          assert.match(JSON.stringify(posts()), /The workspace's subscription was busy, so this run was skipped\./);
          assert.match(JSON.stringify(posts()), event ? /The trigger stays on/ : /The next run/);
          assert.deepEqual(await store.listUnreportedOperatorIncidents(), []);
          assert.equal(run().failureClass, 'capacity_limited');
          assert.equal((await store.getRoutineOrTrigger(routineId))!.consecutiveFailures, 0);
        } else if (failed) {
          assert.equal(run().failureClass, 'spend_limited');
        }
        if (mode === 'schedule') assert.equal(events.filter(event => event.startsWith('refused:')).length, 4);
        if (mode === 'monthly') assert.match(JSON.stringify(posts()), /150 hours of subscription time/);
        if (mode === 'limit') assert.match(JSON.stringify(posts()), engine === 'codex' ? /ChatGPT subscription has reached/ : /Claude subscription has reached/);
        if (mode === 'empty') {
          assert.ok(!events.some(kind => ['claim', 'release', 'prepare'].includes(kind)));
          assert.equal(seen.starts, 0);
          assert.deepEqual(seen.link, []);
        } else if (!failed) {
          assert.match(catalogs[0]!.instructions, /unavailable on this turn\. Running a command .* do it as usual\. Say so if requested\./);
          assert.doesNotMatch(catalogs[0]!.instructions, /say you need an API key for that and do the rest/);
          assert.ok(seen.spends > 0);
          assert.ok(checks.length >= 2 && checks.every(c => c.kind === 'occurrence' && !c.claimBy));
          assert.ok(!seen.catalogs.flat().some(name => name.startsWith('workspace_') || name === 'generate_image'));
          if (looking) {
            assert.match(catalogs[0]!.instructions, /image generation, and a second launch to repair files are unavailable on this turn\. Running a command .* do it as usual\. Say so if requested\./);
            assert.doesNotMatch(catalogs[0]!.instructions, /Read text files with read_slack_file|image generation and inspection|PDF page rendering/);
            assert.ok(!seen.catalogs.flat().includes('read_slack_file'));
            assert.deepEqual(seen.viewed[0]?.[1], { type: 'image', mimeType: 'image/jpeg', data: viewport.toString('base64') });
          }
          if (event) assert.deepEqual([...seen.catalogs[0]!].sort(), [...EVENT_RUN_TOOLS].sort());
        }
        return;
      }
      if (event) {
        assert.equal(run().status, 'succeeded', JSON.stringify(run().flueAgentSettlement));
        assert.equal(posts().length, 1);
        assert.deepEqual([...seen.catalogs[0]!].sort(), [...EVENT_RUN_TOOLS].sort());
        assert.equal(await execute(), 'superseded');
        return;
      }
      if (workspace && files) {
        const { workspaces, destroyed } = workspace;
        assert.deepEqual(seen.catalogs[0]?.filter(name => name.startsWith('workspace_')), WORKSPACE_DIRECT_TOOL_NAMES);
        const { instructions, reads } = catalogs[0]!;
        assert.match(instructions, /scheduled run starts with a fresh coding workspace/);
        assert.match(reads.find(tool => tool.name === 'workspace_open')!.description, /scheduled run starts with a fresh/);
        assert.doesNotMatch(JSON.stringify([instructions, reads]), /workspace_task|warm for follow-ups|warm or checkpointed/);
        const [first] = workspaces.values();
        assert.ok(first, JSON.stringify(seen.toolResults));
        assert.equal(first.running, false);
        assert.deepEqual(first.tasks, []);
        assert.deepEqual(first.endings, []);
        assert.equal(first.commands[0], clone);
        assert.deepEqual(destroyed, [...workspaces.keys()]);
        assert.equal(sandbox.grant(), undefined);
        assert.equal(seen.destroyed, 1);
        if (coding === 'repair') {
          assert.equal(run().status, 'succeeded');
          assert.equal(seen.catalogs.length, 2);
          assert.deepEqual(seen.catalogs[1], ['read', 'grep', 'glob', 'post_artifact', 'complete_file_delivery', submit.name]);
          assert.equal(posts().length, 1);
          assert.match(JSON.stringify(posts()[0]), /FTESTIMG0/);
          assert.deepEqual(files.uploads, [Buffer.from(binary)]);
          assert.deepEqual(files.completions, ['FTESTIMG0']);
          return;
        }
        if (coding === 'success' || coding === 'cap') {
          assert.equal(run().status, 'succeeded', JSON.stringify(run().flueAgentSettlement));
          assert.equal(posts().length, 1);
          assert.equal(await execute(), 'superseded');
          assert.equal((await usage.getOperation(occurrenceId))!.operation.credentialRefId, null);
          assert.deepEqual(events.filter(event => ['stop', 'erase', 'release', 'workspace destroy', 'reply'].includes(event)),
            ['stop', 'erase', 'release', 'workspace destroy', 'reply']);
          if (coding === 'success') {
            assert.deepEqual(first.commands, [clone, branch, 'npm test']);
            assert.deepEqual(first.writes, [checkout + '/main.txt']);
            assert.deepEqual(files.uploads, [Buffer.from(binary)]);
            assert.deepEqual(files.completions, ['FTESTIMG0']);
            assert.match(JSON.stringify(posts()[0]), /FTESTIMG0/);
            assert.match(seen.toolResults.join(' '), /fresh.*scheduled|scheduled.*fresh/i);
            assert.doesNotMatch(seen.toolResults.join(' '), /workspace_task|stays warm between requests/);
          }
          await nextOccurrence([...openAndClone, submit]);
          assert.equal(run().status, 'succeeded');
          assert.equal(workspaces.size, 2);
          assert.match(seen.toolResults.at(-2)!, /fresh/);
          const second = [...workspaces.values()][1]!;
          assert.equal(second.running, false);
          assert.deepEqual(second.commands, coding === 'cap' ? [] : [clone]);
          if (coding === 'cap') assert.match(seen.toolResults.at(-1)!, /session_cap.*monthly session limit/);
          assert.equal((await readMonthlySandboxSessions(lane.stores.settings, new Date())).count, coding === 'cap' ? 1 : 2);
          assert.deepEqual(destroyed, [...workspaces.keys()]);
          assert.equal(seen.destroyed, 2);
          assert.equal(sandbox.grant(), undefined);
          assert.equal(posts().length, 2);
          assert.doesNotMatch(JSON.stringify(posts()[1]), /FTESTIMG/);
          lane.db.run('UPDATE config_agent_schedule_references SET runs_as_membership_id=? WHERE schedule_id=?',
            lane.member.membership.id, routineId);
          const next = (await store.getRoutine(routineId))!.nextRunAt!;
          assert.equal((await store.claimDueSchedules({ now: next, owner: 'heartbeat', limit: 25 })).runs.length, 1);
          assert.equal(seen.launches.length, 2);
          return;
        }
        if (coding === 'pause' || coding === 'disable') assert.equal(run().status, 'skipped');
        else assert.equal(run().status, 'failed');
        if (coding === 'expiry') assert.ok(events.includes('abort'));
        if (coding === 'release') {
          assert.equal(posts().length, 0);
          assert.equal(run().failureClass, 'internal_error');
        } else if (coding !== 'failure') assert.equal(first.aborted, true);
        assert.doesNotMatch(JSON.stringify(posts()), /Never deliver|total is 42|FTESTIMG/);
        return;
      }
      if (images && files) {
        if (engine === 'codex') {
          assert.equal(imageGrants, 0);
          assert.deepEqual(files.uploads, []);
          assert.ok(seen.spends > 0);
          return;
        }
        const picture = (index: number) => ({ type: 'image', mimeType: 'image/png', data: files.outputs[index]!.toString('base64') });
        assert.equal(run().status, 'succeeded', JSON.stringify(run().flueAgentSettlement));
        const { reads, instructions } = catalogs[0]!;
        assert.match(instructions, /generate_image/);
        for (const name of ['generate_image', 'recover_image']) assert.ok(reads.some(tool => tool.name === name));
        const reader = reads.find(tool => tool.name === 'read_slack_file')!;
        assert.match(JSON.stringify(reader.inputSchema), /saved:/);
        assert.doesNotMatch(JSON.stringify(reader), /file:|offset|path/);
        assert.deepEqual(seen.viewed[0]?.[1], picture(0));
        const saved = seen.viewed[0]![0]!.text!.match(/saved:[a-f0-9-]{36}/g) ?? [];
        assert.equal(saved.length, 2);
        assert.equal(await execute(), 'superseded');
        assert.equal(posts().length, 1);
        for (const id of ['FTESTIMG0', 'FTESTIMG1']) assert.ok(JSON.stringify(posts()[0]).includes(id));
        assert.equal((await usage.getOperation(occurrenceId))!.operation.credentialRefId, null);
        await nextOccurrence([
          { name: 'read_slack_file', args: { file: saved[1]!, view: true } },
          { ...generate, args: { ...generate.args, inputs: [saved[0]!] } }, post('edit'),
        ]);
        assert.equal(run().status, 'succeeded');
        assert.deepEqual(seen.viewed[1]?.[1], picture(1));
        assert.deepEqual(files.edits, [files.outputs[0]]);
        assert.deepEqual(seen.viewed[2]?.[1], picture(2));
        assert.equal(posts().length, 2);
        assert.match(JSON.stringify(posts()[1]), /FTESTIMG2/);
        assert.equal(await execute(), 'superseded');
        for (const terminal of [post('edit'), { name: submit.name, args: { outcome: 'no_op', message: '' } }]) {
          await nextOccurrence([generate, terminal]);
          assert.equal(run().status, 'no_op');
          assert.doesNotMatch(JSON.stringify(run().flueAgentSettlement), /FTESTIMG/);
          assert.equal(posts().length, 2);
        }
        assert.deepEqual(files.requests, ['generations', 'edits', 'generations', 'generations']);
        assert.equal(imageGrants, 4);
        assert.deepEqual(files.uploads, files.outputs);
        assert.deepEqual(files.completions, files.outputs.map((_, i) => 'FTESTIMG' + i));
        assert.equal(sandbox.grant(), undefined);
        assert.equal(seen.destroyed, 4);
        return;
      }
      if (scenario === 'old claimer' || scenario === 'old executor') {
        assert.equal(seen.spends, 0);
        assert.equal(run().status, 'admitting');
        assert.ok(!events.includes('dispatch'));
        return;
      }
      if (scenario === 'subscription disconnected') {
        assert.deepEqual(events, ['standard']);
        assert.equal(run().status, 'failed');
        assert.ok(!events.includes('dispatch'));
        return;
      }
      if (scenario === 'old Agent' || scenario === 'old state' || scenario.startsWith('subscription disconnected at prepare')) {
        assert.ok(events.includes(scenario === 'old Agent' ? 'capability' : 'engine_prepare'));
        assert.ok(!events.includes('dispatch'));
        assert.equal(seen.spends, 0);
        assert.equal(run().status, 'failed');
        return;
      }
      assert.ok(events.includes('dispatch'), events.join(' '));
      if (scenario.startsWith('changed ') || ['missing receipt', 'old lookup', 'malformed signal'].includes(scenario)) {
        assert.ok(events.includes('engine_execution'), events.join(' ') + ' ' + run().status);
        assert.equal(seen.spends, 0);
        assert.equal(run().status, 'failed');
        return;
      }
      if (scenario === 'member appeared before permit') {
        assert.ok(checks.length > 1);
        assert.ok(!events.includes('claim'));
        assert.equal(seen.spends, 0);
        assert.equal(run().status, 'failed');
        return;
      }
      if (scenario === 'deadline') {
        assert.ok(events.includes('permit'));
        assert.equal(seen.spends, 0);
        assert.equal(run().status, 'failed');
        return;
      }
      assert.ok(seen.spends, events.join(' '));
      if (mode === 'stop' || scenario.endsWith('during tool')) {
        assert.ok(events.includes('inspect'));
        assert.equal(run().status, 'skipped');
        assert.equal(seen.spends, 1);
        assert.equal(posts().length, 0);
        return;
      }
      if (scenario === 'plain text') {
        assert.equal(seen.spends, 1);
        assert.equal(run().status, 'failed');
        assert.doesNotMatch(JSON.stringify(posts()), /Never deliver|total is 42/);
        return;
      }
      if (scenario === 'plan refusal') {
        assert.equal(run().failureClass, 'spend_limited');
        await execute();
        assert.equal(posts().length, 1);
        assert.match(JSON.stringify(posts()), /this workspace is out of usage\. It runs again on schedule once usage is added\./);
        seen.limit = false;
        const next = (await store.getRoutine(routineId))!.nextRunAt!;
        input.occurrenceId = occurrenceId = await due(next);
        await store.startAdmissionAttempt({ occurrenceId, owner: 'heartbeat', invokeStartedAt: next, leaseUntil: next + 30_000 });
        await execute();
        assert.equal(run().status, 'succeeded');
        assert.equal(posts().length, 2);
        assert.equal(lane.wire().filter(entry => entry.method === 'chat.update').length, 1);
        return;
      }
      if (['stop', 'erase', 'release', 'no op erase', 'cleanup never confirmed'].includes(scenario)) {
        assert.equal(seen.spends, 1);
        assert.equal(run().failureClass, 'internal_error');
        assert.equal(run().status, 'failed');
        assert.equal(run().flueAgentSettlement?.outcome, 'failed');
        assert.equal(posts().length, 0);
        if (scenario === 'cleanup never confirmed') {
          assert.ok(seen.erased > 0);
          assert.ok(events.filter(kind => kind === 'erase').length > 1);
          assert.ok(seen.destroyed > 1);
        }
        return;
      }
      assert.equal(run().status, scenario === 'no op' ? 'no_op' : 'succeeded', JSON.stringify(run().flueAgentSettlement));
      assert.equal(posts().length, scenario === 'no op' ? 0 : 1);
      if (posts().length) {
        assert.equal(posts()[0]!.body.channel, channelId);
        if (direct) assert.equal(posts()[0]!.body.thread_ts, destination!.threadTs);
        assert.match(JSON.stringify(posts()), /The total is 42/);
      }
      if (scenario === 'channel' || scenario === 'direct Codex') {
        const ordinaryPost = renderRoutineDelivery(submit.args.message, {
          agentId: AGENT, agentName: 'Sprout', modelLabel: model,
        });
        const footer = ordinaryPost.blocks!.at(-1)!;
        assert.equal(footer.type, 'context');
        assert.equal(footer.elements[0]?.text, `Sprout | ${model} | Scheduled`);
        assert.deepEqual((posts()[0]!.body.blocks as unknown[]).at(-1), footer);
      }
      if (scenario === 'memory save') assert.equal(state.memory.getAgentMemory(AGENT).body, '42');
      if (scenario.startsWith('edited before claim')) {
        assert.match(JSON.stringify(run().flueAgentEnvelope?.initialData), /Use metric units/);
      }
      if (scenario === 'channel') {
        const report = seen.launches[0]!.report();
        assert.match(report.stdin, /<signal type="schedule".*\n.*unattended/s);
        assert.match(report.stdin, /Report the total/);
        assert.equal(report.env.CLAUDE_CODE_OAUTH_TOKEN, seen.launches[0]!.placeholder);
        for (const tool of ['inspect_memory', 'update_agent_memory', 'read_slack_canvas', 'recover_image', submit.name]) {
          assert.ok(report.listed.includes(tool), tool);
        }
        assert.ok(!report.listed.some(name => /^(workspace_|generate_image|stream_answer|apply_workspace_changes)/.test(name)));
      }
      if (scenario === 'guard and ordinary') {
        const listed = seen.launches[0]!.report().listed.map(name => name.replace(/^cp_\d+_/, ''));
        assert.ok(ordinary.includes('browser_look') && ordinary.includes('browser_snapshot'));
        assert.deepEqual(listed.sort(), [...ordinary, 'recover_image'].sort());
        assert.deepEqual(seen.viewed[0]?.[1], { type: 'image', mimeType: 'image/jpeg', data: viewport.toString('base64') });
      }
      if (scenario === 'Codex look') {
        assert.ok(checks.length > 1 && checks[0]!.claimBy);
        assert.ok(checks.slice(1).every(request => !request.claimBy));
        assert.deepEqual(seen.viewed[0]?.[1], { type: 'image', mimeType: 'image/jpeg', data: viewport.toString('base64') });
      }
      if (scenario === 'memory replacement') {
        assert.match(seen.launches[0]!.report().stdin, /Previously 37/);
        assert.doesNotMatch(JSON.stringify(seen.launches[1]!.report().resume), /Previously 37/);
      }
      assert.equal(seen.spends, scenario === 'file correction' || scenario === 'file continuation' ? 4 : before.length + 1);
      assert.equal(seen.launches.length, scenario === 'memory replacement' || scenario === 'file continuation' ? 2 : 1);
      if (recovery || scenario === 'rejected tool') {
        assert.equal(posts().length, 1);
        assert.match(seen.toolResults[0]!, /not found/);
        assert.equal(run().toolCallCount, 0);
        assert.equal(run().sideEffects?.uncertainWrites, 0);
      }
      if (scenario === 'memory replacement' || scenario === 'Codex look' || scenario === 'rejected tool' || recovery) {
        const first = JSON.parse(String(lane.db.get('SELECT engine_run_json FROM routine_runs WHERE id=?', occurrenceId)!.engine_run_json)).firstJobId;
        const ids = lane.db.all("SELECT request_id FROM usage_model_requests WHERE purpose='reply' ORDER BY rowid");
        assert.deepEqual(ids.map(row => row.request_id), seen.reports.map((_, i) => i ? first + ':' + (i + 1) : first));
      }
      const cleanup = ['stop', 'erase', 'release'].flatMap(kind =>
        scenario.startsWith('lost ' + kind + ' ') ? [kind, kind] : [kind]);
      assert.deepEqual(seen.link.slice(-cleanup.length), cleanup);
      const detail = (await usage.getOperation(occurrenceId))!;
      assert.equal(detail.measurements.length, 1);
      assert.equal(detail.measurements[0]!.providerRoute, engine);
      if (hosted) {
        assert.ok(checks.length > 0);
        assert.equal((run().flueAgentEnvelope?.initialData as { runtimePlan: { model: string } }).runtimePlan.model, model);
      }
      assert.equal(detail.operation.credentialRefId, null);
      assert.equal(detail.operation.requesterMembershipId, payer);
      assert.equal(await execute(), 'superseded');
      if (once) assert.equal((await store.getRoutine(routineId))!.state, 'completed');
      if (scenario === 'recurring') {
        const next = (await store.getRoutine(routineId))!.nextRunAt!;
        input.occurrenceId = occurrenceId = await due(next);
        await store.startAdmissionAttempt({ occurrenceId, owner: 'heartbeat', invokeStartedAt: next, leaseUntil: next + 30_000 });
        await execute();
        assert.equal(run().status, 'succeeded');
        assert.equal(posts().length, 2);
        assert.equal(seen.launches.length, 2);
        assert.notEqual(seen.launches[0]!.placeholder, seen.launches[1]!.placeholder);
        assert.equal((await usage.getOperation(occurrenceId))!.operation.credentialRefId, null);
        assert.ok(!events.includes('workspace'));
      }
    } finally {
      await runtime.stop();
      for (const stop of dispose) await stop();
      useOfflineEngineLaneForTests(undefined);
    }
  }));
}
