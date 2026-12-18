import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';

// @ts-expect-error Deployment tooling is JavaScript.
import { mainSecretMutation, nativeEngineCommand } from '../scripts/native-engine-deploy.mjs';
// @ts-expect-error Deployment tooling is JavaScript.
import { beginEnvironmentDeployment, completeEnvironmentDeployment, preflightEnvironmentMutation, readEnvironmentDeployReceipt } from '../scripts/lib/environment-preflight.mjs';
// @ts-expect-error Deployment tooling is JavaScript.
import { assertLiveEnvironmentClaim, claimEnvironment } from '../scripts/lib/environment-registry.mjs';
import { authority, fixture, git, localContract } from './environment-preflight.fixture.ts';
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
const placeholder = 'disabled-parked-native-engine';
const token = 'fake-private-engine-credential';
const secret = 'NATIVE_ENGINE_CLAUDE_TOKEN';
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
    expiresAt: now + 2 * 86_400_000, remaining: 86_400_000, moved: false, changedAfterUpload: false,
    signal: '', stderr: token, badImage: '', failPark: false, failSettings: false, failDelete: false, duplicate: false,
    otherBinding: false, wrongService: false, routes: vars.CHICKPEA_NATIVE_ENGINES, rotateAfterListing: false,
    settings: { logpush: false, observability: { enabled: false }, tail_consumers: [] } as Record<string, unknown>,
    exists: true, app: true, wrongId: false, keepApp: false, name, appName: app, policy: 'durable_object', namespace: id,
    tags: [tag], repo: app, exposed: false, bound: false, leftover: false, ended: false, rotated: false,
    version: registration.servingVersion, nonce: 'nonce', vars, failUpload: false, failPush: false,
    configPath: '', context: '', upload: '', uploadedValue: '', clock: now,
  };
  const env: NodeJS.ProcessEnv = {
    CHICKPEA_DEPLOY_TARGET: 'cobalt', CLOUDFLARE_ACCOUNT_ID: account, WRANGLER_CI_OVERRIDE_NAME: lane,
    NODE_OPTIONS: '--untrusted', CLOUDFLARE_API_BASE_URL: 'https://invalid.example', OTHER: token,
    CHICKPEA_NATIVE_ENGINES: vars.CHICKPEA_NATIVE_ENGINES, CHICKPEA_ENGINE_UNTIL: vars.CHICKPEA_ENGINE_UNTIL,
  };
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
  const signals = Object.assign(new EventEmitter(), { exit(code: number) {
    assert.equal(existsSync(state.upload), false);
    throw new Error('signal exit ' + code);
  } });
  const tools = {
    signals,
    beginMain: async () => ({
      recheck: () => events.push('main fence'),
      complete: (version: string) => events.push('receipt ' + version),
    }),
    env, now: () => state.clock, print: (value: unknown) => output.push(value),
    claim: (_target: string, options: { ownerHeadMayMove: boolean }) => {
      if (state.moved && !options.ownerHeadMayMove) throw new Error('CLAIM_REVISION_MISMATCH');
      return { claim: { leaseNonce: state.nonce, claimedRevision: 'head', target: 'cobalt', expiresAt: new Date(state.expiresAt).toISOString() }, registration };
    },
    lease: () => events.push('lease'), checkIdle: (_target: string, options: { ownerHeadMayMove: boolean }) => {
      if (state.moved && !options.ownerHeadMayMove) throw new Error('CLAIM_REVISION_MISMATCH');
      events.push('idle');
    },
    openWindow: (options: unknown) => {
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
    async child(binary: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; stdio: string[] }, active: unknown) {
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
      if (command[0] === 'whoami') return { status: 0, stdout: JSON.stringify({ accounts: [{ id: account }] }) };
      if (command[0] === 'auth') return { status: 0, stdout: JSON.stringify({ type: 'oauth', token: 'fake-cloudflare' }) };
      assert.equal(active, command[2] === 'list' ? undefined : window);
      if (command[1] === 'build') {
        state.context = command[2]!;
        assert.deepEqual(readdirSync(state.context).sort(), ['Dockerfile', 'daemon.mjs', 'daemon.sha256']);
        for (const entry of readdirSync(state.context)) assert.ok(!readFileSync(join(state.context, entry)).includes(token));
        if (state.rotated) state.nonce = 'changed';
      } else if (command[1] === 'push') {
        return { status: 0, stdout: tag + ': digest: ' + digest + ' size: 123\nPushed image: ' +
          (state.failPush ? repository + '-wrong' : repository) + ':' + tag + '\n' };
      } else if (command[0] === 'deploy') {
        state.upload = command[2]!;
        assert.equal(statSync(state.upload).mode & 0o077, 0);
        const payload = JSON.parse(readFileSync(state.upload, 'utf8'));
        assert.deepEqual(Object.keys(payload), [secret]);
        state.uploadedValue = payload[secret];
        assert.deepEqual(config, {
          name, account_id: account, main: resolve('src/sandbox/native/engine-worker.ts'),
          compatibility_date: '2026-09-30', compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'],
          workers_dev: false, preview_urls: false, routes: [],
          observability: { enabled: false, logs: { enabled: false, invocation_logs: false }, traces: { enabled: false } },
          logpush: false, tail_consumers: [], streaming_tail_consumers: [], upload_source_maps: false,
          vars: { ...vars, CHICKPEA_ENGINE_UNTIL: String(Math.min(Number(env.CHICKPEA_ENGINE_UNTIL), state.expiresAt,
            now + state.remaining, now + 86_400_000)) },
          durable_objects: { bindings: [{ name: 'ENGINE', class_name: 'NativeEngine' }] },
          migrations: [{ tag: 'v1', new_sqlite_classes: ['NativeEngine'] }],
          containers: [{ name: app, class_name: 'NativeEngine', scheduling_policy: 'durable_object',
            images: { engine: { image } }, observability: { logs: { enabled: false } } }],
        });
        state.vars = config.vars;
        state.exists = state.app = true;
        if (state.signal) signals.emit(state.signal);
        if (state.changedAfterUpload) state.moved = true;
        if (state.failUpload) return { status: 1, stdout: token, stderr: state.stderr };
      } else if (command[2] === 'list') {
        if (state.rotateAfterListing) state.nonce = 'rotated';
        return { status: 0, stdout: JSON.stringify(state.tags.length ? [{ name: state.repo, tags: state.tags }] : []) };
      } else if (command[2] === 'delete') {
        mutations.push(command[3]!);
        state.tags = state.tags.filter(value => app + ':' + value !== command[3]);
      } else assert.fail('unexpected child');
      return { status: 0, stdout: token };
    },
    async fetchImpl(url: string, init: RequestInit) {
      const base = 'https://api.cloudflare.com/client/v4/accounts/' + account;
      assert.ok(url.startsWith(base + '/'));
      assert.deepEqual(init.headers, { Authorization: 'Bearer fake-cloudflare', ...(init.method === 'PUT' && { 'Content-Type': 'application/json' }) });
      assert.equal(init.redirect, 'error');
      const path = url.slice(base.length);
      const ok = (result: unknown) => Response.json({ success: true, result });
      if (init.method === 'PUT') {
        mutations.push(path);
        assert.equal(path, '/workers/scripts/' + name + '/secrets');
        assert.deepEqual(JSON.parse(String(init.body)), { name: secret, type: 'secret_text', text: placeholder });
        if (state.failPark) return Response.json({ success: false }, { status: 403 });
        state.uploadedValue = placeholder;
        return ok({});
      }
      if (init.method === 'PATCH') {
        mutations.push(path);
        assert.equal(path, '/workers/scripts/' + name + '/settings');
        assert.ok(init.body instanceof FormData);
        assert.deepEqual(JSON.parse(String(init.body.get('settings'))), { bindings: [
          { type: 'durable_object_namespace', name: 'ENGINE', class_name: 'NativeEngine' },
          { name: secret, type: 'secret_text', text: placeholder },
          ...Object.entries(inert).map(([name, text]) => ({ name, type: 'plain_text', text })),
        ] });
        if (state.failSettings) return Response.json({ success: false }, { status: 400 });
        state.vars = inert;
        return ok({});
      }
      if (init.method === 'DELETE') {
        mutations.push(path);
        if (path === '/containers/applications/' + id) state.app = state.keepApp;
        else if (path === '/workers/services/' + name + '?force=false') {
          if (state.failDelete) return Response.json({ success: false }, { status: 409 });
          state.exists = false;
        } else if (path === '/workers/scripts/' + lane + '/secrets/' + secret) {
          state.leftover = false;
          state.version = 'updated-main';
        }
        else assert.fail('unexpected delete');
        return ok({});
      }
      assert.equal(init.method, 'GET');
      if (path === '/workers/services/' + name) return state.exists
        ? ok({ id: state.name, default_environment: { environment: 'production', script: { migration_tag: 'v1' } } })
        : Response.json({ success: false, errors: [{ code: 10090 }] }, { status: 404 });
      if (path === '/workers/scripts/' + name + '/settings') return ok(state.settings);
      if (path === '/containers/applications/' + id) return ok({ id, name: state.wrongId ? 'other' : app });
      if (path === '/containers/applications?name=' + app) return ok(state.app ? Array(state.duplicate ? 2 : 1).fill({
        id, name: state.appName, scheduling_policy: state.policy, durable_objects: { namespace_id: state.namespace },
      }) : []);
      const mainBindings = [
        { type: 'd1', id: 'db', name: 'AUTH_DB' },
        { name: 'TAG_STATE', type: 'durable_object_namespace', class_name: 'TagStateStore', namespace_id: 'state' },
        ...(state.leftover ? [{ name: secret, type: 'secret_text', text: token }] : []),
        ...(state.bound ? [{ name: 'ENGINE' }, { name: 'CHICKPEA_NATIVE_ENGINES', type: 'plain_text', text: state.routes }] : []),
        ...(state.otherBinding ? [{ name: 'OTHER', script_name: name }] : []),
        ...(state.wrongService ? [{ name: 'OTHER', service: name }] : []),
      ];
      if (path === '/workers/scripts/' + lane + '/settings') return ok({ bindings: mainBindings });
      for (const worker of [lane, name]) {
        const version = worker === lane ? state.version : 'version-companion';
        if (path === '/workers/scripts/' + worker + '/deployments' && state.moved && !state.changedAfterUpload) return ok({});
        if (path === '/workers/scripts/' + worker + '/deployments') return ok({ deployments: [{ versions: [{ percentage: 100, version_id: version }] }] });
        if (path === '/workers/scripts/' + lane + '/versions/' + registration.servingVersion && state.version !== registration.servingVersion) {
          return Response.json({ success: false }, { status: 404 });
        }
        if (path === '/workers/scripts/' + worker + '/versions/' + version) return ok({ id: version, resources: {
          bindings: worker === lane ? mainBindings : [
            { name: 'ENGINE', type: 'durable_object_namespace', class_name: 'NativeEngine', namespace_id: id, script_name: name },
            { name: secret, type: 'secret_text', text: token },
            ...Object.entries(state.vars).map(([key, text]) => ({ type: 'plain_text', name: key, text })),
          ],
          script_runtime: { containers: [{ name: app, class_name: 'NativeEngine', images: { engine: state.upload && state.badImage || image } }] },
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
  const run = (action: string, ...extra: string[]) => nativeEngineCommand(
    action === 'deploy' ? [action, '--secrets-file', file, ...extra] : [action, ...extra], tools);
  return { run, file, directory, signals, env, state, calls, events, output, mutations, registration };
}

test('plan cannot open a mutation window, contact the provider, stage files or need the private token', async t => {
  const h = harness(t);
  rmSync(h.file);
  await h.run('plan');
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
  assert.deepEqual(h.output, [{ name, exists: true, application, publicRoute: false, vars, image: shownImage, mainWorkerSecrets: { [secret]: false } }]);
  assert.deepEqual(h.events, []);
  h.state.exposed = true;
  await assert.rejects(h.run('verify'), /exposure/);
});

test('verify flags a leftover main Worker token by name without disclosing its value', async t => {
  const h = harness(t);
  h.state.leftover = true;
  await h.run('verify');
  assert.deepEqual(h.output, [{ name, exists: true, application, publicRoute: false, vars, image: shownImage, mainWorkerSecrets: { [secret]: true } }]);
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
  const result = await engine.engineLink({ op: 'start', turn, request: { job: jobFor(), command: startCommand } });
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

test('delete removes the exact application, then Worker, then tags and reports a fresh inventory', async t => {
  const h = harness(t);
  await h.run('delete');
  assert.deepEqual(h.mutations, ['/containers/applications/' + id, '/workers/services/' + name + '?force=false', app + ':' + tag]);
  assert.deepEqual(h.calls, [auth, list, ['containers', 'images', 'delete', app + ':' + tag, '--skip-confirmation'], list]);
  assert.deepEqual(h.output, [{ name, exists: false, application: null, images: [] }]);
});

test('a delete that leaves the application behind reports the remaining resources and stops before Worker removal', async t => {
  const h = harness(t);
  h.state.keepApp = true;
  await assert.rejects(h.run('delete'), /resources remain/);
  assert.deepEqual(h.mutations, ['/containers/applications/' + id]);
  assert.deepEqual(h.output, [{ name, exists: true, application: app, images: [app + ':' + tag] }]);
  assert.ok(!h.events.includes('commit'));
});

test('a moved HEAD, unreachable remote, stale admission and broken companion readback cannot strand park or delete', async t => {
  const h = harness(t);
  Object.assign(h.state, { moved: true, exposed: true, name: 'malformed', namespace: 'different', settings: {} });
  await assert.rejects(h.run('deploy'), /CLAIM_REVISION_MISMATCH/);
  await h.run('park');
  assert.equal(h.state.uploadedValue, placeholder);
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

test('remove-main-secret cannot choose another worker or secret and records the updated serving version', async t => {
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
  await h.run('remove-main-secret');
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

test('upload signals unlink the private token before exiting with signal status and leave no handlers', async t => {
  for (const [signal, code] of Object.entries({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 })) {
    const h = harness(t);
    h.state.signal = signal;
    await assert.rejects(h.run('deploy'), new RegExp('signal exit ' + code));
    assert.equal(existsSync(h.state.upload), false);
    assert.deepEqual(h.signals.eventNames(), []);
    assert.ok(!h.events.includes('commit'));
  }
});

test('expiry never exceeds a day, claim, deploy window or shorter operator deadline', async t => {
  for (const [requested, claim, available, expected] of [
    [100_000_000, 110_000_000, 120_000_000, 86_400_000], [3600000, 20000, 30000, 20000],
    [3600000, 30000, 20000, 20000], [10000, 30000, 20000, 10000],
  ] as const) {
    const h = harness(t);
    h.env.CHICKPEA_ENGINE_UNTIL = String(now + requested);
    h.state.remaining = available;
    h.state.expiresAt = now + claim;
    await h.run('deploy');
    assert.equal(h.state.vars.CHICKPEA_ENGINE_UNTIL, String(now + expected));
  }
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

test('losing the target lock race leaves no orphan recovery header', async t => {
  const h = harness(t);
  const lock = join(h.directory, 'target.lock');
  writeFileSync(lock, '{}', { mode: 0o600 });
  try {
    await assert.rejects(h.run('park'), /LOCK/);
    assert.deepEqual(readdirSync(join(h.directory, 'runs')), []);
  } finally {
    rmSync(lock);
  }
});

test('a secret-only activation retains the prior stamp and advances the main receipt under the existing claim', async t => {
  const f = fixture();
  t.after(() => rmSync(f.parent, { recursive: true, force: true }));
  claimEnvironment('amber', f.options);
  let activeVersion = 'version-amber';
  let deploymentMetadata: unknown = null;
  const options = { ...f.options, localContract: localContract(), observeAuthority: async () => authority('amber', { activeVersion, deploymentMetadata }) };
  const preflight = await preflightEnvironmentMutation('amber', options);
  const mutationLease = beginEnvironmentDeployment(preflight, options);
  deploymentMetadata = preflight.deploymentMetadata;
  activeVersion = 'version-unbound';
  const before = await completeEnvironmentDeployment(preflight, { ...options, deployedVersion: activeVersion, mutationLease });
  const { registration } = assertLiveEnvironmentClaim('amber', options);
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
