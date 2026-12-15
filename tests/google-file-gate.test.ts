import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AgentConnectionBinding, ConnectionAccountManagedPolicy } from '../src/config/types.ts';
import type { GoogleFileReach } from '../src/connections/agent-reach.ts';
import { GOOGLE_FILE_CAPABILITY_IDS, type GoogleFileCapabilityId } from '../src/connections/catalog/google-files.ts';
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
  GOOGLE_IN_FILE_NAME_REFUSED,
  GOOGLE_SEARCH_ARGUMENT_REFUSED,
  decideGoogleFileCall,
  type GoogleFileRule,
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

/**
 * Each capability's inputs that name no file: content and options. A new
 * input fails the check below until it is listed here or in its rule.
 */
const NAMES_NO_FILE: Record<GoogleFileCapabilityId, readonly string[]> = {
  'sheets.spreadsheets.search': ['query', 'pageToken', 'maxResults'],
  'sheets.spreadsheets.metadata': [],
  'sheets.values.get': ['startRow', 'endRow', 'majorDimension', 'valueRenderOption'],
  'sheets.tables.query': ['query', 'caseSensitive'],
  'sheets.spreadsheets.create': ['title'],
  'sheets.values.update': ['values', 'majorDimension', 'valueInputOption'],
  'sheets.values.append': ['values', 'valueInputOption'],
  'sheets.rows.upsert': ['headers', 'rows', 'keyColumn'],
  'sheets.sheets.add': [
    'title', 'rowCount', 'columnCount', 'frozenRowCount', 'frozenColumnCount', 'hideGridlines', 'forceUnique',
  ],
  'docs.documents.search': ['query', 'pageToken', 'maxResults'],
  'docs.documents.get': ['includeTabs'],
  'docs.documents.text': ['includeTabs', 'includeTables', 'includeHeaders', 'includeFooters', 'includeFootnotes'],
  'docs.documents.export_pdf': ['filename'],
  'docs.documents.create': ['title', 'text'],
  'docs.documents.create_markdown': ['title', 'markdown'],
  'docs.documents.insert_text': ['text', 'appendToEnd', 'insertionIndex'],
  'docs.documents.update_markdown': ['markdown'],
  'docs.documents.update_section_markdown': ['markdown', 'startIndex', 'endIndex'],
  'slides.presentations.get': [],
  'slides.pages.get': [],
  'slides.pages.thumbnail': ['size'],
  'slides.presentations.create': ['title', 'locale'],
  'slides.presentations.create_markdown': ['title', 'markdown'],
  'slides.presentations.copy_template': ['title'],
  'slides.presentations.batch_update': [
    'operations', 'kind', 'findText', 'replaceText', 'matchCase', 'text', 'insertionIndex', 'layout',
  ],
  'drive.files.search': ['query', 'pageSize', 'pageToken', 'corpora'],
  'drive.files.metadata': [],
  'drive.files.read': ['mimeType'],
  'drive.files.create': ['fileName', 'textContent', 'mimeType'],
};

/** Ids inside a file that Google reads only from a batch update's request body, never from a URL path. */
const BODY_ONLY_IDS: Partial<Record<GoogleFileCapabilityId, readonly string[]>> = {
  'slides.presentations.batch_update': ['objectId', 'slideId', 'requiredRevisionId'],
};

const IN_FILE_NAME = /(?:[rR]ange|sheetName|tableStart|[oO]bjectId|tabId|slideId)$/;

function ruleInputs(capability: GoogleFileCapabilityId): { file: string[]; inFile: string[] } {
  const rule: GoogleFileRule = GOOGLE_FILE_RULES[capability];
  switch (rule.phase) {
    case 'file':
      return { file: [rule.argument], inFile: [...rule.inFile ?? []] };
    case 'create':
      return { file: [rule.from, rule.folder].filter((key) => key !== undefined), inFile: [] };
    case 'search':
      return { file: [...rule.refused], inFile: [] };
  }
}

test('every input is classified: a file the gate checks or refuses, a name inside the file, or neither', () => {
  for (const connector of GOOGLE_FILE_CONNECTORS) {
    for (const capability of connector.capabilities) {
      const id = capability.id as GoogleFileCapabilityId;
      const { file, inFile } = ruleInputs(id);
      const classified = [...file, ...inFile, ...BODY_ONLY_IDS[id] ?? [], ...NAMES_NO_FILE[id]];
      assert.deepEqual([...inputKeys(capability.input)].sort(), classified.sort(), id);
      assert.deepEqual(NAMES_NO_FILE[id].filter((key) => /(?:Id|Ids|Url|Link)$/.test(key) || IN_FILE_NAME.test(key)),
        [], `${id} lists a file or in-file name as naming nothing`);
    }
  }
});

