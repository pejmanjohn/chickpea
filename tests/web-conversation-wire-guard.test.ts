import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';

import { ErrorCode, WebAPIPlatformError, WebClient } from '@slack/web-api';

import type { RoutineRuntimeAccess } from '../src/routines/runtime.ts';
import { RoutineRuntimeError } from '../src/routines/runtime.ts';
import { deliverRoutineResult, routineSlackClient } from '../src/routines/delivery.ts';
import type { PreparedExecution } from '../src/routines/execution.ts';
import { deliverSavedResult } from '../src/routines/recovery.ts';
import type { RecordRoutineDeliveryInput, RoutineDefinition, RoutineRun, RoutineStore } from '../src/routines/types.ts';
import { replaceSlackActionMessage } from '../src/slack/action-response-url.ts';
import { SlackRefused, createAgentAppSlackApi } from '../src/slack/agent-apps/slack-api.ts';
import { AttachmentReadError, readDirectSlackAttachment } from '../src/slack/attachment-client.ts';
import {
  slackConversationsInfo,
  slackConversationsJoin,
  slackConversationsMembers,
  slackMessageAt,
} from '../src/slack/credentials.ts';
import { slackPlatformErrorCode } from '../src/slack/errors.ts';
import { createSlackWebClient } from '../src/slack/web-client.ts';
import {
  isWebConversationId,
  webConversationRefusal,
  type WebConversationRefusal,
} from '../src/slack/web-conversation-id.ts';

const WEB_ID = 'Dweb_abcdefghijkl2345';
const TOKEN = 'xoxb-test';

interface SentRequest { method: string; body: string }

function recordFetch(t: TestContext, answer: () => Response = () => Response.json({ ok: true })): SentRequest[] {
  const sent: SentRequest[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    sent.push({ method: url.pathname.split('/').at(-1) ?? '', body: String(init?.body ?? '') });
    return answer();
  });
  return sent;
}

function refusedAsSlack(code: WebConversationRefusal) {
  return (error: unknown) => error instanceof WebAPIPlatformError && error.code === ErrorCode.PlatformError &&
    slackPlatformErrorCode(error) === code;
}

const realPost = {
  channel: 'C0123ABCDEF',
  thread_ts: '1784000000.000100',
  text: 'Deploy finished for <@U0123ABCDEF> in <#C0456GHIJKL>.',
  blocks: [{
    type: 'rich_text',
    elements: [{
      type: 'rich_text_section',
      elements: [
        { type: 'user', user_id: 'U0123ABCDEF' },
        { type: 'text', text: ' see ', style: { bold: true } },
        { type: 'channel', channel_id: 'C0456GHIJKL' },
        { type: 'link', url: 'https://app.slack.com/client/T0123/D0123ABCDEF' },
      ],
    }],
  }],
  metadata: { event_type: 'chickpea_reply', event_payload: { conversation: 'D0123ABCDEF', run: 'run_7' } },
};

/** A real post whose metadata carries `eventPayload`, which may be a value the SDK's types do not allow. */
function withPayload(eventPayload: unknown): typeof realPost {
  return { ...realPost, metadata: { event_type: 'chickpea_reply', event_payload: eventPayload } } as typeof realPost;
}

/** Sent as its `toJSON`, which reads a prototype getter. */
class Origin {
  get thread(): string { return WEB_ID; }
  toJSON() { return { thread: this.thread }; }
}

/** Sent by the gateway as its own fields, whatever its `toJSON` says. */
class Tagged {
  readonly origin = WEB_ID;
  toJSON() { return 'tagged'; }
}

test('a web conversation id is Dweb_ and 16 lowercase base32 characters, never a Slack id', () => {
  assert.equal(isWebConversationId(WEB_ID), true);
  for (const value of [
    'D0123ABCDEF', 'DWEB_ABCDEFGHIJKL2345', 'Dweb_abcdefghijkl234', 'Dweb_abcdefghijkl23456',
    'Dweb_abcdefghijkl2341', 'Dweb_abcdefghijkl234A', `x${WEB_ID}`, undefined, 42,
  ]) {
    assert.equal(isWebConversationId(value), false, String(value));
  }
});

