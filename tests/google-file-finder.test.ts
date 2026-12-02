import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ConnectionAccountManagedPolicy } from '../src/config/types.ts';
import type { GoogleFileId } from '../src/connections/google-files.ts';
import { ComposioManagedConnectionProvider } from '../src/connections/providers/composio.ts';

const SHEET = 'application/vnd.google-apps.spreadsheet';
const FOLDER = 'application/vnd.google-apps.folder';
const id = (seed: string) => `1${seed.padEnd(32, 'x')}A` as GoogleFileId;

function policy(toolkit: string, capability: string): ConnectionAccountManagedPolicy {
  return {
    kind: 'managed', adapterId: 'composio', toolkit, principalRef: 'chickpea:organization:T_FILES',
    accountRef: `ca_${toolkit}`, allowedCapabilities: [capability],
  };
}
const SHEETS = policy('googlesheets', 'sheets.values.get');
const DRIVE = policy('googledrive', 'drive.files.read');
const SLIDES = policy('googleslides', 'slides.presentations.get');

type Answer = { data: Record<string, unknown>; successful: boolean; error: string | null };
const ok = (data: Record<string, unknown>): Answer => ({ data, successful: true, error: null });
const failed = (status: number, error = `HTTP ${status}`): Answer => ({ data: { status_code: status }, successful: false, error });

function google(answer: (tool: string, arguments_: Record<string, unknown>) => Answer) {
  const calls: Array<{ tool: string; arguments: Record<string, unknown> }> = [];
  const provider = new ComposioManagedConnectionProvider({
    apiKey: 'test-key',
    createClient: async () => ({
      sessions: { async create() { throw new Error('session execution must not be used'); } },
      tools: {
        async execute(tool, input) {
          calls.push({ tool, arguments: input.arguments });
          return answer(tool, input.arguments);
        },
      },
    }),
  });
  return { finder: provider.googleFiles, calls };
}

test('only connectors with a search tool search by name; Slides takes links', async () => {
  const { finder } = google(() => ok({}));
  assert.deepEqual(
    await Promise.all(['googlesheets', 'googledocs', 'googledrive', 'googleslides'].map((toolkit) => finder.canSearch(toolkit))),
    [true, true, true, false],
  );
  await assert.rejects(finder.search({ policy: SLIDES, query: 'deck' }));
});

test('a Sheets search runs the connector\'s own search tool and keeps at most 25 files out of the trash', async () => {
  const { finder, calls } = google(() => ok({
    spreadsheets: [
      ...Array.from({ length: 30 }, (_, index) => ({ id: id(`sheet${index}`), name: `Budget ${index}` })),
      { id: id('trashed'), name: 'Old budget', trashed: true },
    ],
  }));
  const found = await finder.search({ policy: SHEETS, query: 'budget' });
  assert.deepEqual(calls.map(({ tool, arguments: { query, max_results } }) => [tool, query, max_results]),
    [['GOOGLESHEETS_SEARCH_SPREADSHEETS', 'budget', 25]]);
  assert.equal(found.length, 25);
  assert.deepEqual(found[0], { id: id('sheet0'), name: 'Budget 0', mimeType: SHEET });
});

test('a Drive search asks by name in Drive\'s query language and leaves folders out', async () => {
  const { finder, calls } = google(() => ok({
    data: {
      files: [
        { id: id('report'), name: "O'Brien report", mimeType: 'application/pdf' },
        { id: id('folder'), name: "O'Brien", mimeType: FOLDER },
      ],
    },
  }));
  assert.deepEqual(await finder.search({ policy: DRIVE, query: "O'Brien" }), [
    { id: id('report'), name: "O'Brien report", mimeType: 'application/pdf' },
  ]);
  assert.equal(calls[0]!.tool, 'GOOGLEDRIVE_FIND_FILE');
  assert.equal(calls[0]!.arguments.q,
    `name contains 'O\\'Brien' and trashed = false and mimeType != '${FOLDER}'`);
  assert.equal(calls[0]!.arguments.pageSize, 25);
});

test('describing a file asks the connector\'s metadata tool for its name alone', async () => {
  const { finder, calls } = google(() => ok({ spreadsheetId: id('budget'), properties: { title: 'Budget 2026' } }));
  assert.deepEqual(await finder.describe({ policy: SHEETS, file: id('budget') }),
    { kind: 'found', name: 'Budget 2026', mimeType: SHEET });
  assert.deepEqual(calls, [{
    tool: 'GOOGLESHEETS_GET_SPREADSHEET_INFO',
    arguments: { spreadsheet_id: id('budget'), fields: 'spreadsheetId,properties(title)', include_grid_data: false },
  }]);
});

