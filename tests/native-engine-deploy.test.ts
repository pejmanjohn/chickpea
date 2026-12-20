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
const token = 'fake-private-engine-credential';
const codexSwitch = 'CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED';
const codexSecret = 'NATIVE_ENGINE_CODEX_AUTH';
const secret = 'NATIVE_ENGINE_CLAUDE_TOKEN';
function fixtureAuth(accountId = 'fixture-account', exp = now / 1000 + 86_401) {
  const payload = Buffer.from(JSON.stringify({ exp, 'https://api.openai.com/auth': { chatgpt_account_id: accountId } }));
  return { accessToken: 'fixture.' + payload.toString('base64url') + '.signature', accountId };
}
const vars = {
  CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(now + 86_400_000),
  CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ agentId: 'agent_a', engine: 'claude-code', ownerMembershipId: 'member_owner' }]),
};
const inert = { CHICKPEA_TENANCY: 'standalone', CHICKPEA_NATIVE_ENGINES: '[]', CHICKPEA_ENGINE_UNTIL: '0' };
const auth = ['auth', 'token', '--json'];
const list = ['containers', 'images', 'list', '--json', '--filter', '^(' + account + '/)?' + app + '$'];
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
  const file = join(directory, 'plan.json');
  writeFileSync(file, JSON.stringify({ [secret]: token }), { mode: 0o600 });
  const registration = {
    evidenceRoot: directory, target: 'cobalt', role: 'branch', workerName: lane, authDatabaseId: 'db', servingVersion: 'version-main',
    bindingIdentities: { TAG_STATE: 'state' }, schemaGeneration: 'v12',
  };
  const state = {
    authorityLag: 0, authorityCalls: 0, pendingIntent: false, changedIntent: false, wrongAuthority: false, loseWhileWaiting: false,
    retainSecrets: false, staleRing: [] as string[], companionVersion: 'version-companion', failedRemoval: '',
    mainCodex: false, keepCodex: false, keepSwitch: false, keepRing: false, wrongRing: false, censusVersion: '', censusEmpty: true, ring: [] as string[], codex: '', puts: [] as string[], expectedAuth: '',
    migration: 'v2', missingTag: false, ownerClass: 'EngineOwner', ownerId: 'c'.repeat(32), ownerScript: name, omitOwner: false,
    expiresAt: now + 2 * 86_400_000, remaining: 86_400_000, moved: false, changedAfterUpload: false,
    sharedEnd: Infinity, buildMs: 0, lateUpload: false, ignoreSignal: false, lost: false, signalStep: 'deploy',
    onlyListed: false, dropped: false, lag: false, missing: false, signal: '', stderr: token, badImage: '', failPark: false, failedKey: '', failSettings: false, failDelete: false, duplicate: false,
    otherBinding: false, wrongService: false, routes: vars.CHICKPEA_NATIVE_ENGINES, rotateAfterListing: false,
    settings: { annotations: {}, compatibility_date: runtime.compatibility_date, compatibility_flags: runtime.compatibility_flags,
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
    CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED: 'on',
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
        assert.deepEqual(Object.keys(payload), [...(state.expectedAuth ? [secret, codexSecret] : [secret]), ...state.ring]);
        if (state.expectedAuth) {
          assert.equal(payload[codexSecret], state.expectedAuth);
          state.codex = payload[codexSecret];
        }
        state.uploadedValue = payload[secret];
        assert.deepEqual(config, {
          name, account_id: account, main: resolve('src/sandbox/native/engine-worker.ts'),
          compatibility_date: '2026-09-30', compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'],
          workers_dev: false, preview_urls: false, routes: [],
          observability: { enabled: false, logs: { enabled: false, invocation_logs: false }, traces: { enabled: false } },
          logpush: false, tail_consumers: [], streaming_tail_consumers: [], upload_source_maps: false,
          ...(env.CHICKPEA_ENGINE_INSTANCE === undefined ? {} : {
            define: { CHICKPEA_ENGINE_INSTANCE: JSON.stringify(env.CHICKPEA_ENGINE_INSTANCE) },
          }),
          vars: { ...vars, ...(env[codexSwitch] ? { [codexSwitch]: 'on' } : {}), CHICKPEA_NATIVE_ENGINES: env.CHICKPEA_NATIVE_ENGINES!, CHICKPEA_ENGINE_UNTIL: String(Math.min(Number(env.CHICKPEA_ENGINE_UNTIL), state.expiresAt,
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
        const key = state.ring.length ? [secret, codexSecret, ...state.ring][state.puts.length]! : state.puts.length % 2 ? codexSecret : secret;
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
        assert.deepEqual(patch, { bindings: [
          { type: 'durable_object_namespace', name: 'ENGINE', class_name: 'NativeEngine' },
          ...(state.migration === 'v2' ? [{ type: 'durable_object_namespace', name: 'ENGINE_OWNER', class_name: 'EngineOwner' }] : []),
          { name: secret, type: 'secret_text', text: placeholder },
          ...(retained ? [{ name: codexSecret, type: 'secret_text', text: placeholder }] : []),
          ...Object.entries(inert).map(([name, text]) => ({ name, type: 'plain_text', text })),
        ] });
        if (state.failSettings) return Response.json({ success: false }, { status: 400 });
        if (!state.dropped) {
          state.vars = state.keepSwitch ? { ...inert, ...{ [codexSwitch]: 'on' } } : inert;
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
      if (path === '/workers/scripts/' + name + '/settings') return ok({ ...state.settings, bindings: companionBindings });
      if (path === '/containers/applications/' + id) return ok({ id, name: state.wrongId ? 'other' : app });
      if (path === '/containers/applications?name=' + app) return ok(state.app ? Array(state.duplicate ? 2 : 1).fill({
        id, name: state.appName, scheduling_policy: state.policy, durable_objects: { namespace_id: state.namespace },
      }) : []);
      if (path === '/workers/scripts/' + lane + '/secrets') return ok(state.onlyListed ? [{ name: state.mainKey }] : []);
      const mainBindings = [
        { type: 'd1', id: 'db', name: 'AUTH_DB' },
        { name: 'TAG_STATE', type: 'durable_object_namespace', class_name: 'TagStateStore', namespace_id: 'state' },
        ...(state.leftover || state.lag ? [{ name: state.mainKey, type: 'secret_text', text: token }] : []),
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
    action === 'deploy' ? [action, '--secrets-file', file, ...extra] : [action, ...extra], tools)]);
  return { run, file, directory, signals, env, state, calls, events, output, mutations, registration };
}

test('plan reads the hold without opening a mutation window, calling Worker APIs, staging files or needing the private token', async t => {
  const h = harness(t);
  rmSync(h.file);
  await h.run('plan');
  assert.ok(JSON.stringify(h.output).includes('"operatorPaysIfUnconnected":true'));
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

test('post-deploy readback does not park when disabled observability or its enabled flag is omitted', async t => {
  for (const settings of [{}, { observability: { logs: {}, traces: { enabled: false } } }]) {
    const h = harness(t);
    h.state.exists = h.state.app = false;
    Object.assign(h.state.settings, settings);
    await h.run('deploy');
    assert.deepEqual(h.output.at(-1), { name, exists: true, application, publicRoute: false, vars, image: shownImage, credentialRing: false, codexOperatorPaysIfUnconnected: false });
    assert.deepEqual(h.mutations, []);
  }
});

test('post-deploy readback names enabled observability, logs or traces and automatically parks', async t => {
  for (const key of ['', 'logs', 'traces']) {
    const h = harness(t);
    h.state.exists = h.state.app = false;
    h.state.settings.observability = key ? { [key]: { enabled: true } } : { enabled: true };
    const field = 'settings.observability' + (key ? '.' + key : '') + '.enabled';
    await assert.rejects(h.run('deploy'), (error: Error) =>
      error.message.includes(field + ' expected false, saw true.') && error.message.includes('Automatic park succeeded.'));
    assert.deepEqual(h.state.vars, inert);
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
  for (const value of [{ [secret]: token, OTHER: token }, { OTHER: token }]) {
    writeFileSync(h.file, JSON.stringify(value));
    await assert.rejects(h.run('deploy'), /only a nonempty/);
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
  assert.deepEqual(h.output, [{ name, exists: true, application, publicRoute: false, vars, image: shownImage, credentialRing: false, codexOperatorPaysIfUnconnected: false, operatorPaysIfUnconnected: false, mainWorkerSecrets: { [secret]: false, [codexSecret]: false },
    sentinel: { [secret]: 'unknown', [codexSecret]: 'absent' } }]);
  assert.deepEqual(h.events, []);
  h.state.exposed = true;
  await assert.rejects(h.run('verify'), /exposure/);
});

test('verify omits the image when the parked version has no containers entry', async t => {
  const h = harness(t);
  await h.run('park');
  await h.run('verify');
  assert.deepEqual(h.output.at(-1), { name, exists: true, application, publicRoute: false, vars: inert, credentialRing: false, codexMember: false, codexOperatorPaysIfUnconnected: false, operatorPaysIfUnconnected: false, mainWorkerSecrets: { [secret]: false, [codexSecret]: false },
    sentinel: { [secret]: true, [codexSecret]: 'absent' } });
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

test('verify flags a leftover main Worker token by name without disclosing its value', async t => {
  const h = harness(t);
  h.state.leftover = true;
  await h.run('verify');
  assert.deepEqual(h.output, [{ name, exists: true, application, publicRoute: false, vars, image: shownImage, credentialRing: false, codexOperatorPaysIfUnconnected: false, operatorPaysIfUnconnected: false, mainWorkerSecrets: { [secret]: true, [codexSecret]: false },
    sentinel: { [secret]: 'unknown', [codexSecret]: 'absent' } }]);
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
  assert.deepEqual(result, { ok: false, reason: 'expired' });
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

test('a main secret omitted from version bindings still blocks real upload and appears in verify', async t => {
  const h = harness(t);
  h.state.onlyListed = true;
  await assert.rejects(h.run('deploy'), /remains on main/);
  assert.deepEqual(h.calls, [auth]);
  await h.run('verify');
  assert.match(JSON.stringify(h.output), /"NATIVE_ENGINE_CLAUDE_TOKEN":true/);
});

test('real deploy refuses a leftover before building, only the fixed inert placeholder rehearses with it present', async t => {
  const h = harness(t);
  h.state.leftover = true;
  await assert.rejects(h.run('deploy'), /NATIVE_ENGINE_CLAUDE_TOKEN.*remove-main-secret/);
  assert.deepEqual(h.calls, [auth]);
  writeFileSync(h.file, JSON.stringify({ [secret]: placeholder }));
  await h.run('deploy');
  assert.equal(h.state.uploadedValue, placeholder);
  assert.equal(h.state.leftover, true);
});

test('Codex auth on main blocks upload and can be removed by exact name', async t => {
  const h = harness(t);
  h.state.mainKey = codexSecret;
  h.state.leftover = true;
  await assert.rejects(h.run('verify'), /NATIVE_ENGINE_CODEX_AUTH remains/);
  await assert.rejects(h.run('deploy'), /NATIVE_ENGINE_CODEX_AUTH remains/);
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
  assert.match(String(h.output.at(-1)), /park, deploy main from this branch without.*\nthen delete.*origin\/main/);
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
    if (signal === 'SIGHUP') writeFileSync(h.file, JSON.stringify({ [secret]: placeholder }));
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
    assert.deepEqual(h.mutations, Array(2).fill(['/workers/scripts/' + name + '/secrets', '/workers/scripts/' + name + '/secrets', '/workers/scripts/' + name + '/settings']).flat());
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

test('Codex routes require strict private JSON, upload both secrets and park both before settings', async t => {
  const h = harness(t);
  h.env[codexSwitch] = 'on';
  h.env.CHICKPEA_NATIVE_ENGINES = vars.CHICKPEA_NATIVE_ENGINES.replace('claude-code', 'codex');
  await assert.rejects(h.run('deploy'), /require NATIVE_ENGINE_CODEX_AUTH/);
  const auth = fixtureAuth();
  for (const value of [auth, JSON.stringify({ ...auth, accountId: 'other' }),
    JSON.stringify(fixtureAuth('fixture-account', now / 1000 + 86_400)),
    JSON.stringify({ ...auth, accessToken: 'fixture.private.token' }), '', '{}', placeholder, JSON.stringify({ ...auth, extra: true }),
    JSON.stringify({ ...auth, accountId: 'bad id' }), JSON.stringify({ ...auth, accessToken: 'bad\nvalue' })]) {
    writeFileSync(h.file, JSON.stringify({ [secret]: token, [codexSecret]: value }));
    await assert.rejects(h.run('deploy'), /Invalid NATIVE_ENGINE_CODEX_AUTH/);
  }
  assert.deepEqual(h.calls, []);
  h.state.expectedAuth = JSON.stringify(auth);
  writeFileSync(h.file, JSON.stringify({ [secret]: token, [codexSecret]: h.state.expectedAuth }));
  await h.run('deploy');
  await h.run('verify');
  assert.deepEqual((h.output.at(-1) as { sentinel: object }).sentinel, { [secret]: false, [codexSecret]: false });
  await h.run('park');
  assert.deepEqual(h.state.puts, [secret, codexSecret]);
  assert.equal(h.state.codex, '');
  await h.run('verify');
  assert.deepEqual((h.output.at(-1) as { sentinel: object }).sentinel, { [secret]: true, [codexSecret]: 'absent' });
  for (const value of Object.values(auth)) assert.ok(!JSON.stringify([h.output, h.events, h.calls]).includes(value));
});

test('failed secret PUT still attempts the second revocation and never claims success', async t => {
  const h = harness(t);
  h.state.failPark = true;
  await assert.rejects(h.run('park'), /HTTP 403/);
  assert.deepEqual(h.state.puts, [secret, codexSecret]);
  assert.equal(h.mutations.length, 3);
  assert.deepEqual(h.state.vars, inert);
  assert.ok(!h.events.includes('commit'));
});

for (const failedKey of [secret, codexSecret]) {
  test('the inert patch still runs after a failed ' + failedKey + ' PUT, preserving the first error', async t => {
    const h = harness(t);
    Object.assign(h.state, { failedKey, failSettings: true });
    await assert.rejects(h.run('park'), /HTTP 403/);
    assert.deepEqual(h.state.puts, [secret, codexSecret]);
    assert.equal(h.mutations.at(-1), '/workers/scripts/' + name + '/settings');
  });
}

test('a short account selector may occur within another identifier but cannot be a route value', async t => {
  const h = harness(t);
  h.env[codexSwitch] = 'on';
  h.state.expectedAuth = JSON.stringify(fixtureAuth('agent'));
  writeFileSync(h.file, JSON.stringify({ [secret]: token, [codexSecret]: h.state.expectedAuth }));
  h.env.CHICKPEA_NATIVE_ENGINES = vars.CHICKPEA_NATIVE_ENGINES.replace('agent_a', 'agent');
  await assert.rejects(h.run('deploy'), /companion secret in variables/);
  h.env.CHICKPEA_NATIVE_ENGINES = vars.CHICKPEA_NATIVE_ENGINES;
  await h.run('deploy');
});

test('Codex custody rejects env input and redacts both components from upload failures', async t => {
  const h = harness(t);
  h.env[codexSwitch] = 'on';
  const auth = fixtureAuth('private-fixture');
  h.env.NATIVE_ENGINE_CODEX_AUTH = JSON.stringify(auth);
  await assert.rejects(h.run('deploy'), /private companion secrets file/);
  delete h.env.NATIVE_ENGINE_CODEX_AUTH;
  h.state.expectedAuth = JSON.stringify(auth);
  writeFileSync(h.file, JSON.stringify({ [secret]: token, [codexSecret]: h.state.expectedAuth }));
  h.state.failUpload = true;
  h.state.stderr = auth.accessToken + ' ' + auth.accountId;
  await assert.rejects(h.run('deploy'), (error: Error) => {
    assert.match(error.message, /Automatic park succeeded/);
    for (const part of Object.values(auth)) assert.ok(!error.message.includes(part));
    return true;
  });
  assert.deepEqual(h.state.puts, [secret, codexSecret]);
});

test('a build cannot extend the activation past the validated token lifetime', async t => {
  const h = harness(t);
  h.env[codexSwitch] = 'on';
  h.env.CHICKPEA_ENGINE_UNTIL = String(now + 2 * 86_400_000);
  h.state.buildMs = 2000;
  h.state.expectedAuth = JSON.stringify(fixtureAuth());
  writeFileSync(h.file, JSON.stringify({ [secret]: token, [codexSecret]: h.state.expectedAuth }));
  await assert.rejects(h.run('deploy'), /Invalid NATIVE_ENGINE_CODEX_AUTH/);
  assert.equal(h.state.upload, '');
  assert.deepEqual(h.mutations, []);
});

test('companion plan accepts only complete Worker credential slots and prints presence alone', async t => {
  const h = harness(t);
  const slot = Buffer.alloc(32, 7).toString('base64url');
  const data = { CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE: slot };
  delete h.env.CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED;
  writeFileSync(h.file, JSON.stringify({ [secret]: placeholder }));
  const file = join(h.directory, 'operator.json');
  writeFileSync(file, JSON.stringify({ ...data, OTHER_SECRET: 'unrelated' }), { mode: 0o600 });
  Object.assign(h.env, { CHICKPEA_DEPLOY_SECRETS_FILE: file });
  await h.run('plan');
  assert.ok(JSON.stringify(h.output).includes('"credentialRing":true'));
  assert.ok(JSON.stringify(h.output).includes('"operatorPaysIfUnconnected":false'));
  for (const value of ['fixture', slot]) assert.ok(!JSON.stringify(h.output).includes(value));
  h.state.ring = ['CHICKPEA_CREDENTIAL_KEY_CURRENT_ID', ...Object.keys(data)];
  await h.run('deploy');
  await h.run('verify');
  assert.ok((h.output.at(-1) as { credentialRing: boolean }).credentialRing);
  for (const value of ['fixture', slot, 'unrelated']) assert.ok(!JSON.stringify(h.output).includes(value));
  await h.run('park');
  assert.equal(h.state.puts.length, 4);
  writeFileSync(file, JSON.stringify({ ...data, CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: 'absent' }));
  await assert.rejects(h.run('plan'), /credential ring/);
});

function memberMode(t: TestContext) {
  const h = harness(t);
  const slot = Buffer.alloc(32, 7).toString('base64url');
  const data = { CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE: slot };
  const file = join(h.directory, 'member.json');
  writeFileSync(file, JSON.stringify({ ...data, OTHER_SECRET: 'unrelated' }), { mode: 0o600 });
  h.env.CHICKPEA_DEPLOY_SECRETS_FILE = file;
  delete h.env.CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED;
  h.state.ring = ['CHICKPEA_CREDENTIAL_KEY_CURRENT_ID', ...Object.keys(data)];
  writeFileSync(h.file, JSON.stringify({ [secret]: placeholder }));
  return { ...h, slot };
}

test('member mode refuses an operator credential and a simultaneous operator switch', async t => {
  const h = memberMode(t);
  h.env.CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED = 'on';
  await assert.rejects(h.run('plan'), /mutually exclusive/);
  delete h.env.CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED;
  writeFileSync(h.file, JSON.stringify({ [secret]: 'fabricated' }));
  await assert.rejects(h.run('deploy'), /Disable the operator/);
});

test('member park removes retained secrets after revocation and records only the settled version', async t => {
  const h = memberMode(t);
  const slots = [...h.state.ring];
  h.state.retainSecrets = h.state.lag = true;
  await h.run('park');
  const base = '/workers/scripts/' + name;
  assert.deepEqual(h.state.puts, [secret, codexSecret, ...slots]);
  assert.deepEqual(h.mutations.slice(0, 5), [...Array(4).fill(base + '/secrets'), base + '/settings']);
  assert.deepEqual(h.mutations.slice(5).sort(), [...slots, codexSecret].map(key => base + '/secrets/' + key).sort());
  assert.deepEqual(h.state.vars, inert);
  assert.deepEqual(h.state.ring, []);
  assert.equal(h.state.codex, '');
  assert.equal(h.events.filter(event => event === 'poll').length, 1);
  await h.run('verify');
  const report = h.output.at(-1) as { credentialRing: boolean; sentinel: object };
  assert.equal(report.credentialRing, false);
  assert.deepEqual(report.sentinel, { [secret]: true, [codexSecret]: 'absent' });
  assert.ok(!JSON.stringify(h.output).includes(slots[1]!));
});

test('member park tolerates a ring already absent at DELETE', async t => {
  const h = memberMode(t);
  const slots = [...h.state.ring];
  await h.run('park');
  assert.deepEqual(h.mutations.slice(5), slots.map(key => '/workers/scripts/' + name + '/secrets/' + key));
  assert.ok(h.events.includes('commit'));
});

test('member park reports a failed removal without disclosing the slot or writing a receipt', async t => {
  const h = memberMode(t);
  h.state.retainSecrets = true;
  h.state.failedRemoval = h.state.ring[1]!;
  await assert.rejects(h.run('park'), (error: Error) =>
    /ring removal unconfirmed.*403/i.test(error.message) && !error.message.includes(h.state.failedRemoval));
  assert.deepEqual(h.state.vars, inert);
  assert.deepEqual(h.output.at(-1), { name, tokenReplaced: true, parked: false });
  assert.equal(existsSync(join(h.directory, 'native-engine-secret-status.json')), false);
  assert.ok(!h.events.includes('commit'));
});

test('park refuses readback that retained a member slot', async t => {
  const h = memberMode(t);
  h.state.keepRing = true;
  await assert.rejects(h.run('park'), /removal unconfirmed/);
  assert.equal(h.events.filter(event => event === 'poll').length, 4);
  assert.equal(h.mutations.filter(path => path.includes('/secrets/')).length, 2);
});

test('wrong dedicated slot at deploy readback forces parking', async t => {
  const h = memberMode(t);
  h.state.wrongRing = true;
  await assert.rejects(h.run('deploy'), /binding mismatch/);
});

test('upload failure redacts even a transformed representation of the slot', async t => {
  const h = memberMode(t);
  h.state.failUpload = true;
  h.state.stderr = 'before' + Buffer.from(h.slot).toString('base64') + 'after';
  await assert.rejects(h.run('deploy'), (error: Error) =>
    !error.message.includes(h.state.stderr) && !error.message.includes(h.slot) && error.message.includes('before[redacted]after'));
});

function cleanupFixture(t: TestContext) {
  const h = harness(t);
  delete h.env.CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED;
  h.state.mainKey = 'CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE';
  h.state.leftover = true;
  return h;
}

test('cleanup refuses an empty census from a different serving version', async t => {
  const h = cleanupFixture(t);
  h.state.censusVersion = 'superseded';
  await assert.rejects(h.run('remove-member-slot'), /census/);
  assert.equal(h.mutations.length, 0);
  assert.ok(h.state.leftover);
});

test('member census reports emptiness and slot presence without changing the installation', async t => {
  const h = cleanupFixture(t);
  await h.run('member-census');
  assert.deepEqual(h.output.at(-1), { empty: true, memberSlot: true });
  h.state.leftover = h.state.censusEmpty = false;
  await h.run('member-census');
  assert.deepEqual(h.output.at(-1), { empty: false, memberSlot: false });
  h.state.censusVersion = 'stale';
  await assert.rejects(h.run('member-census'), /census/);
  assert.equal(h.mutations.length, 0);
});

test('member cleanup requires an unbound main and an empty census, then reads back removal', async t => {
  const h = cleanupFixture(t);
  h.state.bound = true;
  await assert.rejects(h.run('remove-member-slot'), /unbound main/);
  h.state.bound = false;
  h.state.censusEmpty = false;
  await assert.rejects(h.run('remove-member-slot'), /empty credential census/);
  assert.equal(h.mutations.length, 0);
  h.state.censusEmpty = true;
  await h.run('remove-member-slot');
  assert.deepEqual(h.output.at(-1), { memberSlot: false });
  assert.ok(!h.state.leftover && !JSON.stringify(h.output).includes(h.state.mainKey));
  assert.equal(existsSync(join(h.directory, 'native-engine-member-removal.json')), false);
});

test('member verify compares the serving slot on both workers and rejects an operator switch', async t => {
  const h = memberMode(t);
  await h.run('deploy');
  h.state.bound = true;
  h.state.mainMember = 'engine_fixture';
  await h.run('verify');
  h.state.mainMember = 'engine_other';
  await assert.rejects(h.run('verify'), /credential modes differ/);
  await assert.rejects(h.run('deploy'), /credential modes differ/);
  h.state.mainMember = 'engine_fixture';
  h.state.mainOperator = true;
  await assert.rejects(h.run('verify'), /credential modes differ/);
});

test('operator plan and verify report consent only when enabled and no member slot', async t => {
  const h = harness(t);
  await h.run('plan');
  h.state.bound = true;
  h.state.mainOperator = true;
  await h.run('verify');
  for (const result of h.output as Array<{ operatorPaysIfUnconnected: boolean; credentialRing: boolean }>) {
    assert.equal(result.operatorPaysIfUnconnected, true);
    assert.equal(result.credentialRing, false);
  }
});

test('member verify needs the local sentinel receipt for the serving companion', async t => {
  const h = memberMode(t);
  await h.run('deploy');
  rmSync(join(h.directory, 'native-engine-secret-status.json'));
  await assert.rejects(h.run('verify'), /local.*receipt.*deploying machine/i);
  h.state.bound = true;
  h.state.mainMember = 'engine_fixture';
  await assert.rejects(h.run('verify'), /local.*receipt.*deploying machine/i);
});

test('deploy redacts the dedicated selector and binding name from Wrangler errors', async t => {
  const h = memberMode(t);
  h.state.failUpload = true;
  h.state.stderr = 'first engine_fixture second CHICKPEA_CREDENTIAL_KEY_ENGINE_FIXTURE';
  await assert.rejects(h.run('deploy'), (error: Error) => !/engine_fixture/i.test(error.message) &&
    error.message.includes('first [redacted] second [redacted]'));
});

const codexRoutes = vars.CHICKPEA_NATIVE_ENGINES.replace('claude-code', 'codex');

test('companion plan and deploy name the missing Codex switch before any side effects', async t => {
  for (const h of [harness(t)]) {
    h.env.CHICKPEA_NATIVE_ENGINES = codexRoutes;
    for (const action of ['plan', 'deploy']) await assert.rejects(h.run(action), new RegExp(codexSwitch));
    h.env[codexSwitch] = 'yes';
    await assert.rejects(h.run('plan'), /funding mode/);
    assert.deepEqual([h.calls, h.events, h.mutations], [[], [], []]);
  }
});

test('an operator file cannot carry stale Codex auth when disabled or in member mode', async t => {
  for (const h of [harness(t), memberMode(t)]) {
    const auth = fixtureAuth();
    h.state.expectedAuth = JSON.stringify(auth);
    writeFileSync(h.file, JSON.stringify({ [secret]: placeholder, [codexSecret]: h.state.expectedAuth }));
    await assert.rejects(h.run('deploy'), (error: Error) =>
      error.message.includes(codexSwitch) && Object.values(auth).every(value => !error.message.includes(value)));
    assert.deepEqual(h.calls, []);
  }
});

test('a dedicated member slot and the Codex switch cannot be planned or deployed together', async t => {
  const h = memberMode(t);
  h.env[codexSwitch] = 'on';
  for (const action of ['plan', 'deploy']) await assert.rejects(h.run(action), /mutually exclusive/);
  assert.deepEqual(h.calls, []);
});

test('Codex-only plan, version receipt, main agreement and park use explicit booleans', async t => {
  const h = harness(t);
  delete h.env.CHICKPEA_CLAUDE_OPERATOR_PAYS_IF_UNCONNECTED;
  h.env[codexSwitch] = 'on';
  h.env.CHICKPEA_NATIVE_ENGINES = h.state.routes = codexRoutes;
  const auth = fixtureAuth();
  h.state.expectedAuth = JSON.stringify(auth);
  writeFileSync(h.file, JSON.stringify({ [secret]: placeholder, [codexSecret]: h.state.expectedAuth }));
  await h.run('plan');
  const mode = () => (h.output.at(-1) as { codexOperatorPaysIfUnconnected: boolean }).codexOperatorPaysIfUnconnected;
  assert.equal(mode(), true);
  assert.ok(!JSON.stringify(h.output).includes(codexSwitch));
  await h.run('deploy');
  assert.equal(mode(), true);
  const receipt = join(h.directory, 'native-engine-secret-status.json');
  assert.equal(JSON.parse(readFileSync(receipt, 'utf8')).codexOperatorPaysIfUnconnected, true);
  h.state.bound = true;
  for (const action of ['verify', 'deploy']) await assert.rejects(h.run(action), /credential modes differ/);
  h.state.mainCodex = true;
  await h.run('verify');
  assert.equal(mode(), true);
  assert.deepEqual((h.output.at(-1) as { sentinel: object }).sentinel, { [secret]: true, [codexSecret]: false });
  const saved = JSON.parse(readFileSync(receipt, 'utf8'));
  for (const change of [{ id: 'prior' }, { codexOperatorPaysIfUnconnected: false }, { [codexSecret]: true }]) {
    writeFileSync(receipt, JSON.stringify({ ...saved, ...change }));
    await assert.rejects(h.run('verify'), /receipt/);
  }
  await h.run('park');
  assert.equal(JSON.parse(readFileSync(receipt, 'utf8')).codexOperatorPaysIfUnconnected, false);
  await h.run('verify');
  assert.equal(mode(), false);
  for (const part of Object.values(auth)) assert.ok(!JSON.stringify([h.output, h.events, h.calls, saved]).includes(part));
});

test('verify rejects an old active Codex deployment and a stale secret even without a route', async t => {
  const h = harness(t);
  h.state.codex = 'present';
  for (const routes of [codexRoutes, vars.CHICKPEA_NATIVE_ENGINES]) {
    h.state.vars = { ...vars, CHICKPEA_NATIVE_ENGINES: routes };
    await assert.rejects(h.run('verify'), new RegExp(codexSwitch));
  }
});

test('verify rejects a malformed companion switch without disclosing it', async t => {
  const h = harness(t);
  h.state.vars = { ...vars, ...{ [codexSwitch]: 'sensitive-text' } };
  await assert.rejects(h.run('verify'), (error: Error) =>
    error.message.includes(codexSwitch) && !error.message.includes('sensitive-text'));
});

test('verify and deploy reject an unexpected Codex switch on bound main', async t => {
  const h = harness(t);
  h.state.bound = h.state.mainCodex = h.state.mainOperator = true;
  for (const action of ['verify', 'deploy']) await assert.rejects(h.run(action), /credential modes differ/);
});

test('park refuses a retained Codex operator switch', async t => {
  const h = harness(t);
  h.state.keepSwitch = true;
  await assert.rejects(h.run('park'), /unconfirmed/);
});

test('member census and cleanup refuse a main that still selects Codex operator payment', async t => {
  const h = cleanupFixture(t);
  h.state.mainCodex = true;
  for (const action of ['member-census', 'remove-member-slot']) await assert.rejects(h.run(action), /unbound main/);
  assert.deepEqual(h.mutations, []);
});

test('park must revoke and remove the Codex binding so the next member upload cannot inherit it', async t => {
  const h = harness(t);
  await h.run('park');
  assert.deepEqual(h.state.puts, [secret, codexSecret]);
  assert.equal(h.state.codex, '');
  h.state.keepCodex = true;
  await assert.rejects(h.run('park'), /unconfirmed/);
});

test('member verify refuses a stale Codex credential even with a matching ring and Claude sentinel', async t => {
  const h = memberMode(t);
  await h.run('deploy');
  h.state.codex = 'present';
  await assert.rejects(h.run('verify'), new RegExp(codexSwitch));
});

for (const action of ['remove-member-slot', 'remove-main-secret']) {
  test(action + ' waits for the gateway to serve the new version before completing once', async t => {
    const h = action === 'remove-member-slot' ? cleanupFixture(t) : harness(t);
    h.state.leftover = true;
    h.state.authorityLag = 3;
    await h.run(action);
    assert.equal(h.state.authorityCalls, 3);
    assert.equal(h.events.filter(event => event === 'poll').length, 2);
    assert.deepEqual(h.events.filter(event => String(event).startsWith('receipt ')), ['receipt updated-main']);
    assert.equal(h.mutations.length, 1);
    if (action === 'remove-member-slot') assert.deepEqual(h.output.at(-1), { memberSlot: false });
  });
}

test('member removal timeout owes only reconciliation and a rerun never issues a second DELETE', async t => {
  const h = cleanupFixture(t);
  h.state.authorityLag = Infinity;
  h.state.pendingIntent = true;
  h.env.CHICKPEA_DEPLOY_READINESS_TIMEOUT_MS = '5000';
  await assert.rejects(h.run('remove-member-slot'), (error: Error) =>
    /slot.*already removed.*reconciliation/i.test(error.message) && !/retry|fixture/i.test(error.message));
  assert.equal(h.state.authorityCalls, 3);
  assert.equal(h.state.leftover, false);
  assert.equal(h.state.clock - now, 5000);
  assert.equal(h.mutations.length, 1);
  assert.ok(!h.events.includes('receipt updated-main'));
  h.state.authorityLag = 0;
  await h.run('remove-member-slot');
  assert.equal(h.events.filter(event => event === 'reconcile').length, 1);
  assert.equal(h.registration.servingVersion, h.state.version);
  assert.deepEqual(h.output.at(-1), { memberSlot: false });
  assert.equal(h.mutations.length, 1);
});

test('member removal cannot settle on a different authority or after losing the claim', async t => {
  for (const lost of [false, true]) {
    const h = cleanupFixture(t);
    h.state.wrongAuthority = true;
    h.state.loseWhileWaiting = lost;
    h.env.CHICKPEA_DEPLOY_READINESS_TIMEOUT_MS = '4000';
    await assert.rejects(h.run('remove-member-slot'), lost ? /CLAIM_OWNER_MISMATCH/ : /already removed.*reconciliation/);
    assert.equal(h.state.authorityCalls, lost ? 1 : 2);
    assert.ok(!h.events.includes('receipt updated-main'));
    assert.equal(h.mutations.length, 1);
  }
});

test('an absent member slot still requires an empty current census and never starts a mutation', async t => {
  const h = cleanupFixture(t);
  h.state.leftover = h.state.censusEmpty = false;
  await assert.rejects(h.run('remove-member-slot'), /empty credential census/);
  h.state.censusEmpty = true;
  await h.run('remove-member-slot');
  assert.deepEqual(h.output, [{ memberSlot: false }]);
  assert.equal(h.mutations.length, 0);
  assert.ok(!h.events.includes('main fence'));
});

test('a cleanup rerun cannot reconcile an intent that changed during the census', async t => {
  const h = cleanupFixture(t);
  h.state.pendingIntent = true;
  h.state.authorityLag = Infinity;
  h.env.CHICKPEA_DEPLOY_READINESS_TIMEOUT_MS = '1000';
  await assert.rejects(h.run('remove-member-slot'), /already removed/);
  h.state.authorityLag = 0;
  h.state.changedIntent = true;
  await assert.rejects(h.run('remove-member-slot'), /intent changed/);
  assert.ok(!h.events.includes('reconcile'));
  assert.equal(h.mutations.length, 1);
});

async function timedOutRemoval(t: TestContext) {
  const h = cleanupFixture(t);
  h.state.pendingIntent = true;
  h.state.authorityLag = Infinity;
  h.env.CHICKPEA_DEPLOY_READINESS_TIMEOUT_MS = '1000';
  await assert.rejects(h.run('remove-member-slot'), /already removed/);
  h.state.authorityLag = 0;
  return h;
}

test('a member slot that reappears during recovery cannot trigger a second DELETE', async t => {
  const h = await timedOutRemoval(t);
  h.state.leftover = true;
  await assert.rejects(h.run('remove-member-slot'), /reappeared.*second deletion/);
  assert.equal(h.mutations.length, 1);
  assert.ok(!h.events.includes('reconcile'));
});

for (const command of ['member-census', 'remove-member-slot']) {
  test(command + ' refuses absence when only the main secrets listing contains the slot', async t => {
    const h = cleanupFixture(t);
    h.state.leftover = false;
    h.state.onlyListed = true;
    await assert.rejects(h.run(command), (error: Error) =>
      /member slot.*listed/i.test(error.message) && !error.message.includes(h.state.mainKey));
    assert.deepEqual(h.output, []);
    assert.equal(h.mutations.length, 0);
  });
}

test('member removal confirms the main secrets listing after DELETE and again on recovery', async t => {
  const h = cleanupFixture(t);
  h.state.pendingIntent = h.state.onlyListed = true;
  await assert.rejects(h.run('remove-member-slot'), /member slot.*listed/i);
  assert.equal(h.state.leftover, false);
  assert.ok(!h.events.includes('receipt updated-main'));
  await assert.rejects(h.run('remove-member-slot'), /member slot.*listed/i);
  assert.ok(!h.events.includes('reconcile'));
  h.state.onlyListed = false;
  await h.run('remove-member-slot');
  assert.equal(h.mutations.length, 1);
  assert.deepEqual(h.output.at(-1), { memberSlot: false });
});

test('park preserves a pending member removal for reconciliation without another main DELETE', async t => {
  const h = await timedOutRemoval(t);
  await h.run('park');
  await h.run('remove-member-slot');
  assert.equal(h.events.filter(event => event === 'reconcile').length, 1);
  assert.equal(h.mutations.filter(path => path.startsWith('/workers/scripts/' + lane + '/')).length, 1);
  assert.deepEqual(h.output.at(-1), { memberSlot: false });
});

test('only a private member removal record can resume and successful reconciliation clears it', async t => {
  const h = await timedOutRemoval(t);
  const path = join(h.directory, 'native-engine-member-removal.json');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
    name, removedVersion: h.state.version, intentDigest: 'test-intent',
  });
  chmodSync(path, 0o644);
  await assert.rejects(h.run('remove-member-slot'), /private/);
  chmodSync(path, 0o600);
  await h.run('remove-member-slot');
  assert.equal(existsSync(path), false);
  assert.equal(h.mutations.length, 1);
});

test('an idle removal clears its private record after separate reconciliation of the same version', async t => {
  const h = await timedOutRemoval(t);
  const path = join(h.directory, 'native-engine-member-removal.json');
  assert.ok(existsSync(path));
  rmSync(join(h.directory, 'deploy-intent.json'));
  h.registration.servingVersion = h.state.version;
  await h.run('remove-member-slot');
  assert.equal(existsSync(path), false);
  assert.equal(h.mutations.length, 1);
  assert.ok(!h.events.includes('reconcile'));
  assert.deepEqual(h.output.at(-1), { memberSlot: false });
});

test('Codex member route plans, deploys, verifies and parks with only the dedicated slot and sentinel', async t => {
  const h = memberMode(t);
  h.env.CHICKPEA_NATIVE_ENGINES = h.state.routes = codexRoutes;
  for (const action of ['plan', 'deploy', 'verify']) {
    if (action === 'verify') {
      h.state.bound = true;
      h.state.mainMember = 'engine_fixture';
    }
    await h.run(action);
    const report = h.output.at(-1) as Record<string, unknown>;
    assert.equal(report.codexOperatorPaysIfUnconnected, false);
    assert.equal(report.credentialRing, true);
    assert.equal(report.codexMember, true);
  }
  h.state.mainCodex = true;
  await assert.rejects(h.run('verify'), /credential modes differ/);
  h.state.mainCodex = false;
  await h.run('park');
  await h.run('verify');
  assert.equal((h.output.at(-1) as Record<string, unknown>).codexMember, false);
  assert.ok(!JSON.stringify(h.output).includes(h.slot));
  assert.doesNotMatch(JSON.stringify(h.output), /engine_fixture/i);
});
