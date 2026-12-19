import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { SqliteConfigStore } from '../src/config/store.ts';
import type { AgentConnectionBinding, AgentConnectionBindingInput } from '../src/config/types.ts';
import { MANAGED_CONNECTOR_CATALOG, intersectManagedResourceConstraints } from '../src/connections/catalog/index.ts';
import {
  GoogleFileChoiceError,
  applyGoogleFileChange,
  keepCreatedFile,
  parseGoogleFileId,
  updateGoogleFileChoice,
} from '../src/connections/google-file-choice.ts';
import {
  MAX_GOOGLE_FILES,
  googleFileEntry,
  readGoogleFileChoice,
  type GoogleFileChoice,
  type GoogleFileId,
  type GoogleFileLabel,
} from '../src/connections/google-files.ts';
import { toAgentConnectionBindingView } from '../src/connections/store.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';

const SHEET = 'application/vnd.google-apps.spreadsheet';
const BUDGET = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE' as GoogleFileId;
const REPORT = '1zYxWvUtSrQpOnMlKjIhGfEdCbA9876543210-_zYxWv' as GoogleFileId;
const DRAFT = '1DraftDraftDraftDraftDraft_Draft-Draft000000' as GoogleFileId;
const fileId = (index: number) => `1file${String(index).padStart(39, '0')}` as GoogleFileId;
const BINDING_ENTRY = /^[a-z0-9][a-z0-9_-]{0,127}$/;

test('a file is named by its bare id or a link to that one file, and nothing else', () => {
  for (const raw of [
    BUDGET,
    ` ${BUDGET} `,
    `https://docs.google.com/spreadsheets/d/${BUDGET}/edit#gid=0`,
    `https://docs.google.com/spreadsheets/u/1/d/${BUDGET}/edit`,
    `https://docs.google.com/document/d/${BUDGET}/edit?tab=t.0`,
    `https://docs.google.com/presentation/d/${BUDGET}`,
    `https://drive.google.com/file/d/${BUDGET}/view?usp=sharing`,
    `https://drive.google.com/open?id=${BUDGET}`,
    `docs.google.com/spreadsheets/d/${BUDGET}/edit`,
    `HTTPS://DOCS.GOOGLE.COM/spreadsheets/d/${BUDGET}`,
  ]) assert.equal(parseGoogleFileId(raw), BUDGET, raw);

  for (const raw of [
    undefined, 42, '', 'short', `${BUDGET}!`, 'x'.repeat(81),
    `https://drive.google.com/drive/folders/${BUDGET}`,
    `https://drive.google.com/drive/u/0/folders/${BUDGET}`,
    `https://docs.google.com/spreadsheets/d/e/2PACX-${BUDGET}/pubhtml`,
    `https://docs.google.com.evil.example/spreadsheets/d/${BUDGET}`,
    `https://evil.example/spreadsheets/d/${BUDGET}`,
    `https://docs.google.com/forms/d/${BUDGET}/edit`,
    `ftp://docs.google.com/spreadsheets/d/${BUDGET}`,
    `https://drive.google.com/open?id=${BUDGET}%2F..`,
  ]) assert.equal(parseGoogleFileId(raw), undefined, String(raw));
});

test('every file id is stored as a lowercase entry an older reader keeps, and reads back exactly', () => {
  const longest = 'A'.repeat(40).concat('z_-9'.repeat(10)) as GoogleFileId;
  for (const id of [BUDGET, REPORT, longest, '0123456789' as GoogleFileId]) {
    const entry = googleFileEntry(id);
    assert.match(entry, BINDING_ENTRY, id);
    assert.equal(googleFileEntry(id.toLowerCase() as GoogleFileId) === entry, id === id.toLowerCase(), 'ids differ by case');
    const choice = readGoogleFileChoice({ resourceConstraints: { googleFiles: [entry] } });
    assert.deepEqual(choice.mode === 'only' && [...choice.files.keys()], [id]);
  }
  assert.equal(googleFileEntry(BUDGET).length, 71);
  assert.equal(googleFileEntry(longest).length, 128);
});