test('a web id as a conversation or person argument is refused as a missing channel', () => {
  const form = new FormData();
  form.set('channel_id', WEB_ID);
  for (const [index, args] of [
    { channel: WEB_ID, text: 'hi' },
    { channel: WEB_ID, pipe() {} },
    { channel_id: WEB_ID, thread_ts: '1.2' },
    { channels: `C0123ABCDEF,${WEB_ID}` },
    { list_id: 'F0123ABCDEF', channel_ids: [WEB_ID] },
    { users: `U0123ABCDEF,${WEB_ID}` },
    { ...realPost, recipient_user_id: WEB_ID },
    new URLSearchParams({ channel: WEB_ID }),
    form,
  ].entries()) {
    assert.equal(webConversationRefusal(args), 'channel_not_found', String(index));
  }
});

test('a web id anywhere else is refused as a reference, never as a channel problem', () => {
  const cyclic: Record<string, unknown> = { text: 'hi' };
  cyclic.self = cyclic;
  let deep: Record<string, unknown> = { leaf: 'C0123ABCDEF' };
  for (let level = 0; level < 40; level += 1) deep = { next: deep };
  const hiddenIndex = ['C0123ABCDEF'];
  Object.defineProperty(hiddenIndex, '0', { value: WEB_ID, enumerable: false });
  const iteratorHides = [WEB_ID];
  Object.defineProperty(iteratorHides, Symbol.iterator, { value: function* () { yield 'C0123ABCDEF'; } });

  for (const [name, args] of Object.entries({
    text: { ...realPost, text: `see https://chickpea.test/chat/${WEB_ID}?x=1` },
    buttonValue: { ...realPost, blocks: [{
      type: 'actions', elements: [{ type: 'button', action_id: 'open', value: JSON.stringify({ channel: WEB_ID }) }],
    }] },
    channelMention: { ...realPost, blocks: [{
      type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'channel', channel_id: WEB_ID }] }],
    }] },
    nestedArray: withPayload({ origin: { thread: [`${WEB_ID}:1.2`] } }),
    key: { ...realPost, seen: { [WEB_ID]: true } },
    url: withPayload({ link: new URL(`https://chickpea.test/chat/${WEB_ID}`) }),
    ownToJSON: withPayload({ toJSON: () => ({ origin: WEB_ID }) }),
    prototypeGetter: withPayload(new Origin()),
    ownFieldBehindToJSON: withPayload(new Tagged()),
    nestedPipe: withPayload({ origin: WEB_ID, pipe() {} }),
    boxedString: withPayload({ origin: new String(WEB_ID) }),
    hiddenArrayIndex: withPayload({ origin: hiddenIndex }),
    iteratorHides: withPayload({ origin: iteratorHides }),
    method: `https://slack.com/api/chat.postMessage?channel=${WEB_ID}`,
    unreadable: withPayload({ get origin(): string { throw new Error('unreadable'); } }),
    cyclic,
    deep,
  })) {
    assert.equal(webConversationRefusal(args), 'web_conversation_reference', name);
  }
  assert.equal(webConversationRefusal(realPost), undefined);
  assert.equal(webConversationRefusal(withPayload({ run: 'run_7', toJSON() { return this; } })), undefined);
  assert.equal(webConversationRefusal(undefined), undefined);
  assert.equal(webConversationRefusal(new URLSearchParams({ channel: 'C0123ABCDEF' })), undefined);
});

/** An object-mode stream holding a web id, which the SDK sends as JSON with its buffered chunks. */
function bufferedStream(): Readable {
  const stream = new Readable({ objectMode: true, read() {} });
  stream.push(WEB_ID);
  return stream;
}

test('the guard skips binary data only', () => {
  const bytes = new TextEncoder().encode(WEB_ID);
  for (const file of [Buffer.from(WEB_ID), bytes, bytes.buffer, new DataView(bytes.buffer), new Blob([bytes])]) {
    assert.equal(webConversationRefusal({ channel_id: 'C0123ABCDEF', file }), undefined, file.constructor.name);
    assert.equal(webConversationRefusal(withPayload({ origin: [file] })), undefined, file.constructor.name);
  }
  assert.equal(webConversationRefusal({ channel_id: 'C0123ABCDEF', file: bufferedStream() }), 'web_conversation_reference');
});

