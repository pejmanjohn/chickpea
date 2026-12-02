import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AgentConnectionBinding, ConnectionAccountManagedPolicy } from '../src/config/types.ts';
import type { GoogleFileReach } from '../src/connections/agent-reach.ts';
import { GOOGLE_FILE_CAPABILITY_IDS } from '../src/connections/catalog/google-files.ts';
import { MANAGED_GOOGLE_PRODUCTIVITY_CONNECTORS } from '../src/connections/catalog/google-productivity.ts';
import { MANAGED_GOOGLE_WORKSPACE_CONNECTORS } from '../src/connections/catalog/google-workspace.ts';
import { MANAGED_CONNECTOR_CATALOG } from '../src/connections/catalog/index.ts';
import { googleFileEntry, type GoogleFileId, type GoogleFileLabel } from '../src/connections/google-files.ts';
import { ManagedProviderRequestError } from '../src/connections/managed-errors.ts';
import { ComposioManagedConnectionProvider } from '../src/connections/providers/composio.ts';
import {
  GOOGLE_FILES_FULL,
  GOOGLE_FILE_RULES,
  GOOGLE_FILE_UNAVAILABLE,
  GOOGLE_FOLDER_REFUSED,
  GOOGLE_SEARCH_ARGUMENT_REFUSED,
} from '../src/connections/providers/composio/google-file-gate.ts';
import { applyConnectionCapabilityCeiling } from '../src/connections/runtime.ts';
import type { EffectiveManagedPolicy } from '../src/connections/types.ts';

const SHEET = 'application/vnd.google-apps.spreadsheet';
const BUDGET = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE' as GoogleFileId;
const REPORT = '1zYxWvUtSrQpOnMlKjIhGfEdCbA9876543210-_zYxWv' as GoogleFileId;
const OTHER = '1OtherOtherOtherOtherOtherOtherOtherOther0000' as GoogleFileId;
const fileId = (index: number) => `1file${String(index).padStart(39, '0')}` as GoogleFileId;

const GOOGLE_FILE_CONNECTORS = [...MANAGED_GOOGLE_PRODUCTIVITY_CONNECTORS, ...MANAGED_GOOGLE_WORKSPACE_CONNECTORS]
  .filter(({ reach }) => reach === 'googleFiles');

test('the Sheets, Docs, Slides and Drive connectors, and no other, limit an Agent to chosen files', () => {
  assert.deepEqual(GOOGLE_FILE_CONNECTORS.map(({ toolkit }) => toolkit).sort(),
    ['googledocs', 'googledrive', 'googlesheets', 'googleslides']);
  for (const toolkit of ['gmail', 'googlecalendar']) {
    assert.equal(MANAGED_CONNECTOR_CATALOG.connector(toolkit)?.reach, undefined, toolkit);
  }
  assert.deepEqual(
    GOOGLE_FILE_CONNECTORS.flatMap(({ capabilities }) => capabilities.map(({ id }) => id)).sort(),
    [...GOOGLE_FILE_CAPABILITY_IDS].sort(),
  );
  assert.deepEqual(Object.keys(GOOGLE_FILE_RULES).sort(), [...GOOGLE_FILE_CAPABILITY_IDS].sort());
});

/** Every input key a schema can carry, at any depth. */
function inputKeys(schema: unknown, keys = new Set<string>()): Set<string> {
  if (!schema || typeof schema !== 'object') return keys;
  const node = schema as Record<string, unknown>;
  if (node.entries && typeof node.entries === 'object') {
    for (const [key, entry] of Object.entries(node.entries)) {
      keys.add(key);
      inputKeys(entry, keys);
    }
  }
  for (const child of [node.wrapped, node.item]) inputKeys(child, keys);
  for (const options of [node.options, node.pipe]) {
    if (Array.isArray(options)) for (const option of options) if (option !== schema) inputKeys(option, keys);
  }
  return keys;
}

const IN_FILE_IDS = new Set(['tabId', 'pageObjectId', 'objectId', 'slideId', 'requiredRevisionId', 'driveId']);

test('every input that can name a file is checked, refused, or a folder the gate refuses', () => {
  for (const connector of GOOGLE_FILE_CONNECTORS) {
    for (const capability of connector.capabilities) {
      const rule = GOOGLE_FILE_RULES[capability.id as keyof typeof GOOGLE_FILE_RULES] as Record<string, unknown>;
      const covered = new Set<unknown>([
        rule.argument, rule.from, rule.folder, ...(Array.isArray(rule.refused) ? rule.refused : []),
      ]);
      const naming = [...inputKeys(capability.input)]
        .filter((key) => /(Id|Ids|Url)$/.test(key) && !IN_FILE_IDS.has(key));
      assert.deepEqual(naming.filter((key) => !covered.has(key)), [], capability.id);
    }
  }
});

