import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';

// @ts-expect-error Deployment tooling is JavaScript.
import { mainSecretMutation, nativeEngineCommand, runChild } from '../scripts/native-engine-deploy.mjs';
// @ts-expect-error Deployment tooling is JavaScript.
import { beginEnvironmentDeployment, completeEnvironmentDeployment, preflightEnvironmentMutation, readEnvironmentDeployReceipt } from '../scripts/lib/environment-preflight.mjs';
// @ts-expect-error Deployment tooling is JavaScript.
import { assertLiveEnvironmentClaim, claimEnvironment } from '../scripts/lib/environment-registry.mjs';
import { authority, DEAD_PID, fixture, git, localContract } from './environment-preflight.fixture.ts';
import { jobFor, setup, startCommand, turn } from './fixtures/engine-container.ts';

const now = 1_800_000_000_000;
const account = 'a'.repeat(32);
const id = 'b'.repeat(32);
const lane = 'chickpea-cobalt-live';
const name = lane + '-native-engine';
const app = name + '-app';
const tag = 'engine-' + now.toString(36);
const repository = 'registry.cloudflare.com/' + account + '/' + app;
const digest = 'sha256:' + '1'.repeat(64);
const image = repository + '@' + digest;
const shownImage = app + '@' + digest;
const containers = (engine = image) => [{ name: app, class_name: 'NativeEngine', images: { engine } }];
const runtime = { migration_tag: 'v2', compatibility_date: '2026-09-30',
  compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'], usage_model: 'standard' };
const placeholder = 'disabled-parked-native-engine';
const token = Buffer.alloc(32, 7).toString('base64url');
const codexSwitch = 'CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED';
const codexSecret = 'NATIVE_ENGINE_CODEX_AUTH';
const secret = 'CHICKPEA_ENGINE_TRANSPORT_KEY';
const vars = {
  CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(now + 86_400_000),
  CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine: 'claude-code' }]),
};
const fixtureVars = { CHICKPEA_ENGINE_LOG_PROBE: '1' };
const inert = { CHICKPEA_TENANCY: 'standalone', CHICKPEA_NATIVE_ENGINES: '[]', CHICKPEA_ENGINE_UNTIL: '0' };
const auth = ['auth', 'token', '--json'];
const list = ['containers', 'images', 'list', '--json', '--filter', '^(' + account + '/)?' + app + '$'];
const logging = { enabled: true, redact_query_string: true, logs: { enabled: true, invocation_logs: false, head_sampling_rate: 1 }, traces: { enabled: false } };
const application = { name: app, scheduling_policy: 'durable_object' };