test('the guard reads no binary data, however large', async (t) => {
  const toJSON = t.mock.method(Buffer.prototype, 'toJSON');
  const large = Buffer.alloc(20 * 1_024 * 1_024);
  const sent = recordFetch(t, () => Response.json({ ok: false, error: 'invalid_auth' }));
  const client = createSlackWebClient(TOKEN);
  const answered = (error: unknown) => slackPlatformErrorCode(error) === 'invalid_auth';

  assert.equal(webConversationRefusal(large), undefined);
  assert.equal(webConversationRefusal({ ...withPayload({ origin: { large } }), image: large }), undefined);
  await assert.rejects(client.apiCall('users.setPhoto', { image: large }), answered);
  await assert.rejects(client.files.uploadV2({ channel_id: 'C0123ABCDEF', filename: 'a.bin', file: large }), answered);
  await assert.rejects(client.files.uploadV2({
    channel_id: 'C0123ABCDEF', file_uploads: [{ filename: 'a.bin', file: large }],
  }), answered);

  assert.deepEqual(sent.map(({ method }) => method), ['users.setPhoto', 'files.getUploadURLExternal', 'files.getUploadURLExternal']);
  assert.equal(toJSON.mock.callCount(), 0);
});

test('files.uploadV2 leaves unread only the file bytes it uploads', async (t) => {
  const sent = recordFetch(t, () => Response.json({ ok: false, error: 'invalid_auth' }));
  const client = createSlackWebClient(TOKEN);
  const answered = (error: unknown) => slackPlatformErrorCode(error) === 'invalid_auth';
  const bytes = () => Readable.from([Buffer.from(WEB_ID)]);

  await assert.rejects(client.files.uploadV2({ channel_id: 'C0123ABCDEF', filename: 'a.txt', file: bytes() }), answered);
  await assert.rejects(client.files.uploadV2({
    channel_id: 'C0123ABCDEF', file_uploads: [{ filename: 'a.txt', file: bytes() }],
  }), answered);
  assert.equal(sent.length, 2);

  await assert.rejects(client.files.uploadV2({
    channel_id: 'C0123ABCDEF', filename: 'a.txt', file: bytes(), initial_comment: `see ${WEB_ID}`,
  }), refusedAsSlack('web_conversation_reference'));
  await assert.rejects(client.files.uploadV2({
    channel_id: 'C0123ABCDEF', file_uploads: [{ filename: 'a.txt', file: bytes(), title: WEB_ID }],
  }), refusedAsSlack('web_conversation_reference'));
  await assert.rejects(
    client.chat.postMessage(withPayload({ stream: bufferedStream() })),
    refusedAsSlack('web_conversation_reference'),
  );
  assert.equal(sent.length, 2);
});

test('the shared WebClient refuses a web id as Slack would and sends nothing', async (t) => {
  const sent = recordFetch(t);
  const client = createSlackWebClient(TOKEN);

  await assert.rejects(client.chat.postMessage({ channel: WEB_ID, text: 'hi' }), refusedAsSlack('channel_not_found'));
  await assert.rejects(client.conversations.replies({ channel: WEB_ID, ts: '1.2' }), refusedAsSlack('channel_not_found'));
  await assert.rejects(client.files.uploadV2({
    channel_id: WEB_ID, thread_ts: '1.2', filename: 'notes.txt', file: Buffer.from('conversation text'),
  }), refusedAsSlack('channel_not_found'));
  await assert.rejects(
    client.chat.postMessage(withPayload({ link: new URL(`https://chickpea.test/chat/${WEB_ID}`) })),
    refusedAsSlack('web_conversation_reference'),
  );
  await assert.rejects(
    client.apiCall('chat.update', { ...withPayload({ conversation: WEB_ID }), ts: '1.2' }),
    refusedAsSlack('web_conversation_reference'),
  );
  await assert.rejects(
    client.apiCall(`https://slack.com/api/chat.postMessage?channel=${WEB_ID}`, { text: 'hi' }),
    refusedAsSlack('web_conversation_reference'),
  );
  assert.deepEqual(sent, []);
});

test('the shared WebClient sends a request with only Slack ids exactly as the SDK does', async (t) => {
  const sent = recordFetch(t, () => Response.json({ ok: true, channel: 'C0123ABCDEF', ts: '1.3' }));
  const plain = new WebClient(TOKEN, {
    retryConfig: { retries: 0 },
    fetch: (input, init) => globalThis.fetch(input, init),
    ...(process.env.SLACK_API_URL ? { slackApiUrl: process.env.SLACK_API_URL } : {}),
  });

  const guarded = await createSlackWebClient(TOKEN).chat.postMessage(realPost);
  await plain.chat.postMessage(realPost);

  assert.equal(guarded.ts, '1.3');
  assert.equal(sent.length, 2);
  assert.equal(sent[0]!.method, 'chat.postMessage');
  assert.deepEqual(sent[0], sent[1]);
});

