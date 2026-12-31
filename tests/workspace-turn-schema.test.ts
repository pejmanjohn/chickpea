import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { configureWorkspaceTurnHost } from '../src/slack/workspace-turn-host.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { attachStateDb, StateSchemaMarker } from '../src/state/schema-lifecycle.ts';
import type { StateDb } from '../src/state/state-db.ts';
import { installWorkspaceTurnSchema } from '../src/state/workspace-turn-recovery.ts';

type Installer = Pick<StateDb, 'schema' | 'exec'>;
const unexpected = (): never => assert.fail('Schema installation must not open a turn');
const base = { read: unexpected, catalog: unexpected, connect: unexpected };
const host = { ...base, invocation: unexpected };
const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'installation_1' });

function fixture(t: TestContext) {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  t.after(() => configureWorkspaceTurnHost(undefined));
  return db;
}

test('only a scoped installation with an invocation factory runs the schema hook, never a warm attach', t => {
  const db = fixture(t);
  const installSchema = t.mock.fn((handle: Installer) => {
    assert.deepEqual(Object.keys(handle).sort(), ['exec', 'schema']);
    assert.equal(handle.schema, 'install');
    return undefined;
  });
  installWorkspaceTurnSchema(db, env);
  configureWorkspaceTurnHost(host);
  installWorkspaceTurnSchema(db, env);
  configureWorkspaceTurnHost({ ...base, installSchema });
  installWorkspaceTurnSchema(db, env);
  configureWorkspaceTurnHost({ ...host, installSchema });
  installWorkspaceTurnSchema(db, {});
  assert.equal(installSchema.mock.callCount(), 0);
  db.transaction(() => installWorkspaceTurnSchema(db, env));
  assert.equal(installSchema.mock.callCount(), 1);
  installWorkspaceTurnSchema(attachStateDb(db), env);
  assert.equal(installSchema.mock.callCount(), 1);
});

test('an additive installer preserves existing data on upgrades and unmarked starts', t => {
  const db = fixture(t);
  const installSchema = t.mock.fn(({ exec }: Installer) => {
    exec('CREATE TABLE IF NOT EXISTS fixture_turn (id TEXT PRIMARY KEY)');
    return undefined;
  });
  configureWorkspaceTurnHost({ ...host, installSchema });
  const start = (version?: string) => {
    const marker = version && new StateSchemaMarker(db, version);
    if (marker && marker.isInstalled()) return;
    db.transaction(() => {
      installWorkspaceTurnSchema(db, env);
      if (marker) marker.record(1);
    });
  };
  start('worker:first');
  db.run('INSERT INTO fixture_turn VALUES (?)', 'original');
  start('worker:second');
  start('worker:second');
  start();
  start();
  assert.equal(installSchema.mock.callCount(), 4);
  assert.equal(db.get('SELECT id FROM fixture_turn')?.id, 'original');
});

test('a failed workspace schema install leaves the prior marker and no partial table', t => {
  const db = fixture(t);
  const prior = new StateSchemaMarker(db, 'worker:prior');
  const next = new StateSchemaMarker(db, 'worker:next');
  prior.record(1);
  const install = () => db.transaction(() => {
    installWorkspaceTurnSchema(db, env);
    next.record(2);
  });
  const create = (handle: Installer) => handle.exec('CREATE TABLE fixture_turn (id TEXT PRIMARY KEY)');
  configureWorkspaceTurnHost({
    ...host,
    installSchema(handle) {
      create(handle);
      throw new Error('Interrupted workspace install');
    },
  });
  assert.throws(install, /Interrupted workspace install/);
  assert(prior.isInstalled() && !next.isInstalled());
  assert.equal(db.get("SELECT name FROM sqlite_master WHERE name = 'fixture_turn'"), undefined);
  configureWorkspaceTurnHost({ ...host, installSchema(handle) { create(handle); return undefined; } });
  install();
  assert(next.isInstalled());
  assert(db.get("SELECT name FROM sqlite_master WHERE name = 'fixture_turn'"));
});

test('the installer cannot run delayed statements after success or failure', async t => {
  const db = fixture(t);
  const install = () => db.transaction(() => installWorkspaceTurnSchema(db, env));
  for (const fail of [true, false]) {
    let delayed: Promise<void> | undefined;
    configureWorkspaceTurnHost({
      ...host,
      installSchema({ exec }) {
        delayed = Promise.resolve().then(() => exec('CREATE TABLE late (id TEXT PRIMARY KEY)'));
        if (fail) throw new Error('Interrupted install');
        return undefined;
      },
    });
    if (fail) assert.throws(install, /Interrupted install/);
    else install();
    assert(delayed);
    await assert.rejects(delayed, /installation has ended/);
    assert.equal(db.get("SELECT name FROM sqlite_master WHERE name = 'late'"), undefined);
  }
});

test('a workspace installer must finish synchronously under the original host registration', t => {
  const db = fixture(t);
  const install = () => db.transaction(() => installWorkspaceTurnSchema(db, env));
  for (const installSchema of [async () => undefined, () => ({ then() {} })]) {
    // @ts-expect-error A JavaScript host can still return a promise or thenable.
    configureWorkspaceTurnHost({ ...host, installSchema });
    assert.throws(install);
  }
  configureWorkspaceTurnHost({ ...host, installSchema() { configureWorkspaceTurnHost(host); return undefined; } });
  assert.throws(install);
});