function harness(t: TestContext) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'engine-test-')));
  t.after(() => {
    try {
      assert.equal(existsSync(join(directory, 'target.lock')), false);
      const runs = join(directory, 'runs');
      if (existsSync(runs)) for (const entry of readdirSync(runs)) {
        assert.deepEqual(JSON.parse(readFileSync(join(runs, entry), 'utf8')), {
          record: 'header', schemaVersion: 'chickpea-live-journal/v1', seq: 0, runId: entry.slice(0, -6),
        });
      }
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });
  writeFileSync(join(directory, 'native-engine-secret-status.json'),
    JSON.stringify({ name, id: 'version-companion', parked: false }), { mode: 0o600 });
  const file = join(directory, 'plan.json');
  writeFileSync(file, JSON.stringify({ [secret]: token }), { mode: 0o600 });
  const registration = {
    evidenceRoot: directory, target: 'cobalt', role: 'branch', workerName: lane, authDatabaseId: 'db', servingVersion: 'version-main',
    bindingIdentities: { TAG_STATE: 'state' }, schemaGeneration: 'v12',
  };
  const state = {
    probe: false, failProbe: false, staleProbeSettings: false, authorityLag: 0, authorityCalls: 0, pendingIntent: false, changedIntent: false, wrongAuthority: false, loseWhileWaiting: false,
    retainSecrets: false, staleRing: [] as string[], companionVersion: 'version-companion', failedRemoval: '',
    mainCodex: false, keepCodex: false, keepSwitch: false, keepRing: false, wrongRing: false, censusVersion: '', censusEmpty: true, ring: [] as string[], codex: '', puts: [] as string[], expectedAuth: '',
    migration: 'v2', missingTag: false, ownerClass: 'EngineOwner', ownerId: 'c'.repeat(32), ownerScript: name, omitOwner: false,
    expiresAt: now + 2 * 86_400_000, remaining: 86_400_000, moved: false, changedAfterUpload: false,
    sharedEnd: Infinity, buildMs: 0, lateUpload: false, ignoreSignal: false, lost: false, signalStep: 'deploy',
    onlyListed: false, dropped: false, lag: false, missing: false, signal: '', stderr: token, badImage: '', failPark: false, failedKey: '', failSettings: false, failDelete: false, duplicate: false,
    otherBinding: false, wrongService: false, routes: vars.CHICKPEA_NATIVE_ENGINES, rotateAfterListing: false,
    appDetail: {} as Record<string, unknown>,
    settings: { observability: structuredClone(logging), annotations: {}, compatibility_date: runtime.compatibility_date, compatibility_flags: runtime.compatibility_flags,
      logpush: false, placement: {}, tags: [], tail_consumers: [], usage_model: runtime.usage_model } as Record<string, unknown>,
    containers: containers() as ReturnType<typeof containers> | undefined,
    exists: true, app: true, wrongId: false, keepApp: false, name, appName: app, policy: 'durable_object', namespace: id,
    tags: [tag], listingLags: 0, repo: app, exposed: false, bound: false, mainMember: '', mainOperator: false, mainKey: secret, leftover: false, ended: false, rotated: false,
    version: registration.servingVersion, nonce: 'nonce', vars, failUpload: false, failPush: false,
    configPath: '', context: '', upload: '', uploadedValue: '', clock: now,
  };
  const env: NodeJS.ProcessEnv = {
    CHICKPEA_DEPLOY_TARGET: 'cobalt', CLOUDFLARE_ACCOUNT_ID: account, WRANGLER_CI_OVERRIDE_NAME: lane,
    NODE_OPTIONS: '--untrusted', CLOUDFLARE_API_BASE_URL: 'https://invalid.example', OTHER: token,
    CHICKPEA_DEPLOY_SECRETS_FILE: file,
    CHICKPEA_NATIVE_ENGINES: vars.CHICKPEA_NATIVE_ENGINES, CHICKPEA_ENGINE_UNTIL: vars.CHICKPEA_ENGINE_UNTIL,
  };
  const authorityPrefix = 'CHICKPEA_ENV_' + registration.target.toUpperCase() + '_LIVE_AUTHORITY';
  env[authorityPrefix + '_URL'] = 'https://example.invalid/census';
  env[authorityPrefix + '_READ_TOKEN'] = 'fabricated';
  const calls: string[][] = [];
  const events: unknown[] = [];
  const mutations: string[] = [];
  const output: unknown[] = [];
  const window = {
    remainingMs: () => state.remaining,
    ended: () => state.ended,
    commit(receipt: unknown) { assert.equal(receipt, null); events.push('commit'); },
    abort() { events.push('close'); },
  };
  const exited = Promise.withResolvers<number>();
  const signals = Object.assign(new EventEmitter(), { exitCode: 0, exit(code: number) {
    signals.emit('exit', code);
    exited.resolve(code);
  } });
  const tools = {
    async probeLogs(input: { name: string }) {
      assert.equal(input.name, name);
      assert.ok(state.upload);
      events.push('probe');
      state.probe = false;
      if (state.failProbe) throw new Error('probe failed');
    },
    signals, holdUntil: () => state.sharedEnd,
    sleep: async (ms: number) => {
      state.clock += ms;
      if (state.loseWhileWaiting) state.lost = true;
      events.push('poll');
      state.lag = false;
      state.staleRing = [];
      if (state.listingLags > 0 && --state.listingLags === 0) state.tags = [];
    },
    beginMain: async () => {
      const intentDigest = 'test-intent';
      if (state.pendingIntent) writeFileSync(join(directory, 'deploy-intent.json'),
        JSON.stringify({ intentDigest }), { mode: 0o600 });
      return {
        intentDigest, recheck: () => events.push('main fence'),
        complete: (version: string) => {
          if (state.authorityLag || state.wrongAuthority) throw Object.assign(new Error(), { code: 'LIVE_AUTHORITY_BRIDGE_UNAVAILABLE' });
          events.push('receipt ' + version);
          registration.servingVersion = version;
        },
      };
    },
    reconcileMain: async () => {
      events.push('reconcile');
      assert.equal(state.authorityLag, 0);
      rmSync(join(directory, 'deploy-intent.json'));
      registration.servingVersion = state.version;
      return true;
    },
    env, now: () => state.clock, print: (value: unknown) => output.push(value),
    claim: (_target: string, options: { ownerHeadMayMove: boolean }) => {
      if (state.lost) throw new Error('CLAIM_OWNER_MISMATCH');
      if (state.moved && !options.ownerHeadMayMove) throw new Error('CLAIM_REVISION_MISMATCH');
      return { claim: { leaseNonce: state.nonce, claimedRevision: 'head', target: 'cobalt', expiresAt: new Date(state.expiresAt).toISOString() }, registration };
    },
    lease: () => events.push('lease'), checkIdle: (_target: string, options: { ownerHeadMayMove: boolean }) => {
      if (state.moved && !options.ownerHeadMayMove) throw new Error('CLAIM_REVISION_MISMATCH');
      if (existsSync(join(directory, 'deploy-intent.json'))) throw new Error('UNRESOLVED_VERIFIER_INTENT');
      events.push('idle');
    },
    openWindow: (options: { preserveIntent: boolean }) => {
      if (!state.leftover) assert.ok(existsSync(join(directory, 'target.lock')));
      events.push(options);
      return window;
    },
    admit: () => {
      if (state.moved) throw new Error('QA_SOURCE_REMOTE_UNAVAILABLE');
      return 'candidate';
    },
    recheck: (candidate: string) => {
      if (state.moved) throw new Error('QA_SOURCE_BEHIND_MAIN');
      assert.equal(candidate, 'candidate');
    },
    async child(binary: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; stdio: string[] }, active: unknown, interruption: AbortSignal) {
      const configPath = join(options.cwd, 'wrangler.json');
      assert.ok(!configPath.startsWith(process.cwd() + '/'));
      assert.equal(binary, process.execPath);
      assert.equal(args[0], resolve('node_modules/wrangler/bin/wrangler.js'));
      assert.deepEqual(args.slice(-2), ['--config', configPath]);
      assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
      assert.deepEqual(options.env, {
        ...(args[1] === 'whoami' ? {} : { CLOUDFLARE_ACCOUNT_ID: account }),
        WRANGLER_WRITE_LOGS: 'false', WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_SANITIZE: 'true', NO_COLOR: '1',
      });
      const config = JSON.parse(readFileSync(configPath, 'utf8'));
      assert.ok(!JSON.stringify({ args, options, config }).includes(token));
      assert.equal(statSync(configPath).mode & 0o077, 0);
      state.configPath = configPath;
      const command = args.slice(1, -2);
      calls.push(command);
      if (command[0] !== 'deploy') assert.deepEqual(config, command[0] === 'whoami' ? { name } : { name, account_id: account });
      if (state.signal && command.includes(state.signalStep)) {
        const fake = Object.assign(new EventEmitter(), { pid: 42, stdout: new PassThrough(), stderr: new PassThrough() });
        const result = runChild(binary, args, options, undefined, interruption, {
          start: (_bin: string, _args: string[], opts: { detached: boolean }) => { assert.ok(opts.detached); return fake; },
          graceMs: state.ignoreSignal ? 5 : 5000,
          kill: (pid: number, signal: string) => {
            assert.equal(pid, -fake.pid);
            events.push(signal);
            if (state.ignoreSignal && signal !== 'SIGKILL') return;
            setImmediate(() => {
              if (state.lateUpload) state.uploadedValue = token;
              events.push('child closed');
              fake.emit('close', state.lateUpload ? 0 : null, signal);
            });
          },
        });
        if (command[0] === 'deploy') {
          state.upload = command[2]!;
          assert.ok(existsSync(state.upload));
        }
        signals.emit(state.signal);
        return result;
      }
      if (command[0] === 'whoami') return { status: 0, stdout: JSON.stringify({ accounts: [{ id: account }] }) };
      if (command[0] === 'auth') return { status: 0, stdout: JSON.stringify({ type: 'oauth', token: 'fake-cloudflare' }) };
      assert.equal(active, command[2] === 'list' ? undefined : window);
      if (command[1] === 'build') {
        state.context = command[2]!;
        assert.deepEqual(readdirSync(state.context).sort(), ['Dockerfile', 'daemon.mjs', 'daemon.sha256', 'pdf-page.c']);
        for (const entry of readdirSync(state.context)) assert.ok(!readFileSync(join(state.context, entry)).includes(token));
        if (state.rotated) state.nonce = 'changed';
      } else if (command[1] === 'push') {
        state.clock += state.buildMs;
        return { status: 0, stdout: tag + ': digest: ' + digest + ' size: 123\nPushed image: ' +
          (state.failPush ? repository + '-wrong' : repository) + ':' + tag + '\n' };
      } else if (command[0] === 'deploy') {
        state.upload = command[2]!;
        assert.equal(statSync(state.upload).mode & 0o077, 0);
        const payload = JSON.parse(readFileSync(state.upload, 'utf8'));
        assert.deepEqual(Object.keys(payload), [secret]);
        state.uploadedValue = payload[secret];
        assert.deepEqual(config, {
          name, account_id: account, main: resolve(state.probe ? 'scripts/fixtures/native-engine-log-worker.mjs' : 'src/sandbox/native/engine-worker.ts'),
          compatibility_date: '2026-09-30', compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'],
          workers_dev: false, preview_urls: false, routes: [],
          observability: logging,
          logpush: false, tail_consumers: [], streaming_tail_consumers: [], upload_source_maps: false,
          ...(env.CHICKPEA_ENGINE_INSTANCE === undefined ? {} : {
            define: { CHICKPEA_ENGINE_INSTANCE: JSON.stringify(env.CHICKPEA_ENGINE_INSTANCE) },
          }),
          vars: { ...vars, ...(state.probe ? fixtureVars : {}), ...(env[codexSwitch] ? { [codexSwitch]: 'on' } : {}), CHICKPEA_NATIVE_ENGINES: env.CHICKPEA_NATIVE_ENGINES!, CHICKPEA_ENGINE_UNTIL: String(Math.min(Number(env.CHICKPEA_ENGINE_UNTIL), state.expiresAt,
            state.sharedEnd, state.clock + 86_400_000)) },
          durable_objects: { bindings: [{ name: 'ENGINE', class_name: 'NativeEngine' }, { name: 'ENGINE_OWNER', class_name: 'EngineOwner' }] },
          migrations: [{ tag: 'v1', new_sqlite_classes: ['NativeEngine'] }, { tag: 'v2', new_sqlite_classes: ['EngineOwner'] }],
          containers: [{ name: app, class_name: 'NativeEngine', scheduling_policy: 'durable_object',
            images: { engine: { image } }, observability: { logs: { enabled: false } } }],
        });
        state.migration = 'v2';
        state.vars = config.vars;
        state.containers = containers(state.badImage || image);
        state.exists = state.app = true;
        if (state.changedAfterUpload) state.moved = true;
        if (state.failUpload) return { status: 1, stdout: token, stderr: state.stderr };
      } else if (command[2] === 'list') {
        if (state.rotateAfterListing) state.nonce = 'rotated';
        return { status: 0, stdout: JSON.stringify(state.tags.length ? [{ name: state.repo, tags: state.tags }] : []) };
      } else if (command[2] === 'delete') {
        mutations.push(command[3]!);
        if (!state.listingLags) state.tags = state.tags.filter(value => app + ':' + value !== command[3]);
      } else assert.fail('unexpected child');
      return { status: 0, stdout: token };
    },
    async fetchImpl(url: string, init: RequestInit) {
      if (url === 'https://example.invalid/census') {
        assert.equal(init.redirect, 'error');
        const headers = new Headers(init.headers);
        assert.equal(headers.get('Authorization'), 'Bearer fabricated');
        if (!headers.has('X-Chickpea-Member-Cleanup')) {
          state.authorityCalls++;
          if (state.authorityLag && --state.authorityLag) {
            if (state.authorityLag === 1) return Response.json({ target: registration.target,
              transportAuthority: { versionId: registration.servingVersion, healthy: true } });
            return Response.json({ stage: 'session_version' }, { status: 503 });
          }
          return Response.json({ target: state.wrongAuthority ? 'other' : registration.target,
            transportAuthority: { versionId: state.version, healthy: true } });
        }
        if (state.changedIntent) writeFileSync(join(directory, 'deploy-intent.json'), JSON.stringify({ intentDigest: 'other' }));
        return Response.json({ version: state.censusVersion || state.version, target: registration.target, empty: state.censusEmpty });
      }
      const base = 'https://api.cloudflare.com/client/v4/accounts/' + account;
      assert.ok(url.startsWith(base + '/'));
      assert.deepEqual(init.headers, { Authorization: 'Bearer fake-cloudflare', ...(init.method === 'PUT' && { 'Content-Type': 'application/json' }) });
      assert.equal(init.redirect, 'error');
      const path = url.slice(base.length);
      const ok = (result: unknown) => Response.json({ success: true, result });
      if (init.method === 'PUT') {
        mutations.push(path);
        assert.equal(path, '/workers/scripts/' + name + '/secrets');
        const key = String(JSON.parse(String(init.body)).name);
        assert.ok([secret, codexSecret, ...state.ring].includes(key));
        state.puts.push(key);
        assert.deepEqual(JSON.parse(String(init.body)), { name: key, type: 'secret_text', text: placeholder });
        if (state.signal) {
          assert.equal(events.at(-1), 'child closed');
          assert.equal(existsSync(state.upload), false);
        }
        if (state.missing) return Response.json({ success: false }, { status: 404 });
        if (state.failPark || state.failedKey === key) return Response.json({ success: false }, { status: 403 });
        if (key === secret) state.uploadedValue = placeholder;
        else if (key === codexSecret) state.codex = placeholder;
        state.containers = undefined;
        return ok({});
      }
      if (init.method === 'PATCH') {
        mutations.push(path);
        assert.equal(path, '/workers/scripts/' + name + '/settings');
        assert.ok(init.body instanceof FormData);
        const patch = JSON.parse(String(init.body.get('settings')));
        const retained = patch.bindings.some((item: { name: string }) => item.name === codexSecret);
        const parkedVars = 'CHICKPEA_ENGINE_LOG_PROBE' in state.vars ? { ...inert, ...fixtureVars } : inert;
        assert.deepEqual(patch, { bindings: [
          { type: 'durable_object_namespace', name: 'ENGINE', class_name: 'NativeEngine' },
          ...(state.migration === 'v2' ? [{ type: 'durable_object_namespace', name: 'ENGINE_OWNER', class_name: 'EngineOwner' }] : []),
          { name: secret, type: 'secret_text', text: placeholder },
          ...(retained ? [{ name: codexSecret, type: 'secret_text', text: placeholder }] : []),
          ...Object.entries(parkedVars).map(([name, text]) => ({ name, type: 'plain_text', text })),
        ] });
        if (state.failSettings) return Response.json({ success: false }, { status: 400 });
        if (!state.dropped) {
          state.vars = state.keepSwitch ? { ...parkedVars, ...{ [codexSwitch]: 'on' } } : parkedVars;
          if (!state.retainSecrets && !state.keepRing) state.ring = [];
          if (!retained && !state.retainSecrets && !state.keepCodex) state.codex = '';
        }
        state.containers = undefined;
        return ok({});
      }
      if (init.method === 'DELETE') {
        mutations.push(path);
        if (path === '/containers/applications/' + id) state.app = state.keepApp;
        else if (path === '/workers/services/' + name + '?force=false') {
          if (state.failDelete) return Response.json({ success: false }, { status: 409 });
          state.exists = false;
        } else if (path.startsWith('/workers/scripts/' + name + '/secrets/')) {
          const key = path.split('/').at(-1)!;
          if (state.failedRemoval === key) return Response.json({ success: false }, { status: 403 });
          if (key === codexSecret && state.codex) {
            if (!state.keepCodex) state.codex = '';
          } else if (state.ring.includes(key)) {
            if (state.lag) state.staleRing.push(key);
            if (!state.keepRing) state.ring = state.ring.filter(slot => slot !== key);
          } else return new Response(null, { status: 404 });
          state.companionVersion += '-removed';
        } else if (path === '/workers/scripts/' + lane + '/secrets/' + state.mainKey) {
          state.leftover = false;
          state.version = 'updated-main';
        }
        else assert.fail('unexpected delete');
        return ok({});
      }
      assert.equal(init.method, 'GET');
      if (path === '/workers/services/' + name && state.missingTag) return Response.json({ success: false }, { status: 503 });
      if (path === '/workers/services/' + name) return state.exists
        ? ok({ id: state.name, default_environment: { environment: 'production', script: { migration_tag: state.migration } } })
        : Response.json({ success: false, errors: [{ code: 10090 }] }, { status: 404 });
      const companionBindings = [
        ...(state.migration === 'v2' && !state.omitOwner ? [{ name: 'ENGINE_OWNER', type: 'durable_object_namespace',
          class_name: state.ownerClass, namespace_id: state.ownerId, script_name: state.ownerScript }] : []),
        { name: 'ENGINE', type: 'durable_object_namespace', class_name: 'NativeEngine', namespace_id: id, script_name: name },
        { name: secret, type: 'secret_text', text: token },
        ...[...state.ring, ...state.staleRing].map(name => ({ name: state.wrongRing && name.endsWith('_FIXTURE')
          ? 'CHICKPEA_CREDENTIAL_KEY_ENGINE_OTHER' : name, type: 'secret_text' })),
        ...(state.codex ? [{ name: codexSecret, type: 'secret_text' }] : []),
        ...Object.entries(state.vars).map(([key, text]) => ({ type: 'plain_text', name: key, text })),
      ];
      if (path === '/workers/scripts/' + name + '/settings') return ok({ ...state.settings,
        bindings: state.staleProbeSettings ? companionBindings.filter(item => item.name !== 'CHICKPEA_ENGINE_LOG_PROBE') : companionBindings });
      if (path === '/containers/applications/' + id) return ok({ id, name: state.wrongId ? 'other' : app, ...state.appDetail });
      if (path === '/containers/applications?name=' + app) return ok(state.app ? Array(state.duplicate ? 2 : 1).fill({
        id, name: state.appName, scheduling_policy: state.policy, durable_objects: { namespace_id: state.namespace },
      }) : []);
      if (path === '/workers/scripts/' + lane + '/secrets') return ok(state.onlyListed || state.bound ? [{ name: state.mainKey }] : []);
      const mainBindings = [
        { type: 'd1', id: 'db', name: 'AUTH_DB' },
        { name: 'TAG_STATE', type: 'durable_object_namespace', class_name: 'TagStateStore', namespace_id: 'state' },
        ...(state.leftover || state.lag || state.bound ? [{ name: state.mainKey, type: 'secret_text', text: token }] : []),
        ...(state.mainMember ? [
          { name: 'CHICKPEA_ENGINE_MEMBER_KEY_ID', type: 'plain_text', text: state.mainMember },
          { name: 'CHICKPEA_CREDENTIAL_KEY_' + state.mainMember.toUpperCase(), type: 'secret_text' },
        ] : []),
        ...(state.mainCodex ? [{ name: codexSwitch, type: 'plain_text', text: 'on' }] : []),
        ...(state.mainOperator ? [{ name: 'CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED', type: 'plain_text', text: 'on' }] : []),
        ...(state.bound ? [{ name: 'ENGINE' }, { name: 'CHICKPEA_NATIVE_ENGINES', type: 'plain_text', text: state.routes }] : []),
        ...(state.otherBinding ? [{ name: 'OTHER', script_name: name }] : []),
        ...(state.wrongService ? [{ name: 'OTHER', service: name }] : []),
      ];
      if (path === '/workers/scripts/' + lane + '/settings') return ok({ bindings: mainBindings });
      for (const worker of [lane, name]) {
        const version = worker === lane ? state.version : state.companionVersion;
        if (path === '/workers/scripts/' + worker + '/deployments' && state.moved && !state.changedAfterUpload) return ok({});
        if (path === '/workers/scripts/' + worker + '/deployments') return ok({ deployments: [{ versions: [{ percentage: 100, version_id: version }] }] });
        if (path === '/workers/scripts/' + lane + '/versions/' + registration.servingVersion && state.version !== registration.servingVersion) {
          // Park can still identify the account by the prior deployment after a DELETE.
          if (state.version === 'updated-main') return ok({ id: registration.servingVersion });
          return Response.json({ success: false }, { status: 404 });
        }
        if (path === '/workers/scripts/' + worker + '/versions/' + version) return ok({ id: version, resources: {
          bindings: worker === lane ? mainBindings : companionBindings,
          script_runtime: { ...runtime, containers: state.containers },
        } });
      }
      const service = '/workers/services/' + name + '/environments/production';
      if (path === service + '/subdomain') return ok({ enabled: false, previews_enabled: false });
      if (path === service + '/routes') return ok(state.exposed ? [{}] : []);
      if (path === '/workers/domains/records?page=0&per_page=5&service=' + name + '&environment=production') return ok([]);
      assert.fail('Unexpected read ' + path);
    },
  };
  t.after(() => {
    assert.ok(!JSON.stringify({ output, calls, events, mutations }).includes(token));
    for (const path of [state.context, state.configPath, state.upload]) if (path) assert.equal(existsSync(path), false);
  });
  const run = (action: string, ...extra: string[]) => Promise.race([exited.promise, nativeEngineCommand(
    [action, ...extra], tools)]);
  return { run, file, directory, signals, env, state, calls, events, output, mutations, registration };
}