test('routine delivery uses the guarded client and still rejects a rate limit at once', async (t) => {
  const sent = recordFetch(t, () => Response.json(
    { ok: false, error: 'ratelimited' },
    { status: 429, headers: { 'retry-after': '1' } },
  ));
  const client = routineSlackClient({ botToken: TOKEN } as RoutineRuntimeAccess);

  await assert.rejects(client.chat.postMessage({ channel: WEB_ID, text: 'Daily summary' }), refusedAsSlack('channel_not_found'));
  assert.deepEqual(sent, []);

  await assert.rejects(
    client.chat.postMessage({ channel: 'C0123ABCDEF', text: 'Daily summary' }),
    (error: unknown) => (error as { code?: unknown }).code === ErrorCode.RateLimitedError &&
      (error as { retryAfter?: unknown }).retryAfter === 1,
  );
  assert.equal(sent.length, 1);
});

test('a routine post that mentions a web conversation fails as an undeliverable result, never as a lost channel', async (t) => {
  const sent = recordFetch(t);
  const access = {
    config: { agentId: 'agent_default', agent: { id: 'agent_default', name: 'Default' } } as never,
    accessHash: 'a'.repeat(64),
    botToken: TOKEN,
    botUserId: 'U0BOT000000',
  } as RoutineRuntimeAccess;
  const deliver = async (channelId: string, message: string) => {
    const recorded: RecordRoutineDeliveryInput[] = [];
    const store = {
      claimDelivery: async () => 'claimed',
      listReportDateDeliveries: async () => [],
      recordDelivery: async (input: RecordRoutineDeliveryInput) => {
        recorded.push(input);
        return {};
      },
    } as unknown as RoutineStore;
    const routine = {
      id: 'routine_daily', name: 'Daily', channelId, timezone: 'UTC', triggerKind: 'schedule',
      destination: { kind: 'channel', channelId },
    } as RoutineDefinition;
    const failure = await deliverRoutineResult({
      store, routine, access, message, changeKeyHash: null, now: () => 1_000,
      run: { id: 'rrun_daily', scheduledFor: Date.UTC(2026, 6, 27, 16) } as RoutineRun,
    }).then(() => undefined, (error: unknown) => error);
    assert.ok(failure instanceof RoutineRuntimeError);
    return {
      failureClass: failure.failureClass,
      publicError: failure.publicError,
      recorded: recorded.map(({ outcome, failureClass }) => ({ outcome, failureClass })),
    };
  };

  assert.deepEqual(await deliver('C0123ABCDEF', `Yesterday's chat: https://chickpea.test/chat/${WEB_ID}`), {
    failureClass: 'result_invalid',
    publicError: 'The routine result was not safe to deliver.',
    recorded: [{ outcome: 'failed', failureClass: 'result_invalid' }],
  });
  assert.deepEqual((await deliver(WEB_ID, 'Daily summary')).recorded, [
    { outcome: 'failed', failureClass: 'channel_destination_unavailable' },
  ]);
  assert.deepEqual(sent, []);
});

test('a resumed run reports the refused result its delivery recorded, not an unconfirmed post', async () => {
  const run = { id: 'rrun_daily', deadlineAt: 0, deliveryStatus: 'failed', failureClass: 'result_invalid' } as RoutineRun;
  const delivery = await deliverSavedResult({ run, store: {}, clock: () => 0 } as unknown as PreparedExecution, {} as never, undefined);
  assert.equal(delivery.kind === 'failed' ? delivery.failure.failureClass : delivery.kind, 'result_invalid');
});

test('raw Slack reads answer a web id with the result Slack gives for a missing channel', async (t) => {
  const sent = recordFetch(t, () => Response.json({ ok: false, error: 'channel_not_found' }));
  const gone = 'C0GONE00000';

  const refused = {
    info: await slackConversationsInfo(TOKEN, WEB_ID),
    message: await slackMessageAt(TOKEN, { channelId: WEB_ID, ts: '1.2', threadTs: '1.1' }),
    members: await slackConversationsMembers(TOKEN, WEB_ID),
    join: await slackConversationsJoin(TOKEN, WEB_ID),
  };
  assert.deepEqual(sent, []);

  const answered = {
    info: await slackConversationsInfo(TOKEN, gone),
    message: await slackMessageAt(TOKEN, { channelId: gone, ts: '1.2', threadTs: '1.1' }),
    members: await slackConversationsMembers(TOKEN, gone),
    join: await slackConversationsJoin(TOKEN, gone),
  };
  assert.equal(sent.length, 4);
  assert.equal(answered.info.error, 'channel_not_found');
  assert.deepEqual(refused, answered);
});