const ARGUMENTS: Record<string, Record<string, unknown>> = {
  'sheets.spreadsheets.metadata': {},
  'sheets.values.get': { range: 'Data!A1:B2' },
  'sheets.tables.query': { query: 'Ada' },
  'sheets.values.update': { range: 'Data!A1:B2', values: [['name', 'amount']] },
  'sheets.values.append': { range: 'Data!A:B', values: [['Ada', 42]] },
  'sheets.rows.upsert': { sheetName: 'Data', headers: ['name'], rows: [['Ada']], keyColumn: 'name' },
  'sheets.sheets.add': { title: 'Archive' },
  'docs.documents.get': {},
  'docs.documents.text': {},
  'docs.documents.export_pdf': {},
  'docs.documents.insert_text': { text: 'Next step', appendToEnd: true },
  'docs.documents.update_markdown': { markdown: '# Revised' },
  'docs.documents.update_section_markdown': { markdown: 'Revised section' },
  'slides.presentations.get': {},
  'slides.pages.get': { pageObjectId: 'slide_1' },
  'slides.pages.thumbnail': { pageObjectId: 'slide_1' },
  'slides.presentations.batch_update': { operations: [{ kind: 'replace_all_text', findText: 'a', replaceText: 'b' }] },
  'drive.files.metadata': {},
  'drive.files.read': {},
};

const FILE_RULES = Object.entries(GOOGLE_FILE_RULES).flatMap(([capability, rule]) =>
  rule.phase === 'file' ? [{ capability, argument: rule.argument, toolkit: toolkitOf(capability) }] : []);

function toolkitOf(capability: string): string {
  return GOOGLE_FILE_CONNECTORS.find(({ capabilities }) => capabilities.some(({ id }) => id === capability))!.toolkit;
}

function reachOf(...files: Array<[GoogleFileId, GoogleFileLabel?]>): GoogleFileReach {
  return { kind: 'googleFiles', files: new Map(files.map(([id, label]) => [id, label])) };
}

function policy(capability: string, reach?: GoogleFileReach): EffectiveManagedPolicy {
  return {
    kind: 'managed',
    adapterId: 'composio',
    toolkit: toolkitOf(capability),
    principalRef: 'chickpea:membership:membership_test',
    accountRef: 'ca_google',
    allowedCapabilities: [capability],
    ...(reach ? { reach } : {}),
  };
}

function recordingProvider(data: (tool: string) => Record<string, unknown> = () => ({ ok: true })) {
  const calls: Array<{ tool: string; arguments: Record<string, unknown> }> = [];
  const provider = new ComposioManagedConnectionProvider({
    apiKey: 'test-key',
    createClient: async () => ({
      sessions: { async create() { throw new Error('session execution must not be used'); } },
      tools: {
        async execute(tool: string, input: { arguments: Record<string, unknown> }) {
          calls.push({ tool, arguments: input.arguments });
          return { data: data(tool), successful: true, error: null };
        },
      },
    }),
  });
  return { provider, calls };
}

async function refusal(promise: Promise<unknown>): Promise<ManagedProviderRequestError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ManagedProviderRequestError, String(error));
    assert.equal(error.code, 'validation_failed');
    assert.equal(error.metadata.remoteCallCount, 0);
    assert.equal(error.metadata.capabilityToolDispatched, false);
    assert.equal(error.metadata.definiteFailure, true);
    return error;
  }
  return assert.fail('expected a refusal');
}

test('a file tool dispatches the exact id it checked, from a bare id or a pasted link', async () => {
  for (const { capability, argument } of FILE_RULES) {
    for (const named of [BUDGET, `https://docs.google.com/spreadsheets/d/${BUDGET}/edit#gid=0`, `https://drive.google.com/open?id=${BUDGET}`]) {
      const { provider, calls } = recordingProvider();
      await provider.execute({
        policy: policy(capability, reachOf([BUDGET], [REPORT])),
        capability,
        arguments: { ...ARGUMENTS[capability], [argument]: named },
      });
      assert.equal(calls.length, 1, capability);
      const dispatched = calls[0]!.arguments;
      assert.ok(Object.values(dispatched).includes(BUDGET), `${capability} dispatches ${BUDGET}: ${JSON.stringify(dispatched)}`);
      assert.equal(JSON.stringify(dispatched).includes('google.com'), false, capability);
    }
  }
});

