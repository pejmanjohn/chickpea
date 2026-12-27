import assert from 'node:assert/strict';
import { test } from 'node:test';
import bundled from '../catalog/engines.json' with { type: 'json' };
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { checkEnginePublication, parseEngineDocument } from '../src/model-catalog/engine-schema.ts';
import { activateEngineModels, engineModels, engineRevision, resetEngineModelsForTests } from '../src/model-catalog/engines.ts';
import {
  activateStoredModelCatalog, catalogSettings, ENGINE_MODELS_URL, loadModelCatalog, refreshEngineModels,
} from '../src/model-catalog/refresh.ts';
import { ENGINE_MODEL_SETTING_KEYS, MODEL_CATALOG_SETTING_KEYS, engineStore } from '../src/model-catalog/store.ts';
import { specs } from '../src/sandbox/native/engine-spec.ts';

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const row = { id: 'gpt-900-beta', name: 'Beta', contextWindow: 100000, maxTokens: 10000, efforts: ['medium'] };
function document(revision = bundled.revision + 2) {
  return { schemaVersion: 1, revision, generatedAt: '2026-12-27T00:00:00Z', engines: {
    codex: [row], 'claude-code': [{ ...row, id: 'claude-test-beta' }],
  } };
}

test('readers skip unusable rows and tolerate additions, publishers check every field and id', () => {
  const base = document();
  const read = (codex: unknown[]) => parseEngineDocument({ ...base, engines: { ...base.engines, codex } }, specs);
  const extra = { ...base, future: true, engines: { ...base.engines, future: [], codex: [{ ...row, future: true }] } };
  assert.deepEqual(parseEngineDocument(extra, specs), base);
  assert.throws(() => checkEnginePublication(bytes(extra)), /Unknown/);
  for (const bad of [null, { id: 'gpt-no' }, { maxTokens: -1 }, { contextWindow: 'large' }, { name: '' },
    { efforts: [] }, { efforts: ['high', 'low'] }, { efforts: ['ultra'] }, { minVersion: '1' },
    { thinking: 'budget' }, { clientWindow: 10 }, { legacy: 'yes' }]) {
    const candidate = bad && { ...row, id: 'gpt-901', ...bad };
    assert.deepEqual(read([candidate, row]).engines.codex, [row]);
    assert.throws(() => read([candidate]));
    assert.throws(() => checkEnginePublication(bytes({
      ...base, engines: { ...base.engines, codex: [candidate, row] },
    })));
  }
  const newer = { ...row, id: 'gpt-901', minVersion: '0.1000.0' };
  assert.deepEqual(read([newer, row]).engines.codex, [row]);
  assert.throws(() => read([newer, { ...row, legacy: true }]), /No offered/);
  for (const fields of [{ schemaVersion: 2 }, { revision: 0 }, { revision: 2.5 }]) {
    assert.throws(() => parseEngineDocument({ ...base, ...fields }, specs));
  }
  const publish = (codex: unknown[], revision = base.revision + 1) =>
    checkEnginePublication(bytes({ ...base, revision, engines: { ...base.engines, codex } }), bytes(base));
  assert.throws(() => publish([row, row]), /duplicate/);
  assert.throws(() => publish([newer]), /legacy/);
  assert.throws(() => publish([newer, row], base.revision), /revision/);
  publish([newer, { ...row, legacy: true }]);
});

test('limit typos are skipped by readers and rejected by publishers', () => {
  const base = document();
  for (const limits of [{ contextWindow: 10_000_001 }, { clientWindow: 10_000_001 },
    { contextWindow: 9e15, maxTokens: 9e15 }]) {
    const bad = { ...row, id: 'gpt-903', ...limits };
    const list = { ...base, engines: { ...base.engines, codex: [bad, row] } };
    assert.deepEqual(parseEngineDocument(list, specs).engines.codex, [row]);
    assert.throws(() => checkEnginePublication(bytes(list)), /Invalid/);
  }
  const largest = { ...row, contextWindow: 10_000_000, maxTokens: 10_000_000 };
  checkEnginePublication(bytes({ ...base, engines: { ...base.engines, codex: [largest] } }));
});

test('an older read cannot roll back a running installation unless bundled mode is selected', async t => {
  const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'racing' });
  const settings = new SqliteSettingsStore(':memory:');
  t.after(() => settings.close());
  await engineStore.accept(settings, { bytes: bytes(document()), checkedAt: 1, nextRefreshAt: 2 });
  const stale = await settings.getSettings(catalogSettings);
  const latest = document(document().revision + 1);
  await engineStore.accept(settings, { bytes: bytes(latest), checkedAt: 2, nextRefreshAt: 3 });
  await loadModelCatalog(settings, env);
  activateStoredModelCatalog(stale, env);
  assert.equal(engineRevision(env), latest.revision);
  activateStoredModelCatalog([], env);
  assert.equal(engineRevision(env), latest.revision);
  activateStoredModelCatalog(['bundled', ...stale.slice(1)], env);
  assert.equal(engineRevision(env), bundled.revision);
});

