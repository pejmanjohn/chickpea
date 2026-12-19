import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { Hono } from 'hono';

import { createAdminRoutes } from '../src/admin/routes.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import type { AgentSnapshotStore } from '../src/config/snapshot-store.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import { MANAGED_GOOGLE_PRODUCTIVITY_CONNECTORS } from '../src/connections/catalog/google-productivity.ts';
import { MANAGED_GOOGLE_WORKSPACE_CONNECTORS } from '../src/connections/catalog/google-workspace.ts';
import { keepCreatedFile, updateGoogleFileChoice } from '../src/connections/google-file-choice.ts';
import { CONNECTOR_MIME_TYPES } from '../src/connections/google-file-picker.ts';
import {
  googleFileEntry,
  readGoogleFileChoice,
  type GoogleFileId,
  type GoogleFileLabel,
} from '../src/connections/google-files.ts';
import {
  createManagedConnectionProviderRegistry,
  type ManagedConnectionProvider,
  type ManagedGoogleFileDescription,
} from '../src/connections/managed.ts';
import { ConnectionAccountService } from '../src/connections/store.ts';
import type { IdentityStore } from '../src/identity/types.ts';
import { SqliteManagementStore } from '../src/management/store.ts';
import { GOOGLE_FILE_RULES } from '../src/connections/providers/composio/google-file-gate.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { testAdminAuthority, testAdminHeaders } from './helpers/admin-auth.ts';

const TOKEN = 'google-file-routes-token';
const SHEET = 'application/vnd.google-apps.spreadsheet';
const DOC = 'application/vnd.google-apps.document';
const FOLDER = 'application/vnd.google-apps.folder';
const fileId = (seed: string) => `1${seed.padEnd(32, 'x')}A` as GoogleFileId;

interface GoogleFile { id: GoogleFileId; name: string; mimeType: string; shared: boolean }
const BUDGET: GoogleFile = { id: fileId('budget'), name: 'Budget 2026', mimeType: SHEET, shared: true };
const FORECAST: GoogleFile = { id: fileId('forecast'), name: 'Budget forecast', mimeType: SHEET, shared: true };
const PRIVATE: GoogleFile = { id: fileId('private'), name: 'Salaries', mimeType: SHEET, shared: false };
const NOTES: GoogleFile = { id: fileId('notes'), name: 'Budget notes', mimeType: DOC, shared: true };
const TEAM_FOLDER: GoogleFile = { id: fileId('folder'), name: 'Budget folder', mimeType: FOLDER, shared: true };
const FILES = [BUDGET, FORECAST, PRIVATE, NOTES, TEAM_FOLDER];
const sheetLink = (file: GoogleFile) => `https://docs.google.com/spreadsheets/d/${file.id}/edit`;
const OPENS: Record<string, string | undefined> = {
  googlesheets: SHEET, googledocs: DOC, googleslides: 'application/vnd.google-apps.presentation', googledrive: undefined,
};

function principal(membershipId: string, role: AuthPrincipal['role']): AuthPrincipal {
  return {
    userId: `user_${membershipId}`, membershipId, organizationId: 'org_oss', role,
    authenticatorKind: 'test_slack_session', credentialId: 'session_test', correlationId: 'request_test', machine: false,
  };
}
const OWNER = principal('membership_maya', 'owner');
const MEMBER = principal('membership_zed', 'member');

/** Whatever a response says, a file's id appears only inside its link, and nothing stored reaches the browser. */
function assertNoIds(payload: unknown, ids: readonly GoogleFileId[] = FILES.map(({ id }) => id)) {
  const json = JSON.stringify(payload);
  for (const id of ids) {
    assert.equal(json.split(id).length, json.split(`/d/${id}/`).length, `${id} appears only in a link`);
    assert.ok(!json.includes(googleFileEntry(id)), 'no stored entry');
  }
  assert.doesNotMatch(json, /googleFiles|resourceLabels|checkedAt|ca_[a-z]/);
}