test('Agent app Slack calls refuse a web id before sending', async () => {
  let requests = 0;
  const api = createAgentAppSlackApi({
    apiBaseUrl: 'https://slack.test/api',
    fetch: async () => { requests += 1; return Response.json({ ok: true }); },
  });
  const refused = (error: unknown) => error instanceof SlackRefused && error.code === 'web_conversation_reference';

  await assert.rejects(api.definedBotScopes(TOKEN, WEB_ID), refused);
  await assert.rejects(api.setIcon(TOKEN, WEB_ID, new Uint8Array([137, 80, 78, 71])), refused);
  assert.equal(requests, 0);

  await assert.rejects(api.definedBotScopes(TOKEN, 'A0123ABCDEF'), (error: unknown) => !refused(error));
  assert.equal(requests, 1);
});

type SlackApiUrlFile = { guard: 'applied' } | { guard: 'not_needed'; why: string; rawFetches: number };

/** Every file under src/ that names a Slack Web API URL, or the base one is built from. */
const SLACK_API_URL_FILES: Record<string, SlackApiUrlFile> = {
  'src/slack/web-client.ts': { guard: 'applied' },
  'src/slack/credentials.ts': { guard: 'applied' },
  'src/slack/agent-apps/slack-api.ts': { guard: 'applied' },
  'src/slack/action-response-url.ts': { guard: 'applied' },
  'src/slack/attachment-client.ts': {
    guard: 'not_needed',
    why: 'sends files.info with a file id, which must match ^F[A-Z0-9_]+$ before any request, then downloads that file',
    rawFetches: 2,
  },
  'src/auth/slack-oidc.ts': {
    guard: 'not_needed',
    why: 'Sign in with Slack: the OIDC token exchange, userInfo, and users.info for the person signing in',
    rawFetches: 1,
  },
  'src/auth/slack-admission.ts': {
    guard: 'not_needed',
    why: 'hands the base to Sign in with Slack and builds its openid.connect.keys URL',
    rawFetches: 0,
  },
  'src/auth/recovery.ts': {
    guard: 'not_needed',
    why: 'Owner recovery: the OAuth code exchange and the app manifest export and update',
    rawFetches: 2,
  },
  'src/slack/install-oauth.ts': { guard: 'not_needed', why: 'the install OAuth code exchange', rawFetches: 1 },
  'src/slack/app-creation.ts': { guard: 'not_needed', why: 'apps.manifest.create and apps.icon.set', rawFetches: 2 },
  'src/admin/routes.ts': {
    guard: 'not_needed',
    why: 'reads SLACK_API_URL and hands it to the sign-in, recovery, install, app creation, and Agent app clients; ' +
      'its one fetch call hands a request to the in-process billing API',
    rawFetches: 1,
  },
  'src/slack/channels.ts': { guard: 'not_needed', why: 'names SLACK_API_URL in a comment only', rawFetches: 0 },
};

/**
 * Each raw fetch in a file that applies the guard, in source order, and why
 * it cannot send a web id unchecked.
 */
const GUARDED_FETCHES: Record<string, string[]> = {
  'src/slack/web-client.ts': ['the SDK transport, reached only through apiCall and filesUploadV2, which refuse first'],
  'src/slack/gateway/client.ts': [
    'requestJson: Slack operations reach it only through call, which refuses first; other kinds carry gateway control fields',
    'requestAttachment: refuses its file id first',
  ],
  'src/slack/credentials.ts': [
    'slackAuthTest: auth.test, which sends only the bot token',
    'fetchSlackTruthJson: reached only through slackFormPost, which refuses first',
    'slackConversationsJoin: refuses its channel first',
  ],
  'src/slack/agent-apps/slack-api.ts': ['call: refuses the body first'],
  'src/slack/action-response-url.ts': ['replaceSlackActionMessage: refuses the message first'],
};