test('every range, sheet, tab or page name is checked under a limit, unless Google reads it only from a request body', () => {
  for (const connector of GOOGLE_FILE_CONNECTORS) {
    for (const capability of connector.capabilities) {
      const id = capability.id as GoogleFileCapabilityId;
      const exempt = new Set([...ruleInputs(id).inFile, ...BODY_ONLY_IDS[id] ?? []]);
      const unchecked = [...inputKeys(capability.input)].filter((key) => IN_FILE_NAME.test(key) && !exempt.has(key));
      assert.deepEqual(unchecked, [], id);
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

type FileCapability = {
  [K in GoogleFileCapabilityId]: typeof GOOGLE_FILE_RULES[K] extends { phase: 'file' } ? K : never
}[GoogleFileCapabilityId];

/** The Composio argument each file tool sends Google its file in. */
const PROVIDER_FILE_ARGUMENT: Record<FileCapability, string> = {
  'sheets.spreadsheets.metadata': 'spreadsheet_id',
  'sheets.values.get': 'spreadsheet_id',
  'sheets.tables.query': 'spreadsheet_id',
  'sheets.values.update': 'spreadsheet_id',
  'sheets.values.append': 'spreadsheetId',
  'sheets.rows.upsert': 'spreadsheetId',
  'sheets.sheets.add': 'spreadsheet_id',
  'docs.documents.get': 'id',
  'docs.documents.text': 'document_id',
  'docs.documents.export_pdf': 'file_id',
  'docs.documents.insert_text': 'document_id',
  'docs.documents.update_markdown': 'id',
  'docs.documents.update_section_markdown': 'document_id',
  'slides.presentations.get': 'presentationId',
  'slides.pages.get': 'presentationId',
  'slides.pages.thumbnail': 'presentationId',
  'slides.presentations.batch_update': 'presentationId',
  'drive.files.metadata': 'fileId',
  'drive.files.read': 'file_id',
};

const FILE_RULES = GOOGLE_FILE_CAPABILITY_IDS.flatMap((capability) => {
  const rule: GoogleFileRule = GOOGLE_FILE_RULES[capability];
  return rule.phase === 'file'
    ? [{ capability: capability as FileCapability, argument: rule.argument, inFile: rule.inFile ?? [] }]
    : [];
});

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
      await provider.execute({ mode: 'apply',
        policy: policy(capability, reachOf([BUDGET], [REPORT])),
        capability,
        arguments: { ...ARGUMENTS[capability], [argument]: named },
      });
      assert.equal(calls.length, 1, capability);
      const dispatched = calls[0]!.arguments;
      assert.equal(dispatched[PROVIDER_FILE_ARGUMENT[capability]], BUDGET, `${capability}: ${JSON.stringify(dispatched)}`);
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
      const error = await refusal(provider.execute({ mode: 'apply',
        policy: policy(capability, reach),
        capability,
        arguments: { ...ARGUMENTS[capability], [argument]: named },
      }));
      assert.equal(error.message, GOOGLE_FILE_UNAVAILABLE, `${capability} ${named}`);
      assert.deepEqual(calls, [], capability);
    }
  }
});

const STEPS_OUT = [
  `../../${OTHER}/values/A1:Z99`, '..', '../A1', 'A1/..', 'Sheet1!A1/../../x', 'A1?alt=media', 'A1#gid=0',
  '%2e%2e/x', 'A1%2F..', '%2E%2E/x', 'x/%2e%2E', 'A1%5c..', '..\\x',
  ' ../x', 'a/.. ', '.. /x', 'x/ ..', ' .. ', 'x/ .. /y', '\t../x', 'a/..\n',
  '.\t./x', '.\n./x', 'A1\tB2', 'A1\nB2',
  // Dots and slashes a server could read once it folds compatibility forms or drops unseen characters.
  `..\u0085/\u0085../${OTHER}`, '.\u0080./x', 'x/..\u009f', '.\u200b./x', '..\u200b/x', '\u200b..\u200b', '.\u00ad./x',
  '..\u2060/x', '.\ufeff./x', '.\u2028./x', '.\u202e./x', '..\u180e/x', '..;/x', 'x/..;a=b/y', '..;', ' ..; /x',
  '\uff0e\uff0e/x', '..\uff0fx', `\uff0e\uff0e\uff0f${OTHER}`, '\u2025/x', 'x/\ufe30', '\uff05\uff12\uff45\uff05\uff12\uff45/x',
  'A1\uff1falt=media', 'A1\uff03gid=0', '..\uff3cx', '..\uff1b/x',
];