test('plan reads the hold without opening a mutation window, calling Worker APIs, staging files or printing the key', async t => {
  const h = harness(t);
  await h.run('plan');
  assert.ok(JSON.stringify(h.output).includes('"transportKeySupplied":true'));
  assert.deepEqual([h.calls, h.events, h.mutations], [[], [], []]);
  assert.match(JSON.stringify(h.output), /chickpea-cobalt-live-native-engine-app/);
});

test('deploy keeps credentials out of children, config, output and image while pinning only the claimed repository', async t => {
  const h = harness(t);
  h.state.app = h.state.exists = false;
  delete h.env.CLOUDFLARE_ACCOUNT_ID;
  await h.run('deploy');
  assert.deepEqual(h.calls, [
    ['whoami', '--json'], auth, ['containers', 'build', h.state.context, '--tag', app + ':' + tag],
    ['containers', 'push', app + ':' + tag], ['deploy', '--secrets-file', h.state.upload],
  ]);
  assert.equal(h.state.uploadedValue, token);
  assert.deepEqual(h.events.slice(0, 2), ['lease', 'idle']);
  assert.ok(h.events.includes('commit'));
  assert.equal(h.events.at(-1), 'close');
});

test('only a deploy preflight can replace a legacy logs-off companion', async t => {
  const h = harness(t);
  h.state.settings.observability = { enabled: false, logs: { enabled: false, invocation_logs: false }, traces: { enabled: false } };
  await assert.rejects(h.run('verify'), /redeploy the companion/i);
  // Keeping the old settings after upload must still fail.
  await assert.rejects(h.run('deploy'), /observability.*Automatic park succeeded/s);
  assert.ok(h.state.upload);
});