test('a file outside the choice, a folder, a malformed id, or an empty choice is refused before any provider call', async () => {
  const outside = [
    OTHER,
    `https://docs.google.com/spreadsheets/d/${OTHER}/edit`,
    `https://drive.google.com/drive/folders/${BUDGET}`,
    'not a file',
    `${BUDGET.slice(0, 5)}`,
  ];
  for (const { capability, argument } of FILE_RULES) {
    for (const [named, reach] of [
      ...outside.map((value) => [value, reachOf([BUDGET])] as const),
      [BUDGET, reachOf()] as const,
    ]) {
      const { provider, calls } = recordingProvider();
      const error = await refusal(provider.execute({
        policy: policy(capability, reach),
        capability,
        arguments: { ...ARGUMENTS[capability], [argument]: named },
      }));
      assert.equal(error.message, GOOGLE_FILE_UNAVAILABLE, `${capability} ${named}`);
      assert.deepEqual(calls, [], capability);
    }
  }
});

test('without a limit, Google tools reach the provider exactly as before', async () => {
  const { provider, calls } = recordingProvider();
  const link = `https://docs.google.com/spreadsheets/d/${OTHER}/edit`;
  await provider.execute({
    policy: policy('sheets.values.get'), capability: 'sheets.values.get',
    arguments: { spreadsheetId: link, range: 'A1' },
  });
  await provider.execute({
    policy: policy('drive.files.search'), capability: 'drive.files.search',
    arguments: { query: 'budget', folderId: 'folder_1', pageToken: 'google-token' },
  });
  assert.deepEqual(calls.map(({ tool }) => tool), ['GOOGLESHEETS_VALUES_GET', 'GOOGLEDRIVE_FIND_FILE']);
  assert.equal(calls[0]!.arguments.spreadsheet_id, link);
  assert.equal(calls[1]!.arguments.folder_id, 'folder_1');
  assert.equal(calls[1]!.arguments.pageToken, 'google-token');
});

const label = (name: string): GoogleFileLabel => ({ name, mimeType: SHEET });

test('search under a limit lists every chosen file across pages, matches first, and asks Google nothing', async () => {
  const chosen = reachOf(
    [BUDGET, label('Budget 2026')],
    [REPORT, label('Accounts payable')],
    [OTHER, label('Annual budget review')],
    [fileId(1)],
  );
  const { provider, calls } = recordingProvider();
  const search = async (arguments_: Record<string, unknown>) => (await provider.execute({
    policy: policy('sheets.spreadsheets.search', chosen), capability: 'sheets.spreadsheets.search', arguments: arguments_,
  }));
  const first = await search({ query: 'budget', maxResults: 2 });
  assert.deepEqual(first.data, {
    next_page_token: '2',
    items: [
      { id: OTHER, spreadsheetId: OTHER, name: 'Annual budget review', mimeType: SHEET,
        webViewLink: `https://docs.google.com/spreadsheets/d/${OTHER}/edit` },
      { id: BUDGET, spreadsheetId: BUDGET, name: 'Budget 2026', mimeType: SHEET,
        webViewLink: `https://docs.google.com/spreadsheets/d/${BUDGET}/edit` },
    ],
  });
  assert.equal(first.remoteCallCount, 0);
  const second = await search({ query: 'budget', maxResults: 2, pageToken: '2' });
  assert.deepEqual((second.data.items as Array<{ id: string }>).map(({ id }) => id), [REPORT, fileId(1)]);
  assert.equal(second.data.next_page_token, undefined);
  assert.deepEqual(calls, []);

  await refusal(search({ pageToken: 'CAESBggDEJAI' }));
  await refusal(search({ pageToken: '02' }));
});

test('Drive search under a limit refuses a folder or drive, and lists only chosen files', async () => {
  const chosen = reachOf([BUDGET, { name: 'Notes.txt', mimeType: 'text/plain' }]);
  const { provider, calls } = recordingProvider();
  const run = (arguments_: Record<string, unknown>) => provider.execute({
    policy: policy('drive.files.search', chosen), capability: 'drive.files.search', arguments: arguments_,
  });
  for (const argument of ['folderId', 'driveId']) {
    const error = await refusal(run({ query: 'notes', [argument]: 'x' }));
    assert.equal(error.message, GOOGLE_SEARCH_ARGUMENT_REFUSED);
  }
  assert.deepEqual((await run({ query: "name contains 'notes'", corpora: 'allDrives' })).data, {
    files: [{ id: BUDGET, name: 'Notes.txt', mimeType: 'text/plain', webViewLink: `https://drive.google.com/file/d/${BUDGET}/view` }],
  });
  assert.deepEqual(calls, []);
});