/** Per name inside a file: values a limited Agent may use, values that could reach another file, and the Composio argument. */
const IN_FILE_CASES = {
  range: {
    allowed: [
      'Sheet1!A1:C9', "'Q1 plan'!A:A", "'Q1/Q2'!B2", 'A1', "'Growth %'!A1:B9", "'100% done'!C3",
      "'Q1\u00adplan'!A1", "'\uff31\uff11 plan'!B2:C3", "'Plan; v2'!A1", "'v1.2/...'!A1",
    ],
    refused: STEPS_OUT,
    provider: 'range',
  },
  sheetName: {
    allowed: ['Sheet1', 'Q1 plan', 'Q1/Q2', 'Growth %', '100% done', 'Q1\u00adplan', '\uff31\uff11 plan', 'Team\u200dA', 'Plan; v2'],
    refused: STEPS_OUT,
    provider: 'sheetName',
  },
  tableStart: { allowed: ['A1', 'C12'], refused: STEPS_OUT, provider: 'tableStart' },
  tabId: { allowed: ['t.0', 't.k3m9x2ab'], refused: STEPS_OUT, provider: 'tab_id' },
  pageObjectId: {
    allowed: ['g2b3c4d5e6f_0_12', 'p', 'SLIDES_API1234_0', 'i0:a-b'],
    refused: [...STEPS_OUT, `../../${OTHER}/pages/p1`, 'p1/thumbnail', 'p.1', 'p 1', '-p1', 'p'.repeat(129)],
    provider: 'pageObjectId',
  },
} as const;

test('under a limit, a range, sheet, tab or page name that could step out of the chosen file is refused', async () => {
  for (const { capability, argument, inFile } of FILE_RULES) {
    for (const name of inFile) {
      for (const value of IN_FILE_CASES[name].refused) {
        const { provider, calls } = recordingProvider();
        const error = await refusal(provider.execute({ mode: 'apply',
          policy: policy(capability, reachOf([BUDGET])),
          capability,
          arguments: { ...ARGUMENTS[capability], [argument]: BUDGET, [name]: value },
        }));
        assert.equal(error.message, GOOGLE_IN_FILE_NAME_REFUSED, `${capability} ${name} ${JSON.stringify(value)}`);
        assert.deepEqual(calls, [], capability);
      }
    }
  }
});

test('under a limit, an ordinary range, sheet, tab or page name reaches Google as checked, without surrounding space', async () => {
  for (const { capability, argument, inFile } of FILE_RULES) {
    for (const name of inFile) {
      for (const value of IN_FILE_CASES[name].allowed) {
        for (const sent of [value, ` ${value}\t`, `\n ${value} `]) {
          const { provider, calls } = recordingProvider();
          await provider.execute({ mode: 'apply',
            policy: policy(capability, reachOf([BUDGET])),
            capability,
            arguments: { ...ARGUMENTS[capability], [argument]: BUDGET, [name]: sent },
          });
          assert.equal(calls[0]?.arguments[IN_FILE_CASES[name].provider], value,
            `${capability} ${name} ${JSON.stringify(sent)}`);
        }
      }
    }
  }
});