test('post-deploy readback requires Worker lines alone and automatically parks on drift', async t => {
  for (const observability of [undefined, {}, { ...logging, enabled: false }, { ...logging, logs: { enabled: true } },
    { ...logging, logs: { enabled: false, invocation_logs: false } }, { ...logging, logs: { enabled: true, invocation_logs: true } },
    { ...logging, traces: {} }, { ...logging, traces: { enabled: true } }]) {
    const h = harness(t);
    h.state.exists = h.state.app = false;
    h.state.settings.observability = observability;
    await assert.rejects(h.run('deploy'), /settings.observability.*Automatic park succeeded/s);
    assert.deepEqual(h.state.vars, inert);
  }
});

test('verification refuses missing redaction, changed sampling or export destinations', async t => {
  for (const drift of [
    { redact_query_string: undefined }, { redact_query_string: false }, { head_sampling_rate: 0 },
    ...['logs', 'traces'].flatMap(key => [
      { [key]: { ...logging[key as 'logs' | 'traces'], destinations: ['external'] } },
      { [key]: { ...logging[key as 'logs' | 'traces'], head_sampling_rate: 0.5 } },
    ]),
  ]) {
    const h = harness(t);
    h.state.settings.observability = { ...logging, ...drift };
    await assert.rejects(h.run('verify'), /settings.observability/);
  }
});

test('container console output stays off across application API shapes', async t => {
  const on = { logs: { enabled: true } };
  for (const detail of [{ observability: { logs_enabled: true } }, { observability: on },
    { configuration: { observability: on } }, { scheduling_hint: { target: { configuration: { observability: on } } } }]) {
    const h = harness(t);
    h.state.appDetail = detail;
    await assert.rejects(h.run('verify'), /application.*observability/);
  }
});

test('bad deadlines, loose permissions and extra secrets cannot reach Wrangler', async t => {
  const h = harness(t);
  for (const until of [undefined, '0', String(now), '1e18']) {
    h.env.CHICKPEA_ENGINE_UNTIL = until;
    await assert.rejects(h.run('deploy'), /future epoch/);
  }
  h.env.CHICKPEA_ENGINE_UNTIL = vars.CHICKPEA_ENGINE_UNTIL;
  chmodSync(h.file, 0o644);
  await assert.rejects(h.run('deploy'), /private/);
  chmodSync(h.file, 0o600);
  for (const value of [{ [secret]: token, NATIVE_ENGINE_CODEX_AUTH: token }, { OTHER: token }]) {
    writeFileSync(h.file, JSON.stringify(value));
    await assert.rejects(h.run('deploy'), /transport key|managed by/);
  }
  assert.deepEqual(h.calls, []);
});

test('a name override, wrong class of target or unclaimed Worker cannot redirect any companion mutation', async t => {
  const h = harness(t);
  for (const command of ['deploy', 'park', 'delete']) {
    await assert.rejects(h.run(command, '--name', name), /Usage/);
    for (const [key, value] of Object.entries({
      CHICKPEA_DEPLOY_NATIVE_ENGINE_NAME: 'other', CHICKPEA_TENANCY: 'installation', CHICKPEA_DEPLOY_WORKER_NAME: 'other',
      CI: 'true', CHICKPEA_DEPLOY_TARGET: 'production', CHICKPEA_UPGRADE_CONTEXT: 'install', NATIVE_ENGINE_CLAUDE_TOKEN: token,
    })) {
      h.env[key] = value;
      await assert.rejects(h.run(command));
      delete h.env[key];
      h.env.CHICKPEA_DEPLOY_TARGET = 'cobalt';
    }
    h.registration.workerName = 'chickpea-amber-live';
    await assert.rejects(h.run(command));
    h.registration.workerName = lane;
  }
  assert.deepEqual(h.calls, []);
});

