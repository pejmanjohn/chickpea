import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';

// @ts-expect-error Deployment tooling is JavaScript.
import { nativeEngineCommand } from '../scripts/native-engine-deploy.mjs';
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
    exists: true, app: true, hiddenApp: false, keepApp: false, name, appName: app, policy: 'durable_object', namespace: id,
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
    ended: () => state.ended,
    commit(receipt: unknown) { assert.equal(receipt, null); events.push('commit'); },
    abort() { events.push('close'); },
  };
  const tools = {
    env, now: () => state.clock, print: (value: unknown) => output.push(value),
    claim: () => ({ claim: { leaseNonce: state.nonce, claimedRevision: 'head', target: 'cobalt' }, registration }),
    lease: () => events.push('lease'), checkIdle: () => events.push('idle'),
    openWindow: (options: unknown) => {
      assert.ok(existsSync(join(directory, 'target.lock')));
      events.push(options);
      return window;
    },
    admit: () => 'candidate', recheck: (candidate: string) => assert.equal(candidate, 'candidate'),
    async child(binary: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; stdio: string[] }, active: unknown) {
      const configPath = join(options.cwd, 'wrangler.json');
      assert.ok(!configPath.startsWith(process.cwd() + '/'));
      assert.equal(binary, process.execPath);
      assert.equal(args[0], resolve('node_modules/wrangler/bin/wrangler.js'));
      assert.deepEqual(args.slice(-2), ['--config', configPath]);
      assert.deepEqual(options.stdio, ['ignore', 'pipe', 'ignore']);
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
      assert.equal(active, window);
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
          vars: payload[secret] === token ? vars : inert,
          durable_objects: { bindings: [{ name: 'ENGINE', class_name: 'NativeEngine' }] },
          migrations: [{ tag: 'v1', new_sqlite_classes: ['NativeEngine'] }],
          containers: [{ name: app, class_name: 'NativeEngine', scheduling_policy: 'durable_object',
            images: { engine: { image } }, observability: { logs: { enabled: false } } }],
        });
        state.vars = config.vars;
        state.exists = state.app = true;
        if (state.failUpload) return { status: 1, stdout: token, stderr: token };
      } else if (command[2] === 'list') {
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
      assert.deepEqual(init.headers, { Authorization: 'Bearer fake-cloudflare' });
      assert.equal(init.redirect, 'error');
      const path = url.slice(base.length);
      const ok = (result: unknown) => Response.json({ success: true, result });
      if (init.method === 'DELETE') {
        mutations.push(path);
        if (path === '/containers/applications/' + id) state.app = state.keepApp;
        else if (path === '/workers/services/' + name + '?force=false') state.exists = false;
        else assert.fail('unexpected delete');
        return ok({});
      }
      assert.equal(init.method, 'GET');
      if (path === '/workers/services/' + name) return state.exists
        ? ok({ id: state.name, default_environment: { environment: 'production', script: { migration_tag: 'v1' } } })
        : Response.json({ success: false, errors: [{ code: 10090 }] }, { status: 404 });
      if (path === '/containers/applications/' + id) return state.hiddenApp
        ? ok({ name: 'other' }) : Response.json({ success: false }, { status: 404 });
      if (path === '/containers/applications?name=' + app) return ok(state.app ? [{
        id, name: state.appName, scheduling_policy: state.policy, durable_objects: { namespace_id: state.namespace },
      }] : []);
      for (const worker of [lane, name]) {
        const version = worker === lane ? state.version : 'version-companion';
        if (path === '/workers/scripts/' + worker + '/deployments') return ok({ deployments: [{ versions: [{ percentage: 100, version_id: version }] }] });
        if (path === '/workers/scripts/' + worker + '/versions/' + version) return ok({ id: version, resources: {
          bindings: worker === lane ? [
            { type: 'd1', id: 'db', name: 'AUTH_DB' },
            { name: 'TAG_STATE', type: 'durable_object_namespace', class_name: 'TagStateStore', namespace_id: 'state' },
            ...(state.leftover ? [{ name: secret, type: 'secret_text', text: token }] : []),
            ...(state.bound ? [{ name: 'ENGINE', script_name: name }] : []),
          ] : [
            { name: 'ENGINE', type: 'durable_object_namespace', class_name: 'NativeEngine', namespace_id: id, script_name: name },
            { name: secret, type: 'secret_text', text: token },
            ...Object.entries(state.vars).map(([key, text]) => ({ type: 'plain_text', name: key, text })),
          ],
          script_runtime: { containers: [{ name: app, class_name: 'NativeEngine', images: { engine: image } }] },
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
  return { run, file, env, state, calls, events, output, mutations, registration };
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

test('bad deadlines, loose permissions, extra secrets and an inert token cannot reach Wrangler', async t => {
  const h = harness(t);
  for (const until of [undefined, '0', String(now), String(now + 86_400_001), '1e18']) {
    h.env.CHICKPEA_ENGINE_UNTIL = until;
    await assert.rejects(h.run('deploy'), /24 hours/);
  }
  h.env.CHICKPEA_ENGINE_UNTIL = vars.CHICKPEA_ENGINE_UNTIL;
  chmodSync(h.file, 0o644);
  await assert.rejects(h.run('deploy'), /private/);
  chmodSync(h.file, 0o600);
  for (const value of [{ [secret]: token, OTHER: token }, { [secret]: 'disabled-parked-native-engine' }, { OTHER: token }]) {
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
  assert.deepEqual(h.output, [{ name, exists: true, application, publicRoute: false, vars, image, mainWorkerSecrets: { [secret]: false } }]);
  assert.deepEqual(h.events, []);
  h.state.exposed = true;
  await assert.rejects(h.run('verify'), /exposure/);
});

test('verify flags a leftover main Worker token by name without disclosing its value', async t => {
  const h = harness(t);
  h.state.leftover = true;
  await h.run('verify');
  assert.deepEqual(h.output, [{ name, exists: true, application, publicRoute: false, vars, image, mainWorkerSecrets: { [secret]: true } }]);
  assert.deepEqual(h.mutations, []);
});

test('park replaces the secret without rebuilding and the parked runtime refuses a valid grant before starting a container', async t => {
  const h = harness(t);
  rmSync(h.file);
  await h.run('park');
  assert.deepEqual(h.calls, [auth, ['deploy', '--secrets-file', h.state.upload]]);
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

test('delete never removes a lookalike, a different namespace, a still-bound Worker or the wrong registry', async t => {
  for (const override of [{ appName: app + '-old' }, { app: false, hiddenApp: true }, { policy: 'default' }, { namespace: 'other' }, { name: lane },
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
  assert.deepEqual(h.output, [{ name, exists: true, application, publicRoute: false, vars, image, images: [app + ':' + tag] }]);
  assert.ok(!h.events.includes('commit'));
});