/** A call through the platform fetch, or through the names Chickpea gives an injected one. */
const RAW_FETCH = /\b(?:fetch|fetchImpl|fetcher)\(/g;

/** `@slack/web-api` exports that construct a client. */
const SLACK_SDK_CLIENTS = new Set(['WebClient', 'Methods']);

function sourceFiles(): Array<{ path: string; text: string }> {
  const root = new URL('../', import.meta.url);
  return readdirSync(new URL('src/', root), { recursive: true, encoding: 'utf8' })
    .filter((path) => /\.(?:ts|mts|js|mjs)$/.test(path))
    .map((path) => ({ path: `src/${path}`, text: readFileSync(new URL(`src/${path}`, root), 'utf8') }));
}

/** Imports and re-exports of `@slack/web-api` that can reach a client class at runtime. */
function slackClientImports(text: string): string[] {
  const found: string[] = [];
  for (const [, keyword, typeOnly, clause] of text.matchAll(
    /\b(import|export)\s+(type\s+)?([^;]*?)\s*from\s*['"]@slack\/web-api['"]/g,
  )) {
    if (typeOnly) continue;
    const named = /^\{([^}]*)\}$/.exec(clause!.trim());
    if (!named) {
      found.push(`${keyword} ${clause!.trim()}`);
      continue;
    }
    for (const specifier of named[1]!.split(',').map((part) => part.trim())) {
      const [name] = specifier.split(/\s+as\s+/);
      if (!specifier.startsWith('type ') && SLACK_SDK_CLIENTS.has(name!)) found.push(specifier);
    }
  }
  if (/\b(?:import|require)\(\s*['"]@slack\/web-api['"]\s*\)/.test(text)) found.push('a dynamic import');
  return found;
}

test('Slack requests leave Chickpea only through guarded paths', () => {
  const files = sourceFiles();

  const webClients = files.filter(({ text }) => /\bnew WebClient\b|\bextends WebClient\b/.test(text));
  assert.deepEqual(webClients.map(({ path }) => path), ['src/slack/web-client.ts']);
  for (const { path, text } of files) {
    if (path !== 'src/slack/web-client.ts') assert.deepEqual(slackClientImports(text), [], path);
  }

  const slackApiUrls = files.filter(({ text }) => /slack\.com\/api|hooks\.slack|SLACK_API_URL|apiBaseUrl|slackApiUrl/i.test(text));
  assert.deepEqual(slackApiUrls.map(({ path }) => path).sort(), Object.keys(SLACK_API_URL_FILES).sort());
  const rawFetches = (path: string) => files.find((file) => file.path === path)!.text.match(RAW_FETCH)?.length ?? 0;
  for (const [path, file] of Object.entries(SLACK_API_URL_FILES)) {
    if (file.guard === 'applied') assert.ok(path in GUARDED_FETCHES, `${path} accounts for its fetches`);
    else assert.equal(rawFetches(path), file.rawFetches, `${path} raw fetch sites`);
  }

  for (const [path, reasons] of Object.entries(GUARDED_FETCHES)) {
    assert.match(files.find((file) => file.path === path)!.text, /webConversationRefusal\(/, `${path} applies the guard`);
    assert.equal(rawFetches(path), reasons.length, `${path} raw fetch sites`);
  }
});

test('the client import check catches a client reached under another name', () => {
  for (const text of [
    "import { WebClient as Slack } from '@slack/web-api';",
    "import { ErrorCode,\n  WebClient,\n} from '@slack/web-api';",
    "import * as slack from '@slack/web-api';",
    "export { WebClient } from '@slack/web-api';",
    "const { WebClient } = await import('@slack/web-api');",
  ]) {
    assert.notDeepEqual(slackClientImports(text), [], text);
  }
  assert.deepEqual(slackClientImports(
    "import type { WebClient } from '@slack/web-api';\nimport { ErrorCode, type WebClient as Client } from '@slack/web-api';",
  ), []);
});

test('a click reply through its response_url refuses a web id before sending', async (t) => {
  const sent = recordFetch(t);
  const responseUrl = 'https://hooks.slack.com/actions/T0123/456/abc';
  assert.equal(await replaceSlackActionMessage(responseUrl, { text: `from ${WEB_ID}`, blocks: [] }), false);
  assert.deepEqual(sent, []);
  assert.equal(await replaceSlackActionMessage(responseUrl, { text: 'Added', blocks: [] }), true);
  assert.equal(sent.length, 1);
});

test('the attachment reader refuses a web id as a file id before any request', async () => {
  let requests = 0;
  await assert.rejects(readDirectSlackAttachment({
    fileId: `F${WEB_ID}`, maxBytes: 1_024, token: TOKEN, workspaceId: 'T0123ABCDEF',
    fetch: async () => { requests += 1; return Response.json({ ok: true }); },
  }), (error: unknown) => error instanceof AttachmentReadError && error.code === 'invalid_file_id');
  assert.equal(requests, 0);
});
