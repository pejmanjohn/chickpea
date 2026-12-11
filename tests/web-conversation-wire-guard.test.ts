import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';

import { ErrorCode, WebAPIPlatformError, WebClient } from '@slack/web-api';

import type { RoutineRuntimeAccess } from '../src/routines/runtime.ts';
import { routineSlackClient } from '../src/routines/delivery.ts';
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
import { carriesWebConversationId, isWebConversationId } from '../src/slack/web-conversation-id.ts';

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

function refusedAsSlack(error: unknown): boolean {
  return error instanceof WebAPIPlatformError && error.code === ErrorCode.PlatformError &&
    slackPlatformErrorCode(error) === 'channel_not_found';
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

test('a web conversation id is Dweb_ and 16 lowercase base32 characters, never a Slack id', () => {
  assert.equal(isWebConversationId(WEB_ID), true);
  for (const value of [
    'D0123ABCDEF', 'DWEB_ABCDEFGHIJKL2345', 'Dweb_abcdefghijkl234', 'Dweb_abcdefghijkl23456',
    'Dweb_abcdefghijkl2341', 'Dweb_abcdefghijkl234A', `x${WEB_ID}`, undefined, 42,
  ]) {
    assert.equal(isWebConversationId(value), false, String(value));
  }
});

test('the guard finds a web id anywhere in a request and passes real Slack ids', () => {
  assert.equal(carriesWebConversationId(realPost), false);
  assert.equal(carriesWebConversationId(undefined), false);
  assert.equal(carriesWebConversationId({ channel: WEB_ID }), true);
  assert.equal(carriesWebConversationId({ ...realPost, blocks: [{
    type: 'actions', elements: [{ type: 'button', action_id: 'open', value: JSON.stringify({ channel: WEB_ID }) }],
  }] }), true);
  assert.equal(carriesWebConversationId({
    ...realPost, metadata: { event_type: 'reply', event_payload: { origin: { thread: [`${WEB_ID}:1.2`] } } },
  }), true);
  assert.equal(carriesWebConversationId({ text: `see https://chickpea.test/chat/${WEB_ID}?x=1` }), true);
  assert.equal(carriesWebConversationId({ seen: { [WEB_ID]: true } }), true);
  assert.equal(carriesWebConversationId(new URLSearchParams({ channel: WEB_ID })), true);
  assert.equal(carriesWebConversationId(new URLSearchParams({ channel: 'C0123ABCDEF' })), false);
  const form = new FormData();
  form.set('channel_id', WEB_ID);
  assert.equal(carriesWebConversationId(form), true);
});

test('the guard skips binary data and refuses arguments nested past any Slack request', () => {
  const bytes = new TextEncoder().encode(WEB_ID);
  const buffered = new Readable({ objectMode: true, read() {} });
  buffered.push(WEB_ID);
  for (const file of [
    Buffer.from(WEB_ID), bytes, bytes.buffer, new DataView(bytes.buffer), new Blob([bytes]),
    new ReadableStream({ start: (controller) => controller.enqueue(bytes) }), buffered,
  ]) {
    assert.equal(carriesWebConversationId({ channel_id: 'C0123ABCDEF', file }), false, file.constructor.name);
  }

  let deep: Record<string, unknown> = { leaf: 'C0123ABCDEF' };
  for (let level = 0; level < 40; level += 1) deep = { next: deep };
  assert.equal(carriesWebConversationId(deep), true);
});

test('the shared WebClient refuses a web id as Slack would and sends nothing', async (t) => {
  const sent = recordFetch(t);
  const client = createSlackWebClient(TOKEN);

  await assert.rejects(client.chat.postMessage({ channel: WEB_ID, text: 'hi' }), refusedAsSlack);
  await assert.rejects(client.apiCall('chat.update', {
    ...realPost, ts: '1.2', metadata: { event_type: 'reply', event_payload: { conversation: WEB_ID } },
  }), refusedAsSlack);
  await assert.rejects(client.conversations.replies({ channel: WEB_ID, ts: '1.2' }), refusedAsSlack);
  await assert.rejects(client.files.uploadV2({
    channel_id: WEB_ID, thread_ts: '1.2', filename: 'notes.txt', file: Buffer.from('conversation text'),
  }), refusedAsSlack);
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

  await assert.rejects(client.chat.postMessage({ channel: WEB_ID, text: 'Daily summary' }), refusedAsSlack);
  assert.deepEqual(sent, []);

  await assert.rejects(
    client.chat.postMessage({ channel: 'C0123ABCDEF', text: 'Daily summary' }),
    (error: unknown) => (error as { code?: unknown }).code === ErrorCode.RateLimitedError &&
      (error as { retryAfter?: unknown }).retryAfter === 1,
  );
  assert.equal(sent.length, 1);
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
  const refused = (error: unknown) => error instanceof SlackRefused && error.code === 'channel_not_found';

  await assert.rejects(api.definedBotScopes(TOKEN, WEB_ID), refused);
  await assert.rejects(api.setIcon(TOKEN, WEB_ID, new Uint8Array([137, 80, 78, 71])), refused);
  assert.equal(requests, 0);

  await assert.rejects(api.definedBotScopes(TOKEN, 'A0123ABCDEF'), (error: unknown) => !refused(error));
  assert.equal(requests, 1);
});

type SlackApiUrlFile = { guard: 'applied' } | { guard: 'not_needed'; sendsOnly: string };

/** Every file under src/ that writes a Slack Web API URL. */
const SLACK_API_URL_FILES: Record<string, SlackApiUrlFile> = {
  'src/slack/credentials.ts': { guard: 'applied' },
  'src/slack/agent-apps/slack-api.ts': { guard: 'applied' },
  'src/slack/attachment-client.ts': {
    guard: 'not_needed',
    sendsOnly: 'files.info with a file id, which must match ^F[A-Z0-9_]+$ before any request',
  },
  'src/auth/slack-oidc.ts': {
    guard: 'not_needed',
    sendsOnly: 'Sign in with Slack: the OIDC token exchange, userInfo, and users.info for the person signing in',
  },
  'src/auth/recovery.ts': {
    guard: 'not_needed',
    sendsOnly: 'Owner recovery: the OAuth code exchange and the app manifest export and update',
  },
  'src/slack/install-oauth.ts': { guard: 'not_needed', sendsOnly: 'the install OAuth code exchange' },
  'src/slack/app-creation.ts': { guard: 'not_needed', sendsOnly: 'apps.manifest.create and apps.icon.set' },
};

function sourceFiles(): Array<{ path: string; text: string }> {
  const root = new URL('../', import.meta.url);
  return readdirSync(new URL('src/', root), { recursive: true, encoding: 'utf8' })
    .filter((path) => /\.(?:ts|mts|js|mjs)$/.test(path))
    .map((path) => ({ path: `src/${path}`, text: readFileSync(new URL(`src/${path}`, root), 'utf8') }));
}

test('Slack requests leave Chickpea only through guarded paths', () => {
  const files = sourceFiles();

  const webClients = files.filter(({ text }) => /\bnew WebClient\b|\bextends WebClient\b/.test(text));
  assert.deepEqual(webClients.map(({ path }) => path), ['src/slack/web-client.ts']);

  const slackApiUrls = files.filter(({ text }) => text.includes('slack.com/api'));
  assert.deepEqual(slackApiUrls.map(({ path }) => path).sort(), Object.keys(SLACK_API_URL_FILES).sort());
  for (const { path, text } of slackApiUrls) {
    if (SLACK_API_URL_FILES[path]!.guard === 'applied') {
      assert.match(text, /carriesWebConversationId\(/, `${path} applies the guard`);
    }
  }
});

test('the attachment reader refuses a web id as a file id before any request', async () => {
  let requests = 0;
  await assert.rejects(readDirectSlackAttachment({
    fileId: `F${WEB_ID}`, maxBytes: 1_024, token: TOKEN, workspaceId: 'T0123ABCDEF',
    fetch: async () => { requests += 1; return Response.json({ ok: true }); },
  }), (error: unknown) => error instanceof AttachmentReadError && error.code === 'invalid_file_id');
  assert.equal(requests, 0);
});