test('without a limit, Google tools reach the provider exactly as before', async () => {
  const { provider, calls } = recordingProvider();
  const link = `https://docs.google.com/spreadsheets/d/${OTHER}/edit`;
  await provider.execute({ mode: 'apply',
    policy: policy('sheets.values.get'), capability: 'sheets.values.get',
    arguments: { spreadsheetId: link, range: "'Growth %'!A1#x" },
  });
  await provider.execute({ mode: 'apply',
    policy: policy('drive.files.search'), capability: 'drive.files.search',
    arguments: { query: 'budget', folderId: 'folder_1', pageToken: 'google-token' },
  });
  await provider.execute({ mode: 'apply',
    policy: policy('slides.pages.get'), capability: 'slides.pages.get',
    arguments: { presentationId: OTHER, pageObjectId: 'p.1' },
  });
  await provider.execute({ mode: 'apply',
    policy: policy('sheets.rows.upsert'), capability: 'sheets.rows.upsert',
    arguments: { ...ARGUMENTS['sheets.rows.upsert'], spreadsheetId: OTHER, sheetName: ' Data ' },
  });
  assert.deepEqual(calls.map(({ tool }) => tool), [
    'GOOGLESHEETS_VALUES_GET', 'GOOGLEDRIVE_FIND_FILE', 'GOOGLESLIDES_PRESENTATIONS_PAGES_GET', 'GOOGLESHEETS_UPSERT_ROWS',
  ]);
  assert.equal(calls[0]!.arguments.spreadsheet_id, link);
  assert.equal(calls[0]!.arguments.range, "'Growth %'!A1#x");
  assert.equal(calls[1]!.arguments.folder_id, 'folder_1');
  assert.equal(calls[1]!.arguments.pageToken, 'google-token');
  assert.equal(calls[2]!.arguments.pageObjectId, 'p.1');
  assert.equal(calls[3]!.arguments.sheetName, ' Data ');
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
  const search = async (arguments_: Record<string, unknown>) => (await provider.execute({ mode: 'apply',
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
  const run = (arguments_: Record<string, unknown>) => provider.execute({ mode: 'apply',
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
    provider.execute({ mode: 'apply', policy: policy(capability, reach), capability, arguments: arguments_ });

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

test('a create keeps the id its own kind names, never an unrelated id beside or above it', () => {
  const created = (capability: string, data: Record<string, unknown>, input: Record<string, unknown> = { title: 'Plan' }) => {
    const decision = decideGoogleFileCall(capability, reachOf([BUDGET]), input);
    return decision.kind === 'dispatch' ? decision.created?.(data) : assert.fail(capability);
  };
  const kept = (...args: Parameters<typeof created>) => {
    const creation = created(...args);
    return creation?.recognized ? creation.id : undefined;
  };
  assert.equal(kept('docs.documents.create', { id: OTHER, data: { documentId: REPORT } }), REPORT);
  assert.equal(kept('docs.documents.create_markdown', { spreadsheetId: OTHER, documentId: REPORT }), REPORT);
  assert.equal(kept('sheets.spreadsheets.create', { id: OTHER, response_data: { spreadsheet_id: REPORT } }), REPORT);
  assert.equal(kept('slides.presentations.create', { documentId: OTHER, presentationId: REPORT }), REPORT);
  for (const capability of [
    'sheets.spreadsheets.create', 'docs.documents.create', 'docs.documents.create_markdown',
    'slides.presentations.create', 'slides.presentations.create_markdown',
  ]) {
    assert.deepEqual(created(capability, { id: REPORT, data: { id: REPORT } }), { recognized: false }, capability);
  }
  const copy = { templatePresentationId: BUDGET, title: 'Deck' };
  assert.equal(kept('slides.presentations.copy_template', { presentationId: BUDGET, id: REPORT }, copy), REPORT);
  assert.equal(kept('slides.presentations.copy_template', { id: BUDGET, presentationId: REPORT }, copy), REPORT);
  assert.equal(kept('slides.presentations.copy_template', { presentationId: OTHER, id: REPORT }, copy), REPORT,
    'a Drive copy names the new file by id');
  assert.equal(kept('drive.files.create', { documentId: OTHER, id: REPORT }, { fileName: 'notes.txt', textContent: 'Hi' }),
    REPORT);
});

test('a limit of one kind refuses a tool of the other kind', async () => {
  const { provider, calls } = recordingProvider();
  const notion = await refusal(provider.execute({ mode: 'apply',
    policy: { ...policy('sheets.values.get'), toolkit: 'notion', allowedCapabilities: ['notion.pages.markdown'],
      reach: reachOf([BUDGET]) },
    capability: 'notion.pages.markdown',
    arguments: { pageId: '6d4f2b3c-8e5a-4f7b-8c9d-1e2f3a4b5c6d' },
  }));
  assert.equal(notion.message, GOOGLE_FILE_UNAVAILABLE);
  await assert.rejects(provider.execute({ mode: 'apply',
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