async function workspace(databasePath = ':memory:') {
  const store = new SqliteConfigStore(databasePath, agentRoutineDeletion, { agents: [] });
  const settings = new SqliteSettingsStore(':memory:');
  const files = new Map(FILES.map((file) => [file.id, file]));
  const described: GoogleFileId[] = [];
  /** Files Google gives no clear answer about. */
  const failing = new Set<GoogleFileId>();
  /** Files Google never answers about. */
  const hanging = new Set<GoogleFileId>();
  const provider: ManagedConnectionProvider = {
    id: 'composio',
    availability: () => ({ status: 'ready', missingConfiguration: [] }),
    async validate(input) {
      return input.policy.toolkit === 'notion' ? { person: 'notion:ws-1:user-maya' } : {};
    },
    async execute() { return { data: {} }; },
    async revoke() {},
    googleFiles: {
      async canSearch(toolkit) { return toolkit !== 'googleslides'; },
      async search({ policy, query }) {
        const opens = OPENS[policy.toolkit];
        return FILES.filter((file) => file.shared && file.mimeType !== FOLDER &&
          (!opens || file.mimeType === opens) && file.name.toLowerCase().includes(query.toLowerCase()))
          .map(({ id, name, mimeType }) => ({ id, name, mimeType }));
      },
      async describe({ policy, file }): Promise<ManagedGoogleFileDescription> {
        described.push(file);
        if (failing.has(file)) throw new Error('Google timed out');
        if (hanging.has(file)) return new Promise<never>(() => {});
        const found = files.get(file);
        if (!found?.shared) return { kind: 'unavailable' };
        if (found.mimeType === FOLDER) return { kind: 'not_a_file' };
        const opens = OPENS[policy.toolkit];
        if (opens && found.mimeType !== opens) throw new Error('This operation is not supported for this document');
        return { kind: 'found', name: found.name, mimeType: found.mimeType };
      },
    },
  };
  const providers = createManagedConnectionProviderRegistry([provider]);
  for (const [id, name, creator] of [
    ['agent_ops', 'Atlas', 'membership_maya'], ['agent_scout', 'Penny', 'membership_zed'],
  ] as const) {
    await store.createAgent({
      id, name, instructions: 'Use Google.', enabled: true, lifecycle: 'active', configurationGeneration: 1,
      creatorMembershipId: creator, editPolicy: 'creator_and_admins', skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
  }
  await store.ensureWorkspaceInstallation({ workspaceId: 'T_TEST', transportMode: 'direct', defaultAgentId: 'agent_ops' });
  // Another writer that lands just before Chickpea's next binding write, after that write's read.
  let beforeNextBindingWrite: (() => Promise<unknown>) | undefined;
  const config = new Proxy(store, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== 'function') return value;
      if (property !== 'putAgentConnectionBindingIfUnchanged') return value.bind(target);
      return async (...args: unknown[]) => {
        const interleaved = beforeNextBindingWrite;
        beforeNextBindingWrite = undefined;
        await interleaved?.();
        return (value as (...forwarded: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  const service = new ConnectionAccountService({ config, settings, managedProviders: providers });
  const connect = async (
    actor: AuthPrincipal, agentId: string, toolkit: string, providerId: string, capability: string, ownerKind: 'team' | 'member' = 'team',
  ) => (await service.createForAgent({
    principal: actor, agentId, workspaceId: 'T_TEST', ownerKind, providerId, label: `${toolkit} · ${ownerKind}`,
    policy: {
      kind: 'managed', adapterId: 'composio', toolkit, accountRef: `ca_${toolkit}_${agentId}_${ownerKind}`,
      principalRef: ownerKind === 'team' ? 'chickpea:organization:org_oss' : `chickpea:membership:${actor.membershipId}`,
      allowedCapabilities: [capability],
    },
  })).account.id;
  const accounts = {
    sheets: await connect(OWNER, 'agent_ops', 'googlesheets', 'google', 'sheets.values.get'),
    drive: await connect(OWNER, 'agent_ops', 'googledrive', 'google', 'drive.files.read'),
    docs: await connect(OWNER, 'agent_ops', 'googledocs', 'google', 'docs.documents.text'),
    slides: await connect(OWNER, 'agent_ops', 'googleslides', 'google', 'slides.presentations.get'),
    gmail: await connect(OWNER, 'agent_ops', 'gmail', 'google', 'gmail.messages.search'),
    notion: await connect(OWNER, 'agent_ops', 'notion', 'notion', 'notion.content.search'),
    zedSheets: await connect(MEMBER, 'agent_scout', 'googlesheets', 'google', 'sheets.values.get', 'member'),
  };
  const people = {
    getMembership: async (id: string) => ({
      id, organizationId: 'org_oss', userId: `user_${id}`, role: id === OWNER.membershipId ? 'owner' : 'member',
      status: 'active', createdAt: 1, updatedAt: 1,
    }),
    getUser: async (id: string) => ({ id, displayName: null }),
    getMembershipAccessOverlay: async () => undefined,
    recordAuthAudit: async () => undefined,
  } as unknown as IdentityStore;
  const appFor = (actor: AuthPrincipal) => {
    const app = new Hono();
    app.route('/', createAdminRoutes({
      store: config, settings,
      management: new SqliteManagementStore(':memory:'),
      snapshots: { listLiveRootsByAgent: async () => [] } as unknown as AgentSnapshotStore,
      knownProviders: new Set(['local-stub']),
      managedConnectionProviders: providers,
      ...testAdminAuthority(TOKEN, undefined, people, actor),
    }));
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await app.request(`http://localhost/admin/api/agents/${path}`, {
        method, headers: testAdminHeaders(TOKEN, { 'content-type': 'application/json' }),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    const files = (agentId: string, accountId: string) => `${agentId}/connections/${encodeURIComponent(accountId)}/files`;
    return {
      call,
      list: (accountId: string, agentId = 'agent_ops', workspaceId = 'T_TEST') =>
        call('GET', `${files(agentId, accountId)}?workspaceId=${workspaceId}`),
      search: (accountId: string, query: string, agentId = 'agent_ops') =>
        call('POST', `${files(agentId, accountId)}/search`, { workspaceId: 'T_TEST', query }),
      save: (accountId: string, choice: unknown, agentId = 'agent_ops', workspaceId = 'T_TEST') =>
        call('PUT', files(agentId, accountId), { workspaceId, choice }),
      attached: async (agentId = 'agent_ops') =>
        (await call('GET', `${agentId}/connections?workspaceId=T_TEST`)).body.attached as Array<Record<string, any>>,
    };
  };
  return {
    store, accounts, described, failing, hanging, files, owner: appFor(OWNER), member: appFor(MEMBER),
    binding: async (accountId: string) => (await store.getAgentConnectionBindingForAccount(accountId))!,
    choose: async (accountId: string, chosen: Array<[GoogleFileId, GoogleFileLabel | undefined]>) =>
      store.putAgentConnectionBinding({
        ...(await store.getAgentConnectionBindingForAccount(accountId))!,
        resourceConstraints: { googleFiles: chosen.map(([id]) => googleFileEntry(id)) },
        resourceLabels: {
          googleFiles: Object.fromEntries(chosen.flatMap(([id, label]) => label ? [[googleFileEntry(id), label]] : [])),
        },
      }, 'system'),
    whileNextBindingWrite(run: () => Promise<unknown>) { beforeNextBindingWrite = run; },
    /** Stores a file choice no reader can parse. */
    corrupt(accountId: string) {
      const database = new DatabaseSync(databasePath);
      try {
        database.prepare('UPDATE config_agent_connection_bindings SET resource_constraints_json = ? WHERE connection_account_id = ?')
          .run('{"googleFiles": "not a list"', accountId);
      } finally {
        database.close();
      }
    },
    close() { store.close(); settings.close(); },
  };
}

test('an Owner limits a Sheets connection by link and by search, removes a file, and gives all files back, with no id but in a link', async () => {
  const google = await workspace();
  try {
    const empty = await google.owner.list(google.accounts.sheets);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body, {
      mode: 'all', files: [], limit: 256, canSearch: true, alsoReachedThrough: ['Google Drive'],
    });

    const byName = await google.owner.search(google.accounts.sheets, 'budget');
    assert.deepEqual(byName.body, { results: [
      { link: sheetLink(BUDGET), name: 'Budget 2026', kind: 'spreadsheet', chosen: false },
      { link: sheetLink(FORECAST), name: 'Budget forecast', kind: 'spreadsheet', chosen: false },
    ] });
    const byLink = await google.owner.search(google.accounts.sheets, `docs.google.com/spreadsheets/u/1/d/${FORECAST.id}/edit#gid=0`);
    assert.deepEqual(byLink.body, { results: [
      { link: sheetLink(FORECAST), name: 'Budget forecast', kind: 'spreadsheet', chosen: false },
    ] });
    assert.deepEqual((await google.owner.search(google.accounts.sheets, BUDGET.id)).body.results.map(({ name }: { name: string }) => name),
      ['Budget 2026'], 'a bare id names its file');
    assert.deepEqual((await google.owner.search(google.accounts.sheets, 'budgetreport')).body, { results: [] },
      'a word shaped like an id that names no file is searched as a word, with no refusal');

    const saved = await google.owner.save(google.accounts.sheets, {
      mode: 'only', add: [sheetLink(BUDGET), `https://drive.google.com/open?id=${FORECAST.id}`], remove: [],
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body, {
      mode: 'only',
      files: [
        { link: sheetLink(BUDGET), name: 'Budget 2026', kind: 'spreadsheet', byAgent: false },
        { link: sheetLink(FORECAST), name: 'Budget forecast', kind: 'spreadsheet', byAgent: false },
      ],
      limit: 256, canSearch: true, alsoReachedThrough: ['Google Drive'],
    });
    assert.deepEqual((await google.owner.search(google.accounts.sheets, 'forecast')).body.results[0].chosen, true);
    const limited = (await google.owner.attached()).find(({ account }) => account.id === google.accounts.sheets)!;
    assert.deepEqual([limited.fileMode, limited.fileCount], ['only', 2]);

    const removed = await google.owner.save(google.accounts.sheets, { mode: 'only', add: [], remove: [sheetLink(BUDGET)] });
    assert.deepEqual(removed.body.files.map(({ name }: { name: string }) => name), ['Budget forecast']);
    const kept = readGoogleFileChoice(await google.binding(google.accounts.sheets));
    assert.deepEqual(kept.mode === 'only' && [...kept.files.keys()], [FORECAST.id]);

    const all = await google.owner.save(google.accounts.sheets, { mode: 'all' });
    assert.deepEqual([all.status, all.body.mode, all.body.files], [200, 'all', []]);
    const rows = await google.owner.attached();
    assert.deepEqual(rows.find(({ account }) => account.id === google.accounts.sheets)!.fileMode, 'all');
    assert.equal('fileMode' in rows.find(({ account }) => account.id === google.accounts.gmail)!, false);
    assert.equal('fileCount' in rows.find(({ account }) => account.id === google.accounts.sheets)!, false);

    for (const payload of [empty.body, byName.body, byLink.body, saved.body, removed.body, all.body, limited, rows]) {
      assertNoIds(payload);
    }
  } finally {
    google.close();
  }
});

test('a pasted link names a file the account cannot open, a folder, or another kind, and none of them saves', async () => {
  const google = await workspace();
  try {
    await google.owner.save(google.accounts.sheets, { mode: 'only', add: [sheetLink(BUDGET)], remove: [] });
    const before = await google.binding(google.accounts.sheets);
    google.described.length = 0;

    assert.deepEqual((await google.owner.search(google.accounts.sheets, sheetLink(PRIVATE))).body,
      { results: [], linkRefused: 'unavailable' });
    assert.deepEqual((await google.owner.search(google.accounts.sheets, `https://drive.google.com/drive/u/0/folders/${TEAM_FOLDER.id}`)).body,
      { results: [], linkRefused: 'not_a_file' });
    assert.deepEqual((await google.owner.search(google.accounts.sheets, `https://docs.google.com/document/d/${NOTES.id}/edit`)).body,
      { results: [], linkRefused: 'not_a_file' });
    assert.deepEqual(google.described, [PRIVATE.id], 'a folder or another kind is refused before Google is asked');

    const unavailable = await google.owner.save(google.accounts.sheets, {
      mode: 'only', add: [sheetLink(FORECAST), sheetLink(PRIVATE)], remove: [],
    });
    assert.deepEqual([unavailable.status, unavailable.body], [400, {
      error: 'google_file_unavailable',
      message: "This Google account can't open a file you added. Remove it and try again.",
      link: sheetLink(PRIVATE),
    }]);
    const folder = await google.owner.save(google.accounts.sheets, {
      mode: 'only', add: [`https://drive.google.com/drive/folders/${TEAM_FOLDER.id}`], remove: [],
    });
    assert.deepEqual([folder.status, folder.body.error, folder.body.message], [
      400, 'invalid_google_file', "A link you added isn't a spreadsheet. Remove it and try again.",
    ]);
    const wrongKind = await google.owner.save(google.accounts.sheets, {
      mode: 'only', add: [`https://docs.google.com/document/d/${NOTES.id}/edit`], remove: [],
    });
    assert.deepEqual([wrongKind.status, wrongKind.body.error, wrongKind.body.link],
      [400, 'invalid_google_file', `https://docs.google.com/document/d/${NOTES.id}/edit`]);
    assert.deepEqual(await google.binding(google.accounts.sheets), before, 'a refused save changes nothing');

    google.failing.add(FORECAST.id);
    const unreachable = await google.owner.save(google.accounts.sheets, { mode: 'only', add: [sheetLink(FORECAST)], remove: [] });
    assert.deepEqual([unreachable.status, unreachable.body.error], [503, 'managed_resources_unavailable']);
    assert.deepEqual(await google.binding(google.accounts.sheets), before);
  } finally {
    google.close();
  }
});

test('Slides takes links only, and a Drive connection finds files of every kind but folders', async () => {
  const google = await workspace();
  try {
    assert.equal((await google.owner.list(google.accounts.slides)).body.canSearch, false);
    assert.deepEqual((await google.owner.search(google.accounts.slides, 'budget')).body, { results: [] });
    assert.deepEqual(google.described, []);
    assert.deepEqual((await google.owner.search(google.accounts.slides, 'quarterlydeck')).body, { results: [] },
      'a word shaped like an id that names no file asks for a link, and never says the account can\'t open it');
    google.failing.add('quarterlyplan' as GoogleFileId);
    assert.deepEqual((await google.owner.search(google.accounts.slides, 'quarterlyplan')).body, { results: [] });
    assert.deepEqual(google.described, ['quarterlydeck', 'quarterlyplan']);
    google.described.length = 0;

    const drive = await google.owner.search(google.accounts.drive, 'budget');
    assert.deepEqual(drive.body.results.map(({ name, kind }: { name: string; kind: string }) => [name, kind]), [
      ['Budget 2026', 'spreadsheet'], ['Budget forecast', 'spreadsheet'], ['Budget notes', 'document'],
    ]);
    assert.deepEqual((await google.owner.search(google.accounts.drive, `https://drive.google.com/file/d/${TEAM_FOLDER.id}/view`)).body,
      { results: [], linkRefused: 'not_a_file' });
  } finally {
    google.close();
  }
});

test('only someone who manages the connection, in its workspace, reads or changes an Agent\'s files', async () => {
  const google = await workspace();
  try {
    const choice = { mode: 'only', add: [], remove: [] };
    for (const response of [
      await google.owner.list(google.accounts.sheets, 'agent_ops', 'T_OTHER'),
      await google.owner.save(google.accounts.sheets, choice, 'agent_ops', 'T_OTHER'),
      await google.owner.list(google.accounts.zedSheets, 'agent_scout'),
      await google.owner.search(google.accounts.zedSheets, 'budget', 'agent_scout'),
      await google.owner.save(google.accounts.zedSheets, choice, 'agent_scout'),
      await google.member.list(google.accounts.sheets),
      await google.owner.list(google.accounts.sheets, 'agent_scout'),
    ]) {
      assert.deepEqual([response.status, response.body], [403, { error: 'forbidden' }]);
    }
    assert.deepEqual((await google.owner.list(google.accounts.sheets, 'agent_missing')).status, 404);

    const own = await google.member.save(google.accounts.zedSheets, { mode: 'only', add: [sheetLink(BUDGET)], remove: [] }, 'agent_scout');
    assert.equal(own.status, 200);
    assert.deepEqual(own.body.files.map(({ name }: { name: string }) => name), ['Budget 2026']);
  } finally {
    google.close();
  }
});

test('a connection with no Google file limit refuses every file read and write and keeps its binding', async () => {
  const google = await workspace();
  try {
    for (const accountId of [google.accounts.notion, google.accounts.gmail]) {
      const before = await google.binding(accountId);
      const saved = await google.owner.save(accountId, { mode: 'only', add: [sheetLink(BUDGET)], remove: [] });
      assert.deepEqual([saved.status, saved.body.error], [400, 'invalid_managed_resource']);
      assert.equal((await google.owner.save(accountId, { mode: 'only', add: [], remove: [] })).status, 400);
      assert.equal((await google.owner.list(accountId)).status, 400);
      assert.equal((await google.owner.search(accountId, 'budget')).status, 400);
      assert.deepEqual(await google.binding(accountId), before);
    }
    assert.deepEqual(google.described, []);
  } finally {
    google.close();
  }
});

test('a save is refused past 256 files, and a save racing a file the Agent created keeps both', async () => {
  const google = await workspace();
  try {
    const many = Array.from({ length: 256 }, (_, index) => fileId(`many${index}`));
    await google.choose(google.accounts.sheets, many.map((id) => [id, { name: id, mimeType: SHEET, checkedAt: Date.now() }]));
    const full = await google.owner.save(google.accounts.sheets, { mode: 'only', add: [sheetLink(BUDGET)], remove: [] });
    assert.deepEqual([full.status, full.body.error], [409, 'google_file_limit']);
    const swapped = await google.owner.save(google.accounts.sheets, {
      mode: 'only', add: [sheetLink(BUDGET)], remove: [`https://docs.google.com/spreadsheets/d/${many[0]}/edit`],
    });
    assert.deepEqual([swapped.status, swapped.body.files.length], [200, 256]);

    await google.owner.save(google.accounts.sheets, { mode: 'only', add: [], remove: swapped.body.files.map(({ link }: { link: string }) => link) });
    const created = fileId('created');
    google.whileNextBindingWrite(() => keepCreatedFile(google.store, google.accounts.sheets, {
      recognized: true, id: created, label: { name: 'Weekly report', mimeType: SHEET, byAgent: true },
    }));
    const raced = await google.owner.save(google.accounts.sheets, { mode: 'only', add: [sheetLink(FORECAST)], remove: [] });
    assert.equal(raced.status, 200);
    assert.deepEqual(raced.body.files.map(({ name, byAgent }: { name: string; byAgent: boolean }) => [name, byAgent]),
      [['Budget forecast', false], ['Weekly report', true]]);
  } finally {
    google.close();
  }
});

test('opening the picker asks Google about at most ten files unchecked for a day, and a failed answer marks nothing', async () => {
  const google = await workspace();
  try {
    const day = 24 * 60 * 60 * 1000;
    const stale = Array.from({ length: 12 }, (_, index) => fileId(`stale${index}`));
    for (const id of stale) google.files.set(id, { id, name: `Renamed ${id.slice(1, 8)}`, mimeType: SHEET, shared: true });
    const fresh = fileId('fresh');
    await google.choose(google.accounts.sheets, [
      ...stale.map((id, index): [GoogleFileId, GoogleFileLabel | undefined] =>
        [id, index < 2 ? undefined : { name: `Old ${index}`, mimeType: SHEET, checkedAt: Date.now() - day - index }]),
      [fresh, { name: 'Fresh', mimeType: SHEET, checkedAt: Date.now() - day / 2 }],
    ]);
    const opened = await google.owner.list(google.accounts.sheets);
    assert.equal(opened.status, 200);
    assert.equal(google.described.length, 10);
    assert.ok(!google.described.includes(fresh), 'a file checked within a day is not asked about');
    assert.ok(google.described.includes(stale[0]!) && google.described.includes(stale[1]!), 'unnamed files go first');
    assert.deepEqual(new Set(google.described), new Set([...stale.slice(0, 2), ...stale.slice(4)]), 'then the oldest');
    google.described.length = 0;
    await google.owner.list(google.accounts.sheets);
    assert.deepEqual(new Set(google.described), new Set(stale.slice(2, 4)), 'what was learned is kept');

    google.described.length = 0;
    google.failing.add(BUDGET.id);
    await google.choose(google.accounts.sheets, [
      [BUDGET.id, { name: 'Budget 2026', mimeType: SHEET }],
      [PRIVATE.id, { name: 'Salaries', mimeType: SHEET }],
    ]);
    const answered = await google.owner.list(google.accounts.sheets);
    assert.deepEqual(answered.body.files.map(({ name, unavailable }: { name: string; unavailable?: true }) => [name, unavailable]),
      [['Budget 2026', undefined], ['Salaries', true]]);
    const stored = readGoogleFileChoice(await google.binding(google.accounts.sheets));
    assert.ok(stored.mode === 'only');
    assert.deepEqual(stored.files.get(BUDGET.id), { name: 'Budget 2026', mimeType: SHEET }, 'no answer marks nothing');
    assert.equal(stored.files.get(PRIVATE.id)?.unavailable, true);
    assertNoIds(answered.body);
  } finally {
    google.close();
  }
});

test('a file marked unavailable is asked about on every open, so one that came back clears, and none starves the rest', async () => {
  const google = await workspace();
  try {
    await google.choose(google.accounts.sheets, [[PRIVATE.id, { name: 'Salaries', mimeType: SHEET, unavailable: true, checkedAt: Date.now() }]]);
    assert.equal((await google.owner.list(google.accounts.sheets)).body.files[0].unavailable, true);
    google.files.set(PRIVATE.id, { ...PRIVATE, shared: true });
    const back = await google.owner.list(google.accounts.sheets);
    assert.deepEqual(back.body.files.map(({ name, unavailable }: { name: string; unavailable?: true }) => [name, unavailable]),
      [['Salaries', undefined]]);
    const stored = readGoogleFileChoice(await google.binding(google.accounts.sheets));
    assert.equal(stored.mode === 'only' && stored.files.get(PRIVATE.id)?.unavailable, undefined, 'the mark is cleared where it is kept');

    const day = 24 * 60 * 60 * 1000;
    const gone = Array.from({ length: 12 }, (_, index) => fileId(`gone${index}`));
    await google.choose(google.accounts.sheets, [
      ...gone.map((id): [GoogleFileId, GoogleFileLabel | undefined] => [id, undefined]),
      [BUDGET.id, { name: 'Budget 2026', mimeType: SHEET, checkedAt: Date.now() - 2 * day }],
    ]);
    google.described.length = 0;
    const first = await google.owner.list(google.accounts.sheets);
    assert.deepEqual(new Set(google.described), new Set(gone.slice(0, 10)), 'files never named go first');
    assert.deepEqual(first.body.files.filter(({ unavailable }: { unavailable?: true }) => unavailable).length, 10);
    const kept = readGoogleFileChoice(await google.binding(google.accounts.sheets));
    assert.ok(kept.mode === 'only');
    assert.deepEqual({ ...kept.files.get(gone[0]!), checkedAt: 0 }, { name: 'Untitled', unavailable: true, checkedAt: 0 },
      'a file Google cannot open is kept under the name the picker shows, with when it was checked');
    google.described.length = 0;
    await google.owner.list(google.accounts.sheets);
    assert.ok(google.described.includes(BUDGET.id), 'the oldest check comes next, not the same unnamed files again');
  } finally {
    google.close();
  }
});

test('a describe that never answers holds the picker at most three seconds and marks nothing', async () => {
  const google = await workspace();
  try {
    const label = { name: 'Budget 2026', mimeType: SHEET, checkedAt: Date.now() - 2 * 24 * 60 * 60 * 1000 };
    await google.choose(google.accounts.sheets, [[BUDGET.id, label], [PRIVATE.id, { name: 'Salaries', mimeType: SHEET }]]);
    google.hanging.add(BUDGET.id);
    const started = performance.now();
    const opened = await google.owner.list(google.accounts.sheets);
    const elapsed = performance.now() - started;
    assert.equal(opened.status, 200);
    assert.ok(elapsed >= 2_900 && elapsed < 4_500, `answered after ${Math.round(elapsed)} ms`);
    assert.deepEqual(opened.body.files.map(({ name, unavailable }: { name: string; unavailable?: true }) => [name, unavailable]),
      [['Budget 2026', undefined], ['Salaries', true]]);
    const stored = readGoogleFileChoice(await google.binding(google.accounts.sheets));
    assert.ok(stored.mode === 'only');
    assert.deepEqual(stored.files.get(BUDGET.id), label, 'no answer marks nothing');
    assert.equal(stored.files.get(PRIVATE.id)?.unavailable, true, 'an answer that came in time is kept');
  } finally {
    google.close();
  }
});

test('a file choice the store cannot read is refused with what to do, and its row shows no file summary', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-unreadable-files-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const google = await workspace(join(directory, 'state.sqlite'));
  try {
    await google.owner.save(google.accounts.sheets, { mode: 'only', add: [sheetLink(BUDGET)], remove: [] });
    google.corrupt(google.accounts.sheets);
    const refusal = {
      error: 'invalid_managed_resource',
      message: "Chickpea can't read the files chosen for this Agent. Disconnect this account, then connect it again to choose files.",
    };
    for (const response of [
      await google.owner.list(google.accounts.sheets),
      await google.owner.search(google.accounts.sheets, 'budget'),
      await google.owner.save(google.accounts.sheets, { mode: 'all' }),
      await google.owner.save(google.accounts.sheets, { mode: 'only', add: [sheetLink(FORECAST)], remove: [] }),
    ]) {
      assert.deepEqual([response.status, response.body], [400, refusal]);
    }
    const row = (await google.owner.attached()).find(({ account }) => account.id === google.accounts.sheets)!;
    assert.deepEqual([row.fileMode, 'fileCount' in row], ['unreadable', false]);
    assert.deepEqual(((await google.owner.list(google.accounts.drive)).body.alsoReachedThrough as string[]).sort(),
      ['Google Docs', 'Google Slides'], 'a connection with no tools opens nothing');
  } finally {
    google.close();
  }
});

test('the picker\'s kind of file per connector is the catalog\'s: every Google file connector, and the kind its rules name', () => {
  const fromCatalog = Object.fromEntries([...MANAGED_GOOGLE_PRODUCTIVITY_CONNECTORS, ...MANAGED_GOOGLE_WORKSPACE_CONNECTORS]
    .filter(({ reach }) => reach === 'googleFiles')
    .map(({ toolkit, capabilities }) => {
      const kinds = new Set(capabilities.flatMap(({ id }) => {
        const rule = GOOGLE_FILE_RULES[id as keyof typeof GOOGLE_FILE_RULES];
        return 'mimeType' in rule && rule.mimeType ? [rule.mimeType] : [];
      }));
      assert.ok(kinds.size <= 1, `${toolkit} opens one kind of file, or every kind`);
      return [toolkit, [...kinds][0]];
    }));
  assert.deepEqual(CONNECTOR_MIME_TYPES, fromCatalog);
});

test('the hint names this Agent\'s other unlimited Google connections that open the same kind of file', async () => {
  const google = await workspace();
  try {
    const hint = async (accountId: string) =>
      ((await google.owner.list(accountId)).body.alsoReachedThrough as string[]).sort();
    assert.deepEqual(await hint(google.accounts.sheets), ['Google Drive'], 'Docs, Slides, Gmail and Notion open no spreadsheet');
    assert.deepEqual(await hint(google.accounts.docs), ['Google Drive']);
    assert.deepEqual(await hint(google.accounts.drive), ['Google Docs', 'Google Sheets', 'Google Slides']);
    await updateGoogleFileChoice(google.store, google.accounts.drive, { kind: 'edit', add: new Map(), remove: new Set() }, 'system');
    assert.deepEqual(await hint(google.accounts.sheets), [], 'a limited Drive connection opens only its own files');
    await google.store.putAgentConnectionBinding({ ...await google.binding(google.accounts.docs), enabled: false }, 'system');
    assert.deepEqual(await hint(google.accounts.drive), ['Google Sheets', 'Google Slides'], 'a turned-off connection opens nothing');
  } finally {
    google.close();
  }
});