test('a lost claim, expired window, wrong registry or failed upload stops deployment without echoing child output', async t => {
  for (const key of ['rotated', 'ended', 'failPush', 'failUpload'] as const) {
    const h = harness(t);
    h.state[key] = true;
    await assert.rejects(h.run('deploy'), (error: Error) => !error.message.includes(token));
    assert.equal(h.calls.filter(command => command[0] === 'deploy').length, key === 'failUpload' ? 1 : 0);
    assert.ok(!h.events.includes('commit'));
    assert.equal(h.events.at(-1), 'close');
  }
});

test('verify reads live vars and policy without treating public exposure as private', async t => {
  const h = harness(t);
  await h.run('verify');
  assert.deepEqual(h.calls, [auth]);
  assert.deepEqual(h.output, [{ name, exists: true, application, publicRoute: false, vars, image: shownImage, transportBinding: true, parked: false, mainBound: false, mainTransportBinding: false }]);
  assert.deepEqual(h.events, []);
  h.state.exposed = true;
  await assert.rejects(h.run('verify'), /exposure/);
});

test('verify omits the image when the parked version has no containers entry', async t => {
  const h = harness(t);
  await h.run('park');
  await h.run('verify');
  assert.deepEqual(h.output.at(-1), { name, exists: true, application, publicRoute: false, vars: inert, transportBinding: true,
    parked: true, mainBound: false, mainTransportBinding: false });
});

test('verify rejects missing containers while the routes are still active after a failed settings update', async t => {
  const h = harness(t);
  h.state.failSettings = true;
  await assert.rejects(h.run('park'), /token was replaced.*HTTP 400/);
  await assert.rejects(h.run('verify'), /resources\.script_runtime\.containers expected an array, saw missing/);
});

test('verify still checks the image digest when a parked version includes containers', async t => {
  const h = harness(t);
  h.state.vars = inert;
  h.state.containers = containers(repository + '@latest');
  await assert.rejects(h.run('verify'), /images\.engine digest/);
});

test('verify rejects stale main credentials without disclosing their values', async t => {
  const h = harness(t);
  h.state.leftover = true;
  h.state.mainKey = 'NATIVE_ENGINE_CLAUDE_TOKEN';
  await assert.rejects(h.run('verify'), /remains on main/);
  assert.deepEqual(h.mutations, []);
});

test('park replaces the secret without rebuilding and the parked runtime refuses a valid grant before starting a container', async t => {
  const h = harness(t);
  rmSync(h.file);
  await h.run('park');
  assert.deepEqual(h.calls, [auth]);
  assert.equal(h.state.uploadedValue, 'disabled-parked-native-engine');
  assert.deepEqual(h.state.vars, inert);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== 'cloudflare:workers') return next(specifier, context);
      return { shortCircuit: true, url: 'data:text/javascript,export class DurableObject {} export class WorkerEntrypoint {}' };
    },
  });
  const { NativeEngine } = await import('../src/sandbox/native/engine-worker.ts').finally(() => hooks.deregister());
  const { container, storage } = setup(t);
  const engine = new NativeEngine({ id, container: container.api, storage } as never, h.state.vars as never);
  const result = await engine.engineLink({ op: 'claim', turn, request: { job: jobFor(), command: startCommand } });
  assert.deepEqual(result, { ok: false, reason: 'unavailable' });
  assert.equal(container.calls.started.length, 0);
});

test('delete never removes a lookalike, an ambiguous application, a still-bound Worker or the wrong registry', async t => {
  for (const override of [{ appName: app + '-old' }, { wrongId: true }, { duplicate: true },
    { version: 'version-wrong' }, { bound: true }, { repo: app + '-other' }, { tags: ['other:unsafe'] }]) {
    const h = harness(t);
    Object.assign(h.state, override);
    await assert.rejects(h.run('delete'));
    assert.deepEqual(h.mutations, []);
  }
});

test('delete removes the exact application, Worker and tags even when the parked version omits containers', async t => {
  const h = harness(t);
  h.state.vars = inert;
  h.state.containers = undefined;
  await h.run('delete');
  assert.deepEqual(h.mutations, ['/containers/applications/' + id, '/workers/services/' + name + '?force=false', app + ':' + tag]);
  assert.deepEqual(h.calls, [auth, list, ['containers', 'images', 'delete', app + ':' + tag, '--skip-confirmation'], list]);
  assert.deepEqual(h.output, [{ name, exists: false, application: null, images: [] }]);
});

// Catches a delete that reports leftovers because the registry listing trails the image delete.
test('delete waits for a trailing image listing before reporting what remains', async t => {
  const h = harness(t);
  h.state.listingLags = 2;
  await h.run('delete');
  assert.equal(h.events.filter(event => event === 'poll').length, 2);
  assert.deepEqual(h.output, [{ name, exists: false, application: null, images: [] }]);
});

// Catches an image that never leaves the listing being reported as a clean delete.
test('delete stops waiting after a bounded number of listings and reports the image that remains', async t => {
  const h = harness(t);
  h.state.listingLags = 99;
  await assert.rejects(h.run('delete'), /resources remain/);
  assert.equal(h.events.filter(event => event === 'poll').length, 12);
  assert.deepEqual(h.output, [{ name, exists: false, application: null, images: [app + ':' + tag] }]);
});

test('a delete that leaves the application behind reports the remaining resources and stops before Worker removal', async t => {
  const h = harness(t);
  h.state.keepApp = true;
  await assert.rejects(h.run('delete'), /resources remain/);
  assert.deepEqual(h.mutations, ['/containers/applications/' + id]);
  assert.deepEqual(h.output, [{ name, exists: true, application: app, images: [app + ':' + tag] }]);
  assert.ok(!h.events.includes('commit'));
});

test('moved HEAD and broken readback cannot prevent token replacement or deletion but must not report verified parking', async t => {
  const h = harness(t);
  Object.assign(h.state, { moved: true, exposed: true, name: 'malformed', namespace: 'different', settings: {} });
  await assert.rejects(h.run('deploy'), /CLAIM_REVISION_MISMATCH/);
  await assert.rejects(h.run('park'), /token was replaced.*unconfirmed/);
  assert.equal(h.state.uploadedValue, placeholder);
  assert.deepEqual(h.output.at(-1), { name, tokenReplaced: true, parked: false });
  await h.run('delete');
  assert.equal(h.state.exists, false);
});

test('failed post-upload readback identifies the field and observed value and parks even after HEAD moves', async t => {
  for (const failPark of [false, true]) {
    const h = harness(t);
    Object.assign(h.state, { changedAfterUpload: true, badImage: 'wrong-image', failPark });
    await assert.rejects(h.run('deploy'), (error: Error) => {
      assert.match(error.message, /containers\[0\].images.engine.*saw "wrong-image"/);
      assert.match(error.message, failPark ? /Automatic park failed.*HTTP 403/ : /Automatic park succeeded/);
      assert.doesNotMatch(error.message, new RegExp(token + '|' + account));
      return true;
    });
    assert.equal(h.mutations[0], '/workers/scripts/' + name + '/secrets');
    assert.equal(h.state.uploadedValue, failPark ? token : placeholder);
  }
});

test('park revokes the token even when disabling vars fails and reports the partial failure', async t => {
  const h = harness(t);
  h.state.failSettings = true;
  await assert.rejects(h.run('park'), /token was replaced.*HTTP 400/);
  assert.equal(h.state.uploadedValue, placeholder);
});

test('a settings PATCH that silently drops inert vars cannot report parked', async t => {
  const h = harness(t);
  h.state.dropped = true;
  await assert.rejects(h.run('park'), /token was replaced.*unconfirmed.*CHICKPEA_NATIVE_ENGINES/);
  assert.equal(h.state.uploadedValue, placeholder);
  assert.deepEqual(h.output.at(-1), { name, tokenReplaced: true, parked: false });
});