test('an entry that does not decode to one file id is dropped, which only narrows', () => {
  const budget = googleFileEntry(BUDGET);
  const base32 = 'abcdefghijklmnopqrstuvwxyz234567';
  const withPaddingBit = `${budget.slice(0, -1)}${base32[base32.indexOf(budget.at(-1)!) | 1]}`;
  const choice = readGoogleFileChoice({
    resourceConstraints: {
      googleFiles: [
        budget,
        budget,
        'abc',
        budget.toUpperCase(),
        withPaddingBit,
        googleFileEntry('../../etc/passwd' as GoogleFileId),
      ],
    },
  });
  assert.deepEqual(choice.mode === 'only' && [...choice.files.keys()], [BUDGET]);
  assert.deepEqual(readGoogleFileChoice({ resourceConstraints: { googleFiles: [withPaddingBit] } }),
    { mode: 'only', files: new Map() }, 'only the one canonical entry names a file');
  assert.deepEqual(readGoogleFileChoice({}), { mode: 'all' });
  assert.deepEqual(readGoogleFileChoice({ resourceConstraints: { googleFiles: [] } }), { mode: 'only', files: new Map() });
});

test('an older reader keeps the entries and refuses every tool for the key it does not know', async () => {
  const { reach: _reach, ...sheetsWithoutReach } = MANAGED_CONNECTOR_CATALOG.connector('googlesheets')!;
  const constraints = { googleFiles: [googleFileEntry(BUDGET), googleFileEntry(REPORT)] };
  assert.equal(intersectManagedResourceConstraints(sheetsWithoutReach, undefined, constraints), undefined);

  const { config } = await sheetsBinding(constraints);
  const stored = await config.getAgentConnectionBindingForAccount('connection_sheets');
  assert.deepEqual(stored?.resourceConstraints, constraints, 'the entries pass the stored-entry rules unchanged');
});

const label = (name: string, extra: Partial<GoogleFileLabel> = {}): GoogleFileLabel => ({ name, mimeType: SHEET, ...extra });
const only = (...files: Array<[GoogleFileId, GoogleFileLabel?]>): GoogleFileChoice =>
  ({ mode: 'only', files: new Map(files.map(([id, value]) => [id, value])) });

test('each change applies as a delta and keeps what it does not name', () => {
  const all: GoogleFileChoice = { mode: 'all' };
  assert.equal(applyGoogleFileChange(all, { kind: 'allow_all' }), all, 'already all files');
  assert.equal(applyGoogleFileChange(all, { kind: 'keep_created', id: DRAFT, label: label('Draft') }), all,
    'an Agent without a limit stays without one');
  assert.deepEqual(
    applyGoogleFileChange(all, { kind: 'edit', add: new Map([[BUDGET, label('Budget')]]), remove: new Set() }),
    only([BUDGET, label('Budget')]),
    'a first edit starts an empty list',
  );

  const listed = only([BUDGET, label('Budget')], [DRAFT, label('Draft', { byAgent: true })]);
  assert.deepEqual(
    applyGoogleFileChange(listed, {
      kind: 'edit', add: new Map([[REPORT, label('Report')], [DRAFT, label('Draft v2')]]), remove: new Set([BUDGET]),
    }),
    only([DRAFT, label('Draft v2', { byAgent: true })], [REPORT, label('Report')]),
  );
  assert.equal(applyGoogleFileChange(listed, { kind: 'keep_created', id: DRAFT, label: label('Other') }), listed);
  assert.deepEqual(
    applyGoogleFileChange(listed, {
      kind: 'refresh',
      labels: new Map([[BUDGET, label('Budget', { unavailable: true, checkedAt: 5 })], [REPORT, label('Report')]]),
    }),
    only([BUDGET, label('Budget', { unavailable: true, checkedAt: 5 })], [DRAFT, label('Draft', { byAgent: true })]),
    'a refresh names only files still listed',
  );
  assert.deepEqual(applyGoogleFileChange(listed, { kind: 'allow_all' }), all);
});

test('a list holds at most 256 files, and a full list takes no created file', () => {
  const full = only(...Array.from({ length: MAX_GOOGLE_FILES }, (_, index): [GoogleFileId] => [fileId(index)]));
  assert.throws(
    () => applyGoogleFileChange(full, { kind: 'keep_created', id: DRAFT, label: label('Draft') }),
    (error) => error instanceof GoogleFileChoiceError && error.code === 'full',
  );
  assert.throws(
    () => applyGoogleFileChange(full, { kind: 'edit', add: new Map([[DRAFT, label('Draft')]]), remove: new Set() }),
    (error) => error instanceof GoogleFileChoiceError && error.code === 'full',
  );
  assert.equal(
    applyGoogleFileChange(full, { kind: 'edit', add: new Map([[DRAFT, label('Draft')]]), remove: new Set([fileId(0)]) })
      .mode,
    'only',
  );
});