test('a limited create refuses a folder, needs a chosen template, and stops at 256 files before it runs', async () => {
  const { provider, calls } = recordingProvider();
  const run = (capability: string, arguments_: Record<string, unknown>, reach = reachOf([BUDGET])) =>
    provider.execute({ policy: policy(capability, reach), capability, arguments: arguments_ });

  assert.equal((await refusal(run('sheets.spreadsheets.create', { title: 'Plan', folderId: 'folder_1' }))).message,
    GOOGLE_FOLDER_REFUSED);
  assert.equal((await refusal(run('slides.presentations.copy_template', {
    templatePresentationId: BUDGET, title: 'Deck', parentFolderId: 'folder_1',
  }))).message, GOOGLE_FOLDER_REFUSED);
  assert.equal((await refusal(run('slides.presentations.copy_template', { templatePresentationId: OTHER, title: 'Deck' })))
    .message, GOOGLE_FILE_UNAVAILABLE);
  const full = reachOf(...Array.from({ length: 256 }, (_, index): [GoogleFileId] => [fileId(index)]));
  assert.equal((await refusal(run('docs.documents.create', { title: 'Brief' }, full))).message, GOOGLE_FILES_FULL);
  assert.deepEqual(calls, []);

  await run('slides.presentations.copy_template', {
    templatePresentationId: `https://docs.google.com/presentation/d/${BUDGET}/edit`, title: 'Deck',
  });
  await run('drive.files.create', { fileName: 'notes.txt', textContent: 'Hello' }, reachOf());
  assert.deepEqual(calls.map(({ tool, arguments: { template_presentation_id: template } }) => [tool, template]), [
    ['GOOGLESLIDES_PRESENTATIONS_COPY_FROM_TEMPLATE', BUDGET],
    ['GOOGLEDRIVE_CREATE_FILE_FROM_TEXT', undefined],
  ]);
});

test('a limit of one kind refuses a tool of the other kind', async () => {
  const { provider, calls } = recordingProvider();
  const notion = await refusal(provider.execute({
    policy: { ...policy('sheets.values.get'), toolkit: 'notion', allowedCapabilities: ['notion.pages.markdown'],
      reach: reachOf([BUDGET]) },
    capability: 'notion.pages.markdown',
    arguments: { pageId: '6d4f2b3c-8e5a-4f7b-8c9d-1e2f3a4b5c6d' },
  }));
  assert.equal(notion.message, GOOGLE_FILE_UNAVAILABLE);
  await assert.rejects(provider.execute({
    policy: { ...policy('sheets.values.get'), reach: { kind: 'notionPages', allow: new Set() } },
    capability: 'sheets.values.get',
    arguments: { spreadsheetId: BUDGET, range: 'A1' },
  }), (error) => error instanceof ManagedProviderRequestError && error.code === 'validation_failed');
  assert.deepEqual(calls, []);
});

const SHEETS_POLICY: ConnectionAccountManagedPolicy = {
  kind: 'managed', adapterId: 'composio', toolkit: 'googlesheets',
  principalRef: 'chickpea:organization:org_1', accountRef: 'ca_sheets',
  allowedCapabilities: ['sheets.spreadsheets.search', 'sheets.values.get'],
};

function sheetsBinding(extra: Partial<AgentConnectionBinding>): AgentConnectionBinding {
  return {
    agentId: 'agent_1', connectionAccountId: 'connection_sheets', providerId: 'google',
    allowedCapabilities: ['sheets.spreadsheets.search', 'sheets.values.get'],
    enabled: true, createdAt: 1, updatedAt: 1, ...extra,
  };
}

test('the effective policy carries the chosen files and their names, and a stray key still refuses', () => {
  assert.deepEqual(applyConnectionCapabilityCeiling(SHEETS_POLICY, sheetsBinding({})), SHEETS_POLICY);
  const entry = googleFileEntry(BUDGET);
  const limited = applyConnectionCapabilityCeiling(SHEETS_POLICY, sheetsBinding({
    resourceConstraints: { googleFiles: [entry, googleFileEntry(REPORT)] },
    resourceLabels: { googleFiles: { [entry]: label('Budget') } },
  }));
  assert.deepEqual(limited, { ...SHEETS_POLICY, reach: reachOf([BUDGET, label('Budget')], [REPORT]) });
  const stray = applyConnectionCapabilityCeiling(SHEETS_POLICY, sheetsBinding({
    resourceConstraints: { notionPages: ['6d4f2b3c-8e5a-4f7b-8c9d-1e2f3a4b5c6d'] },
  }));
  assert.deepEqual(stray.kind === 'managed' && stray.allowedCapabilities, []);
});
