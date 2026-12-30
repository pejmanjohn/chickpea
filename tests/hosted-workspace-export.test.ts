import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  eraseObjectStorage, exportObjectPage, OBJECT_EXPORT_FORMAT, objectStorageDigest,
  type ObjectExportMode, type ObjectExportPage,
} from '../src/state/object-host.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';

const installationId = 'inst_workspace_export';
const local = [
  'hosted_workspace_delivery', 'hosted_workspace_dispatch', 'hosted_workspace_fee_event', 'hosted_workspace_launch',
];
const tail = { t: 'kv', key: 'last', value: 'kept' };
const padding = 'x'.repeat(2_048);

function populate(storage: FakeObjectStorage, tables: string[]) {
  for (const table of tables) {
    storage.sql.exec(`CREATE TABLE "${table}" (value TEXT)`);
    storage.sql.exec(`INSERT INTO "${table}" VALUES (?), (?)`, table, padding);
  }
}

function records(table: string) {
  return [
    { t: 'table', table, sql: `CREATE TABLE "${table}" (value TEXT)` },
    { t: 'row', table, row: { value: table } },
    { t: 'row', table, row: { value: padding } },
  ];
}

async function pages(storage: FakeObjectStorage, mode: ObjectExportMode) {
  const result: ObjectExportPage[] = [];
  let cursor: string | null = null;
  do {
    const page = await exportObjectPage(storage, { installationId, mode, cursor, maxBytes: 4_096 });
    assert.ok(page.records > 0 && result.length < 20, 'each page advances through the fixture');
    result.push(page);
    cursor = page.nextCursor;
  } while (cursor);
  return result;
}

for (const mode of ['full', 'portable'] as const) {
  test(`${mode} export omits local workspace records while restore and erasure cover them`, async (t) => {
    const storage = new FakeObjectStorage();
    t.after(() => storage.database.close());
    // SQLite folds ASCII case only. The Kelvin sign is a distinct identifier.
    const kept = [
      'config_agents', 'hosted_workspace_fee_events', 'hosted_workspace_launch_log',
      'hosted_wor\u212Aspace_launch', 'usage_measurements',
    ];
    populate(storage, kept);
    await storage.put(tail.key, tail.value);
    const baseline = await pages(storage, mode);
    assert.ok(baseline.length > 1);
    populate(storage, local);
    const whole = await exportObjectPage(storage, { installationId, mode });
    assert.equal(whole.nextCursor, null);
    assert.equal(whole.lines, baseline.map(page => page.lines).join(''));
    assert.deepEqual(whole.lines.trim().split('\n').map(line => JSON.parse(line)), [
      { t: 'object', format: OBJECT_EXPORT_FORMAT, mode },
      ...kept.flatMap(records),
      tail,
    ]);
    assert.deepEqual(await pages(storage, mode), baseline);
    let digest = await objectStorageDigest(storage, storage.objectId);
    for (const table of local) {
      storage.sql.exec(`UPDATE "${table}" SET value = 'changed' WHERE rowid = 1`);
      const next = await objectStorageDigest(storage, storage.objectId);
      assert.notEqual(next, digest, table);
      digest = next;
      assert.deepEqual(await pages(storage, mode), baseline, table);
    }
    assert.deepEqual(await eraseObjectStorage(storage), { erased: true });
    assert.deepEqual(storage.tables(), []);
    assert.equal((await storage.list()).size, 0);
  });

  test(`${mode} cursors inside an omitted table resume at the next definition or KV`, async (t) => {
    for (const last of [false, true]) {
      const storage = new FakeObjectStorage();
      t.after(() => storage.database.close());
      const tables = last ? local.map(name => name.toUpperCase()) : local;
      const earlier = last ? 'CONFIG_AGENTS' : 'config_agents';
      const later = last ? [] : ['usage_measurements'];
      populate(storage, [earlier, ...tables, ...later]);
      await storage.put(tail.key, tail.value);
      const expected = [...later.flatMap(records), tail];
      const lines = expected.map(record => JSON.stringify(record) + '\n').join('');
      for (const table of tables) {
        for (const state of [{ started: false }, { started: true, after: [1] }]) {
          const cursor = Buffer.from(JSON.stringify({ v: 1, mode, phase: 'sql', table, ...state })).toString('base64url');
          assert.deepEqual(await exportObjectPage(storage, { installationId, mode, cursor }),
            { lines, records: expected.length, nextCursor: null });
        }
      }
    }
  });
}