async function sheetsBinding(
  resourceConstraints?: AgentConnectionBinding['resourceConstraints'],
  databasePath = ':memory:',
) {
  const config = new SqliteConfigStore(databasePath, agentRoutineDeletion, { agents: [] });
  await config.createAgent({
    id: 'agent_sheets', name: 'Sheets', instructions: 'Use Sheets.', enabled: true,
    creatorMembershipId: 'membership_owner', editPolicy: 'creator_and_admins',
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  await config.putConnectionAccount({
    id: 'connection_sheets', workspaceId: 'T_SHEETS', ownerKind: 'team',
    createdByMembershipId: 'membership_owner', providerId: 'google', label: 'Google Sheets',
    policy: {
      kind: 'managed', adapterId: 'composio', toolkit: 'googlesheets',
      principalRef: 'chickpea:organization:sheets', accountRef: 'ca_sheets',
      allowedCapabilities: ['sheets.values.get', 'sheets.spreadsheets.create'],
    },
    secretRefId: 'secret_sheets', lifecycle: 'ready',
  }, 0, 'system');
  const binding: AgentConnectionBindingInput = {
    agentId: 'agent_sheets', connectionAccountId: 'connection_sheets', providerId: 'google',
    allowedCapabilities: ['sheets.values.get', 'sheets.spreadsheets.create'],
    ...(resourceConstraints ? { resourceConstraints } : {}),
    enabled: true,
  };
  await config.putAgentConnectionBinding(binding, 'system');
  return { config, binding };
}

const read = async (config: SqliteConfigStore) =>
  readGoogleFileChoice((await config.getAgentConnectionBindingForAccount('connection_sheets'))!);

test('the choice and its names are written together, and a name goes with its file', async () => {
  const { config } = await sheetsBinding({ labels: ['label_kept'] });
  await updateGoogleFileChoice(config, 'connection_sheets', {
    kind: 'edit', add: new Map([[BUDGET, label('Budget')], [REPORT, label('Report')]]), remove: new Set(),
  }, 'system');
  assert.deepEqual(await read(config), only([BUDGET, label('Budget')], [REPORT, label('Report')]));
  const stored = (await config.getAgentConnectionBindingForAccount('connection_sheets'))!;
  assert.deepEqual(stored.resourceConstraints, {
    labels: ['label_kept'], googleFiles: [googleFileEntry(BUDGET), googleFileEntry(REPORT)],
  });

  await updateGoogleFileChoice(config, 'connection_sheets', { kind: 'edit', add: new Map(), remove: new Set([BUDGET]) }, 'system');
  const narrowed = (await config.getAgentConnectionBindingForAccount('connection_sheets'))!;
  assert.deepEqual(narrowed.resourceLabels, { googleFiles: { [googleFileEntry(REPORT)]: label('Report') } });

  await config.putAgentConnectionBinding({ ...narrowed, resourceConstraints: { labels: ['label_kept'] } }, 'system');
  const unlimited = (await config.getAgentConnectionBindingForAccount('connection_sheets'))!;
  assert.equal(unlimited.resourceLabels, undefined, 'a write that drops the entries drops their names');

  await assert.rejects(
    config.putAgentConnectionBinding({
      ...unlimited,
      resourceConstraints: { googleFiles: [googleFileEntry(BUDGET)] },
      resourceLabels: { googleFiles: { [googleFileEntry(BUDGET)]: { name: 'x'.repeat(241) } } },
    }, 'system'),
    /resource labels are invalid/,
  );
  await assert.rejects(
    config.putAgentConnectionBinding({
      ...unlimited,
      resourceConstraints: { googleFiles: [googleFileEntry(BUDGET)] },
      resourceLabels: { googleFiles: { [googleFileEntry(BUDGET)]: { name: 'Budget', owner: 'x' } as never } },
    }, 'system'),
    /resource labels are invalid/,
  );
});

test('a write over a binding whose names changed since it was read is refused', async () => {
  const { config } = await sheetsBinding({ googleFiles: [googleFileEntry(BUDGET)] });
  const before = (await config.getAgentConnectionBindingForAccount('connection_sheets'))!;
  await updateGoogleFileChoice(config, 'connection_sheets', { kind: 'refresh', labels: new Map([[BUDGET, label('Budget')]]) }, 'system');
  assert.equal(await config.putAgentConnectionBindingIfUnchanged(before, { ...before, allowedCapabilities: ['sheets.values.get'] }, 'system'),
    undefined);
});

test('names that cannot be read leave the choice as it is', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-google-labels-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'state.sqlite');
  const { config } = await sheetsBinding({ googleFiles: [googleFileEntry(BUDGET)] }, databasePath);
  const inspection = new DatabaseSync(databasePath);
  inspection.prepare('UPDATE config_agent_connection_bindings SET resource_labels_json = ?').run('{not json');
  inspection.close();
  const warn = t.mock.method(console, 'warn', () => {});
  assert.deepEqual(await read(config), only([BUDGET]));
  assert.equal(warn.mock.callCount(), 1);
  config.close();
});