test('a missing Worker after a failed upload must not prompt a futile park retry', async t => {
  const h = harness(t);
  Object.assign(h.state, { failUpload: true, missing: true });
  await assert.rejects(h.run('deploy'), /404.*No companion Worker found.*Verify/);
});

test('retired credentials in either main inventory block upload and verification', async t => {
  for (const listing of [true, false]) {
    const h = harness(t);
    h.state.mainKey = 'NATIVE_ENGINE_CLAUDE_TOKEN';
    h.state.onlyListed = listing;
    h.state.leftover = !listing;
    await assert.rejects(h.run('deploy'), /remains on main/);
    assert.deepEqual(h.calls, [auth]);
    await assert.rejects(h.run('verify'), /remains on main/);
  }
});

test('Codex auth on main blocks upload and can be removed by exact name', async t => {
  const h = harness(t);
  h.state.mainKey = codexSecret;
  h.state.leftover = true;
  await assert.rejects(h.run('verify'), /remains on main/);
  await assert.rejects(h.run('deploy'), /remains on main/);
  await h.run('remove-main-secret', '--secret', codexSecret);
  assert.deepEqual(h.mutations, ['/workers/scripts/' + lane + '/secrets/' + codexSecret]);
  assert.equal(h.state.leftover, false);
});

test('remove-main-secret refuses other targets and waits out stale readback without a second DELETE', async t => {
  const h = harness(t);
  h.state.leftover = true;
  for (const extra of [['--worker', name], ['--secret', 'OTHER'], ['OTHER']]) {
    await assert.rejects(h.run('remove-main-secret', ...extra), /Usage/);
  }
  h.env.CHICKPEA_DEPLOY_WORKER_NAME = 'other';
  await assert.rejects(h.run('remove-main-secret'), /claimed main Worker/);
  delete h.env.CHICKPEA_DEPLOY_WORKER_NAME;
  h.state.version = 'wrong';
  await assert.rejects(h.run('remove-main-secret'), /main serving version/);
  h.state.version = h.registration.servingVersion;
  assert.deepEqual(h.mutations, []);
  h.state.lag = true;
  await h.run('remove-main-secret');
  assert.ok(h.events.includes('poll'));
  assert.deepEqual(h.mutations, ['/workers/scripts/' + lane + '/secrets/' + secret]);
  assert.ok(h.events.includes('receipt updated-main'));
  assert.equal(h.state.leftover, false);
});

test('delete waits for unbind by binding name, script or service and help puts restore last', async t => {
  const h = harness(t);
  for (const key of ['bound', 'otherBinding', 'wrongService'] as const) {
    h.state[key] = true;
    await assert.rejects(h.run('delete'), /still bound.*without CHICKPEA_DEPLOY_NATIVE_ENGINE/);
    h.state[key] = false;
  }
  assert.deepEqual(h.mutations, []);
  await h.run('delete');
  await h.run('--help');
  assert.match(String(h.output.at(-1)), /Park, deploy main without.*\n.*then delete.*origin\/main/);
});

test('plan and verify reveal only an unfinished private mutation and the next successful park records completion', async t => {
  const h = harness(t);
  const path = join(h.directory, 'native-engine-status.json');
  h.state.failUpload = true;
  await assert.rejects(h.run('deploy'), /Wrangler deploy failed/);
  const record = { command: 'deploy', name, CHICKPEA_ENGINE_UNTIL: vars.CHICKPEA_ENGINE_UNTIL, startedAt: now };
  assert.equal(statSync(path).mode & 0o077, 0);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), record);
  for (const action of ['plan', 'verify']) {
    h.output.length = 0;
    await h.run(action);
    assert.deepEqual(h.output[0], { interrupted: record });
  }
  await h.run('park');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { ...record, command: 'park', CHICKPEA_ENGINE_UNTIL: '0', finishedAt: now });
  h.output.length = 0;
  await h.run('plan');
  assert.equal(h.output.length, 1);
});

test('upload signals must wait for child exit, unlink the token, park and release the header and window before exit', async t => {
  for (const [signal, code] of Object.entries({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 })) {
    const h = harness(t);
    h.state.signal = signal;
    if (signal === 'SIGHUP') writeFileSync(h.file, JSON.stringify({ [secret]: Buffer.alloc(32, 8).toString('base64url') }));
    await assert.rejects(h.run('deploy'), /Interrupted by .*Automatic park succeeded/s);
    assert.equal(h.signals.exitCode, code);
    assert.equal(h.state.uploadedValue, placeholder);
    assert.deepEqual(h.events.slice(-3), [signal, 'child closed', 'close']);
    assert.ok(!h.events.includes('commit'));
    assert.equal(existsSync(h.state.upload), false);
    assert.deepEqual(readdirSync(join(h.directory, 'runs')), []);
    assert.deepEqual(h.signals.eventNames(), []);
    const status = JSON.parse(readFileSync(join(h.directory, 'native-engine-status.json'), 'utf8'));
    assert.equal(status.interrupted, signal);
    assert.equal(status.finishedAt, undefined);
  }
});

test('an upload that completes after SIGTERM cannot overwrite the park or hide a failed park', async t => {
  for (const failPark of [false, true]) {
    const h = harness(t);
    Object.assign(h.state, { signal: 'SIGTERM', lateUpload: true, failPark });
    await assert.rejects(h.run('deploy'), failPark ? /Automatic park failed.*403.*Run park/ : /Automatic park succeeded/);
    assert.equal(h.state.uploadedValue, failPark ? token : placeholder);
    assert.equal(h.signals.exitCode, 143);
  }
});

test('a signal before upload escalates an ignored signal without starting an upload or parking', async t => {
  const h = harness(t);
  Object.assign(h.state, { signal: 'SIGINT', signalStep: 'build', ignoreSignal: true });
  await assert.rejects(h.run('deploy'), /Interrupted by SIGINT/);
  assert.deepEqual(h.events.slice(-4), ['SIGINT', 'SIGKILL', 'child closed', 'close']);
  assert.equal(h.calls.at(-1)?.[1], 'build');
  assert.deepEqual(h.mutations, []);
});

test('plan and deploy report the earliest request, claim or 24 hours after push, independent of window duration', async t => {
  for (const [requested, claim, shared, build, minutes, bound] of [
    [1600, 1700, Infinity, 20, 1440, '24 hours'], [60, 30, Infinity, 0, 30, 'lane claim'],
    [60, 90, 45, 0, 45, 'lane claim'], [60, 90, Infinity, 0, 60, 'requested'], [10, 90, Infinity, 0, 10, 'requested'],
  ] as const) {
    const h = harness(t);
    h.env.CHICKPEA_ENGINE_UNTIL = String(now + requested * 60_000);
    Object.assign(h.state, { remaining: 20_000, expiresAt: now + claim * 60_000, sharedEnd: now + shared * 60_000, buildMs: build * 60_000 });
    for (const command of ['plan', 'deploy']) {
      await h.run(command);
      const until = h.state.clock + minutes * 60_000;
      assert.deepEqual((h.output.shift() as { expiry: unknown }).expiry, { iso: new Date(until).toISOString(), minutesFromNow: minutes, bound });
      if (command === 'deploy') assert.equal(h.state.vars.CHICKPEA_ENGINE_UNTIL, String(until));
    }
  }
});

test('a short hold or a build leaving under ten minutes refuses before upload with renewal instructions', async t => {
  const h = harness(t);
  h.state.expiresAt = now + 599_999;
  await assert.rejects(h.run('plan'), /Renew the hold/);
  await assert.rejects(h.run('deploy'), /Renew the hold/);
  h.state.expiresAt = now + 900_000;
  h.state.buildMs = 300_001;
  await assert.rejects(h.run('deploy'), /Renew the hold/);
  assert.equal(h.calls.at(-1)?.[1], 'push');
  assert.equal(h.state.upload, '');
});