test('a running turn keeps its own engine limits through eviction by 65 other installations', () => {
  const scope = (installationId: string) => scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId });
  const env = scope('still_running');
  const peer = scope('still_running');
  activateEngineModels(parseEngineDocument(document(), specs), env);
  assert.deepEqual(engineModels('codex', peer), [row]);
  for (let i = 0; i < 65; i++) activateEngineModels(undefined, scope('other_' + i));
  assert.deepEqual(engineModels('codex', env), [row]);
  const newer = document(document().revision + 1);
  activateEngineModels(parseEngineDocument(newer, specs), scope('still_running'));
  assert.equal(engineRevision(env), newer.revision);
  activateStoredModelCatalog(['bundled'], env);
  assert.equal(engineRevision(peer), bundled.revision);
  assert.equal(engineRevision(scope('unrelated')), bundled.revision);
});

test('engine refresh has its own hourly lease, validator, URL and last good copy', async t => {
  const settings = new SqliteSettingsStore(':memory:');
  t.after(() => { settings.close(); resetEngineModelsForTests(); });
  const now = () => 100;
  const options = { settings, now, env: { CHICKPEA_ENGINE_MODELS_URL: 'https://example.org/engines' } };
  const current = document();
  const future = { ...row, id: 'gpt-902', minVersion: '999.0.0' };
  current.engines.codex.push(future);
  const fetch: typeof globalThis.fetch = async (url, init) => {
    assert.equal(String(url), options.env.CHICKPEA_ENGINE_MODELS_URL);
    assert.equal(init?.redirect, 'manual');
    return Response.json(current, { headers: { etag: '"models"' } });
  };
  assert.equal((await refreshEngineModels({ ...options, fetch })).status, 'activated');
  assert.equal((await engineStore.read(settings))?.nextRefreshAt, 3600100);
  assert.equal(await settings.getSetting(MODEL_CATALOG_SETTING_KEYS.lkg), undefined);
  assert.equal((await refreshEngineModels({ ...options, fetch: async () => assert.fail() })).status, 'fresh');
  const forced = { ...options, force: true };
  const modified = await refreshEngineModels({ ...forced, env: { CHICKPEA_ENGINE_MODELS_URL: 'http://example.org/' },
    fetch: async (url, init) => {
      assert.equal(String(url), ENGINE_MODELS_URL);
      assert.equal(new Headers(init?.headers).get('if-none-match'), '"models"');
      return new Response(null, { status: 304 });
    },
  });
  assert.equal(modified.status, 'not_modified');
  // A pin upgrade must recover the skipped row even after a 304.
  const persisted = JSON.parse((await settings.getSetting(ENGINE_MODEL_SETTING_KEYS.lkg))!);
  assert.deepEqual(parseEngineDocument(persisted.document, { ...specs, codex: { version: '999.0.0' } }).engines.codex, [row, future]);
  for (const response of [new Response(null, { status: 302 }), new Response(null, { status: 503 }),
    new Response(' '.repeat(128 * 1024 + 1)), Response.json({ ...current, schemaVersion: 2 })]) {
    assert.equal((await refreshEngineModels({ ...forced, fetch: async () => response })).status, 'failed');
    assert.deepEqual(engineModels('codex'), [row]);
  }
  assert.equal((await refreshEngineModels({ ...forced, fetch: async () => Response.json(document(current.revision - 1)) })).status, 'stale');
  await engineStore.acquire(settings, 'other', now());
  assert.equal((await refreshEngineModels({ ...forced, fetch: async () => assert.fail() })).status, 'lease_held');
  await settings.setSetting(MODEL_CATALOG_SETTING_KEYS.mode, 'bundled');
  assert.equal((await refreshEngineModels({ ...forced, fetch: async () => assert.fail() })).status, 'bundled');
  assert.equal(engineRevision(), bundled.revision);
});

test('sync and async readers isolate installations, prefer bundled on ties and ignore corrupt state', async t => {
  const env = (installationId: string) => scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId });
  const a = env('inst_first'), b = env('inst_second');
  const settings = new SqliteSettingsStore(':memory:');
  t.after(() => settings.close());
  const candidate = { checkedAt: 1, nextRefreshAt: 2 };
  await engineStore.accept(settings, { ...candidate, bytes: bytes(document(bundled.revision)) });
  await loadModelCatalog(settings, a);
  assert.notDeepEqual(engineModels('codex', a), [row]);
  await engineStore.accept(settings, { ...candidate, bytes: bytes(document()) });
  activateStoredModelCatalog(await settings.getSettings(catalogSettings), b);
  assert.deepEqual(engineModels('codex', b), [row]);
  assert.equal(engineRevision(a), bundled.revision);
  activateEngineModels({ ...parseEngineDocument(document(), specs), revision: bundled.revision - 1 }, a);
  assert.equal(engineRevision(a), bundled.revision);
  await settings.setSetting(ENGINE_MODEL_SETTING_KEYS.lkg, '{');
  const cold = env('inst_cold');
  await loadModelCatalog(settings, cold);
  assert.equal(engineRevision(cold), bundled.revision);
  await loadModelCatalog(settings, b);
  assert.equal(engineRevision(b), document().revision);
});