test('an Admin edit and a file the Agent created in between both survive', async () => {
  const { config } = await sheetsBinding({ googleFiles: [googleFileEntry(BUDGET)] });
  let interleave: (() => Promise<unknown>) | undefined = () =>
    keepCreatedFile(config, 'connection_sheets', {
      recognized: true, id: DRAFT, label: label('Draft', { byAgent: true }),
    });
  const racing = {
    getAgentConnectionBindingForAccount: (id: string) => config.getAgentConnectionBindingForAccount(id),
    async putAgentConnectionBindingIfUnchanged(expected: AgentConnectionBinding, next: AgentConnectionBindingInput) {
      const before = interleave;
      interleave = undefined;
      await before?.();
      return config.putAgentConnectionBindingIfUnchanged(expected, next, 'system');
    },
  };
  await updateGoogleFileChoice(racing, 'connection_sheets', {
    kind: 'edit', add: new Map([[REPORT, label('Report')]]), remove: new Set([BUDGET]),
  }, 'system');
  assert.deepEqual(await read(config), only([DRAFT, label('Draft', { byAgent: true })], [REPORT, label('Report')]));
});

test('the writer gives up after three lost races and never saves an unreadable map back', async () => {
  const { config } = await sheetsBinding({ googleFiles: [googleFileEntry(BUDGET)] });
  let attempts = 0;
  const losing = {
    getAgentConnectionBindingForAccount: (id: string) => config.getAgentConnectionBindingForAccount(id),
    async putAgentConnectionBindingIfUnchanged() {
      attempts += 1;
      return undefined;
    },
  };
  await assert.rejects(
    updateGoogleFileChoice(losing, 'connection_sheets', { kind: 'allow_all' }, 'system'),
    (error) => error instanceof GoogleFileChoiceError && error.code === 'changed',
  );
  assert.equal(attempts, 3);

  const unreadable = await sheetsBinding({ unreadable: [] });
  await assert.rejects(
    updateGoogleFileChoice(unreadable.config, 'connection_sheets', { kind: 'allow_all' }, 'system'),
    (error) => error instanceof GoogleFileChoiceError && error.code === 'unreadable',
  );
  assert.deepEqual(
    (await unreadable.config.getAgentConnectionBindingForAccount('connection_sheets'))?.resourceConstraints,
    { unreadable: [] },
  );
});

test('keeping a created file never throws, and leaves an Agent without a limit without one', async (t) => {
  const { config } = await sheetsBinding();
  assert.equal(await keepCreatedFile(config, 'connection_sheets', { recognized: true, id: DRAFT, label: label('Draft') }), true);
  assert.deepEqual(await read(config), { mode: 'all' });

  const warnings: string[] = [];
  t.mock.method(console, 'warn', (line: string) => { warnings.push(line); });
  const broken = {
    getAgentConnectionBindingForAccount: async () => { throw new Error('store unavailable'); },
    putAgentConnectionBindingIfUnchanged: async () => undefined,
  };
  assert.equal(await keepCreatedFile(broken, 'connection_sheets', { recognized: true, id: DRAFT, label: label('Draft') }), false);
  assert.deepEqual(warnings.map((line) => JSON.parse(line)), [{
    event: 'chickpea.managed_connection.created_file_keep_deferred', connectionAccountId: 'connection_sheets',
  }]);
});

test('the browser sees neither an Agent\'s reach nor the names of what it reaches', () => {
  const binding: AgentConnectionBinding = {
    agentId: 'agent_sheets', connectionAccountId: 'connection_sheets', providerId: 'google',
    allowedCapabilities: ['sheets.values.get'],
    resourceConstraints: {
      googleFiles: [googleFileEntry(BUDGET)],
      notionPages: ['6d4f2b3c-8e5a-4f7b-8c9d-1e2f3a4b5c6d'],
      labels: ['label_kept'],
    },
    resourceLabels: { googleFiles: { [googleFileEntry(BUDGET)]: label('Budget') } },
    enabled: true, createdAt: 1, updatedAt: 1,
  };
  const { resourceLabels: _labels, ...expected } = binding;
  assert.deepEqual(toAgentConnectionBindingView(binding), { ...expected, resourceConstraints: { labels: ['label_kept'] } });
});