test('Wrangler stderr retains the cause without the token, auth credentials, bearer strings or encoded copies', async t => {
  const h = harness(t);
  h.state.failUpload = true;
  h.state.stderr = 'Upload rejected 403 ' + token + ' fake-cloudflare ' + Buffer.from(token).toString('base64')
    + '\nAuthorization: bEaReR another-private-value\nBEARER\tother-value';
  await assert.rejects(h.run('deploy'), (error: Error) => {
    assert.match(error.message, /Upload rejected 403/);
    assert.doesNotMatch(error.message, /bearer|fake-cloudflare|another-private-value|other-value|fake-private|ZmFrZS1w/i);
    return true;
  });
});

test('verify rejects logging, tail, source map and live route drift by field', async t => {
  for (const [key, value] of Object.entries({ logpush: true, observability: { enabled: true }, tail_consumers: [{}],
    streaming_tail_consumers: [{}], upload_source_maps: true })) {
    const h = harness(t);
    h.state.settings[key] = value;
    await assert.rejects(h.run('verify'), new RegExp('settings.' + key));
  }
  const h = harness(t);
  h.state.bound = true;
  h.state.routes = '[]';
  await assert.rejects(h.run('verify'), /CHICKPEA_NATIVE_ENGINES differ/);
});

test('partial delete preserves the original failure and inventories after lease loss without more mutations', async t => {
  const h = harness(t);
  h.state.rotateAfterListing = true;
  await assert.rejects(h.run('delete'), /lease nonce changed/);
  assert.deepEqual(h.mutations, []);
  assert.equal(h.output.length, 1);
  h.state.rotateAfterListing = false;
  h.state.failDelete = true;
  await assert.rejects(h.run('delete'), /HTTP 409/);
  assert.equal(h.state.app, false);
  h.state.failDelete = false;
  await h.run('delete');
  assert.deepEqual(h.state.tags, []);
});

test('an orphan application is removed by exact name and id without needing a Worker version', async t => {
  const h = harness(t);
  h.state.exists = false;
  await h.run('delete');
  assert.equal(h.state.app, false);
});

test('park alone bypasses a pending main intent and stale lock without clearing either or mutating main', async t => {
  const h = harness(t);
  const intent = join(h.directory, 'deploy-intent.json');
  const lock = join(h.directory, 'target.lock');
  writeFileSync(intent, 'pending', { mode: 0o600 });
  for (const action of ['deploy', 'delete', 'remove-main-secret']) await assert.rejects(h.run(action), /UNRESOLVED/);
  await h.run('park');
  assert.deepEqual(h.output[0], { pendingMainIntent: true, targetLock: 'clear' });
  assert.equal(readFileSync(intent, 'utf8'), 'pending');
  rmSync(intent);
  const owner = JSON.stringify({ runId: 'other', pid: DEAD_PID, host: 'test', startedAt: new Date(now).toISOString() });
  writeFileSync(lock, owner, { mode: 0o600 });
  try {
    await h.run('park');
    assert.deepEqual(h.output.at(-2), { pendingMainIntent: false, targetLock: 'stale' });
    assert.equal(readFileSync(lock, 'utf8'), owner);
    assert.deepEqual(h.mutations, Array(2).fill(['/workers/scripts/' + name + '/secrets', '/workers/scripts/' + name + '/settings']).flat());
    assert.ok(h.events.some(event => typeof event === 'object' && event && 'preserveIntent' in event && event.preserveIntent));
  } finally { rmSync(lock); }
});

test('a foreign claim blocks park before any child or write and prints the documented wait-claim command', async t => {
  const h = harness(t);
  h.state.lost = true;
  await assert.rejects(h.run('park'), /CLAIM_OWNER_MISMATCH.*npm run env -- wait-claim cobalt --timeout-ms 0 --poll-ms 1000 --worktree/);
  assert.deepEqual([h.calls, h.mutations, h.events], [[], [], []]);
});

test('deploy losing the target lock race leaves no orphan recovery header', async t => {
  const h = harness(t);
  const lock = join(h.directory, 'target.lock');
  writeFileSync(lock, '{}', { mode: 0o600 });
  try {
    await assert.rejects(h.run('deploy'), /LOCK/);
    assert.deepEqual(readdirSync(join(h.directory, 'runs')), []);
  } finally {
    rmSync(lock);
  }
});

test('remove-main-secret rejects a missing receipt or mismatched branch stamp before accepting the stamped activation', async t => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  claimEnvironment('amber', f.options);
  let activeVersion = 'version-amber';
  let deploymentMetadata: unknown = null;
  const options = { ...f.options, localContract: localContract(), observeAuthority: async () => authority('amber', { activeVersion, deploymentMetadata }) };
  const initial = assertLiveEnvironmentClaim('amber', options).registration;
  await assert.rejects(mainSecretMutation('amber', initial, options), /DEPLOY_RECEIPT_MISSING/);
  const preflight = await preflightEnvironmentMutation('amber', options);
  const mutationLease = beginEnvironmentDeployment(preflight, options);
  deploymentMetadata = preflight.deploymentMetadata;
  activeVersion = 'version-unbound';
  const before = await completeEnvironmentDeployment(preflight, { ...options, deployedVersion: activeVersion, mutationLease });
  const { registration } = assertLiveEnvironmentClaim('amber', options);
  await assert.rejects(mainSecretMutation('amber', { ...registration, servingVersion: 'other' }, options), /Deploy unbound main/);
  const dirty = join(f.worktree, 'uncommitted');
  writeFileSync(dirty, 'unstamped');
  await assert.rejects(mainSecretMutation('amber', registration, options), /Deploy unbound main from this branch/);
  assert.equal(existsSync(join(registration.evidenceRoot, 'deploy-intent.json')), false);
  rmSync(dirty);
  const mutation = await mainSecretMutation('amber', registration, options);
  mutation.recheck();
  activeVersion = 'version-clean';
  let committed;
  await mutation.complete(activeVersion, { commit: (value: unknown) => { committed = value; } });
  const after = readEnvironmentDeployReceipt(registration.evidenceRoot);
  assert.deepEqual(committed, after);
  assert.equal(after.registryRevision, before.registryRevision);
  assert.equal(assertLiveEnvironmentClaim('amber', options).registration.servingVersion, activeVersion);
});

test('the real ownership check accepts a moved branch tip for cleanup and still requires its marker', t => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  claimEnvironment('amber', f.options);
  git(f.worktree, 'commit', '--allow-empty', '-m', 'moved');
  assert.throws(() => assertLiveEnvironmentClaim('amber', f.options), /CLAIM_REVISION_MISMATCH/);
  const options = { ...f.options, ownerHeadMayMove: true };
  assert.equal(assertLiveEnvironmentClaim('amber', options).claim.claimedRevision, f.revision);
  rmSync(join(f.worktree, '.chickpea-environment'));
  assert.throws(() => assertLiveEnvironmentClaim('amber', options), /MARKER/);
});

test('a parked route mismatch never prints owner or agent identifiers', async t => {
  const h = harness(t);
  h.state.vars = { ...vars, CHICKPEA_ENGINE_UNTIL: '0' };
  await assert.rejects(h.run('verify'), (error: Error) => {
    assert.match(error.message, /CHICKPEA_NATIVE_ENGINES.text/);
    assert.doesNotMatch(error.message, /member_owner|agent_a/);
    return true;
  });
});

test('an unrecognized readback value never prints a token even in the wrong field', async t => {
  const h = harness(t);
  h.state.badImage = token;
  await assert.rejects(h.run('deploy'), (error: Error) => {
    assert.match(error.message, /images.engine.*saw "\[redacted\]"/);
    assert.match(error.message, /Automatic park succeeded/);
    assert.ok(!error.message.includes(token));
    return true;
  });
});