test('a file is unavailable only when Google says 404, refuses it with a 403, or has it in the trash, and anything else is no answer', async () => {
  const answers: Record<string, Answer> = {
    [id('gone')]: failed(404),
    [id('unshared')]: failed(403, 'The user does not have sufficient permissions for this file.'),
    [id('bare')]: failed(403),
    [id('busy')]: failed(500),
    [id('limited')]: failed(429),
    [id('binned')]: ok({ id: id('binned'), name: 'Binned', mimeType: SHEET, trashed: true }),
    [id('folder')]: ok({ id: id('folder'), name: 'Team', mimeType: FOLDER }),
    [id('pdf')]: ok({ data: { id: id('pdf'), name: 'Invoice', mimeType: 'application/pdf', trashed: false } }),
    [id('blank')]: ok({}),
  };
  const { finder, calls } = google((_tool, arguments_) => answers[arguments_.fileId as string]!);
  const describe = (seed: string) => finder.describe({ policy: DRIVE, file: id(seed) });
  assert.deepEqual(await describe('gone'), { kind: 'unavailable' });
  assert.deepEqual(await describe('unshared'), { kind: 'unavailable' });
  assert.deepEqual(await describe('binned'), { kind: 'unavailable' });
  assert.deepEqual(await describe('folder'), { kind: 'not_a_file' });
  assert.deepEqual(await describe('pdf'), { kind: 'found', name: 'Invoice', mimeType: 'application/pdf' });
  await assert.rejects(describe('bare'), Error, 'a 403 that names no refusal');
  await assert.rejects(describe('busy'));
  await assert.rejects(describe('limited'));
  await assert.rejects(describe('blank'));
  assert.deepEqual(calls[0], {
    tool: 'GOOGLEDRIVE_GET_FILE_METADATA',
    arguments: { fileId: id('gone'), fields: 'id,name,mimeType,trashed', supportsAllDrives: true },
  });
});

test('a 403 marks a file unavailable only when its text says the file refuses this account', async () => {
  const noAnswer: Record<string, string> = {
    rate: `<HttpError 403 when requesting https://www.example.test/drive/v3/files/x returned "User Rate Limit Exceeded". Details: "[{'domain': 'usageLimits', 'reason': 'userRateLimitExceeded'}]">`,
    project: `{"error": {"code": 403, "errors": [{"domain": "usageLimits", "reason": "rateLimitExceeded"}], "message": "Rate Limit Exceeded"}}`,
    quota: "Quota exceeded for quota metric 'Read requests' and limit 'Read requests per minute per user' of service 'sheets.googleapis.com'.",
    scope: '{"error": {"code": 403, "message": "Request had insufficient authentication scopes.", "errors": [{"message": "Insufficient Permission", "domain": "global", "reason": "insufficientPermissions"}], "status": "PERMISSION_DENIED", "details": [{"reason": "ACCESS_TOKEN_SCOPE_INSUFFICIENT"}]}}',
    disabled: '{"error": {"code": 403, "message": "Google Sheets API has not been used in project 123456 before or it is disabled. Enable it, then retry.", "status": "PERMISSION_DENIED", "details": [{"reason": "SERVICE_DISABLED"}]}}',
    unconfigured: '{"error": {"code": 403, "errors": [{"domain": "usageLimits", "reason": "accessNotConfigured", "message": "Access Not Configured."}]}}',
    unauthenticated: '{"error": {"code": 403, "errors": [{"domain": "usageLimits", "reason": "dailyLimitExceededUnreg"}], "message": "Daily Limit for Unauthenticated Use Exceeded. Continued use requires signup."}}',
    usage: 'usage limits exceeded',
    many: 'Too many requests',
    abuse: '{"error": {"code": 403, "errors": [{"domain": "usageLimits", "reason": "abuse"}], "message": "Rejected for abuse."}}',
    bare: 'HTTP 403',
    axios: 'Request failed with status code 403',
  };
  const refused: Record<string, string> = {
    caller: '{"error": {"code": 403, "message": "The caller does not have permission", "status": "PERMISSION_DENIED"}}',
    permission: 'The user does not have permission to read this spreadsheet.',
    unshared: `{"error": {"code": 403, "errors": [{"domain": "global", "reason": "insufficientFilePermissions", "message": "The user does not have sufficient permissions for this file."}]}}`,
    app: '{"error": {"code": 403, "errors": [{"domain": "global", "reason": "appNotAuthorizedToFile"}]}}',
    missing: 'File not found: 1abc.',
    reason: '{"error": {"code": 403, "errors": [{"domain": "global", "reason": "notFound"}]}}',
  };
  const texts = new Map(Object.entries({ ...noAnswer, ...refused }).map(([reason, text]) => [id(reason), text]));
  const { finder } = google((_tool, arguments_) => failed(403, texts.get(arguments_.spreadsheet_id as GoogleFileId)!));
  const describe = (reason: string) => finder.describe({ policy: SHEETS, file: id(reason) });
  for (const reason of Object.keys(noAnswer)) {
    await assert.rejects(describe(reason), Error, `${reason} marks nothing`);
  }
  for (const reason of Object.keys(refused)) {
    assert.deepEqual(await describe(reason), { kind: 'unavailable' }, `${reason} is a refusal`);
  }
});