test('cleanup rejects an account without the registered main version before changing anything', async t => {
  for (const command of ['park', 'delete']) {
    const h = harness(t);
    h.state.version = 'another-version';
    await assert.rejects(h.run(command), /version-main.*404/);
    assert.deepEqual(h.mutations, []);
  }
});

test('verify requires a separate local owner namespace and the appended migration', async t => {
  for (const fault of [{ migration: 'v1' }, { omitOwner: true }, { ownerClass: 'NativeEngine' },
    { ownerScript: 'other' }, { ownerId: id }, { ownerId: 'bad' }]) {
    const h = harness(t);
    Object.assign(h.state, fault);
    await assert.rejects(h.run('verify'), /migration_tag|ENGINE_OWNER/);
    assert.deepEqual(h.mutations, []);
  }
});

test('a v1 companion can still park and upgrade to both v2 bindings', async t => {
  const h = harness(t);
  h.state.migration = 'v1';
  await h.run('park');
  await h.run('deploy');
  assert.equal(h.state.migration, 'v2');
  await h.run('verify');
});

test('an unavailable class version preserves the owner binding in the inert patch', async t => {
  const h = harness(t);
  h.state.missingTag = true;
  await h.run('park');
  assert.deepEqual(h.state.vars, inert);
  assert.equal(h.state.uploadedValue, placeholder);
});

test('the optional instance is a validated companion definition and leaves the runtime binding inventory intact', async t => {
  const h = harness(t);
  h.env.CHICKPEA_ENGINE_INSTANCE = 'standard-3';
  await assert.rejects(h.run('plan'), /Invalid engine instance/);
  assert.deepEqual(h.calls, []);
  h.env.CHICKPEA_ENGINE_INSTANCE = 'custom-4-2';
  await h.run('deploy');
  assert.deepEqual(h.state.vars, vars);
});

test('both providers upload only the dedicated key and verification requires its exact serving receipt', async t => {
  const h = harness(t);
  h.env.CHICKPEA_NATIVE_ENGINES = vars.CHICKPEA_NATIVE_ENGINES.replace('claude-code', 'codex');
  writeFileSync(h.file, JSON.stringify({ [secret]: token, OTHER: 'main-only' }));
  await h.run('plan');
  await h.run('deploy');
  assert.equal(h.state.uploadedValue, token);
  await h.run('verify');
  h.state.companionVersion += '-changed';
  await assert.rejects(h.run('verify'), /matching transport receipt/);
});

test('retired switches and storage keys cannot be provisioned, verified or silently retained', async t => {
  const h = harness(t);
  h.env[codexSwitch] = 'on';
  await assert.rejects(h.run('plan'), /dedicated transport/);
  delete h.env[codexSwitch];
  h.state.mainCodex = true;
  await assert.rejects(h.run('verify'), /remains on main/);
  h.state.mainCodex = false;
  h.state.ring = ['CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE'];
  await assert.rejects(h.run('verify'), /bindings.length/);
  h.state.keepRing = true;
  await assert.rejects(h.run('park'), /removal unconfirmed/);
});

test('park continues to the next stale slot and disables routes after one PUT fails', async t => {
  const h = harness(t);
  const first = 'CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE', next = 'CHICKPEA_CREDENTIAL_KEY_ENGINE_NEXT';
  h.state.ring = [first, next];
  h.state.failedKey = first;
  await assert.rejects(h.run('park'), /403/);
  assert.deepEqual(h.state.puts, [secret, first, next]);
  assert.deepEqual(h.state.vars, inert);
  assert.equal(h.mutations.at(-1), '/workers/scripts/' + name + '/settings');
});

test('remove-main-secret permits only exact retired engine slots alongside dedicated secrets', async t => {
  const h = harness(t);
  const prefix = 'CHICKPEA_CREDENTIAL_KEY_';
  for (const suffix of ['CURRENT_ID', 'FIXTURE', 'ENGINE_', 'ENGINE_a', 'ENGINE_' + 'A'.repeat(58), 'ENGINE_A/OTHER']) {
    await assert.rejects(h.run('remove-main-secret', '--secret', prefix + suffix), /Usage/);
  }
  assert.deepEqual(h.mutations, []);
  h.state.mainKey = prefix + 'ENGINE_FIXTURE_2';
  h.state.leftover = true;
  await h.run('remove-main-secret', '--secret', h.state.mainKey);
  assert.deepEqual(h.mutations, ['/workers/scripts/' + lane + '/secrets/' + h.state.mainKey]);
  assert.equal(h.state.leftover, false);
  await h.run('--help');
  assert.match(String(h.output.at(-1)), /Let running turns finish before deploying either Worker/);
});

test('only an explicit lane rehearsal selects the private fixture and checks the deployed companion', async t => {
  const h = harness(t);
  h.state.probe = true;
  await h.run('deploy', '--probe-logs');
  assert.ok(h.events.includes('probe'));
  assert.equal(h.calls.filter(call => call[0] === 'deploy').length, 2);
  await assert.rejects(h.run('verify', '--probe-logs'), /Usage/);
});

test('verification refuses a probe fixture, even if its transport receipt matches', async t => {
  const h = harness(t);
  h.state.vars = { ...vars, ...fixtureVars };
  await assert.rejects(h.run('verify'), /fixture.*npm run deploy -- native-engine.*without --probe-logs/s);
});

test('a failed log probe leaves a recognizable parked fixture until a normal upload replaces it', async t => {
  const h = harness(t);
  h.state.probe = h.state.failProbe = true;
  h.state.staleProbeSettings = true; // Settings may still describe the preceding upload when park starts.
  await assert.rejects(h.run('deploy', '--probe-logs'), /Automatic park succeeded.*fixture.*npm run deploy -- native-engine.*without --probe-logs/s);
  assert.ok(h.events.includes('probe'));
  assert.deepEqual(h.state.vars, { ...inert, ...fixtureVars });
  await assert.rejects(h.run('verify'), /fixture.*without --probe-logs/s);
  await h.run('deploy');
  await h.run('verify');
  assert.deepEqual(h.state.vars, vars);
});

test('the log proof needs the matching denial and scans complete stored events on every page', async () => {
  // @ts-expect-error Deployment tooling is JavaScript.
  const { checkStoredLogs } = await import('../scripts/lib/native-engine-log-probe.mjs');
  const markers = ['host-secret', 'path-secret', 'query-secret', 'header-secret', 'stderr-secret', 'exception-secret'];
  const containerRef = 'container_' + 'a'.repeat(24);
  const metadata = { service: name, requestId: 'same-invocation' };
  const refusal = { $metadata: metadata, source: { event: 'chickpea.codex.failure', containerRef, path: 'other', reason: 'denied_request' } };
  const line = { $metadata: metadata, source: { message: JSON.stringify({
    component: 'engine_egress', event: 'request', method: 'PATCH', path: 'other', status: 520, decision: 'denied_request',
  }) } };
  const check = (last: unknown[], abr = 1) => checkStoredLogs({
    name, markers, containerRef, timeframe: { from: 100, to: 200 },
    api: async (path: string, method: string, { body }: { body: string }) => {
      assert.equal(path, '/workers/observability/telemetry/query');
      assert.equal(method, 'POST');
      const query = JSON.parse(body);
      assert.equal(query.dry, true);
      assert.deepEqual(query.timeframe, { from: 100, to: 200 });
      assert.deepEqual(query.parameters.filters, []);
      const events = query.offset ? last : [refusal, ...Array.from({ length: 99 }, (_, id) => ({ $metadata: { id: String(id) } }))];
      return { run: { status: 'COMPLETED' }, statistics: { abr_level: abr }, events: { events } };
    },
  });
  await check([line]);
  await assert.rejects(check([]), /missing/);
  await assert.rejects(check([{ ...line, $metadata: { ...metadata, requestId: 'other' } }]), /missing/);
  await assert.rejects(check([line], 2), /incomplete/);
  for (const marker of markers) {
    await assert.rejects(check([line, { $workers: { event: { request: { url: marker } } } }]), /marker/);
  }
});
