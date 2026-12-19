import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import { createHash, sign as signBytes } from 'node:crypto';
import { AddressInfo } from 'node:net';

import { REQUIRED_SLACK_BOT_SCOPES } from '../../src/slack/scopes.ts';
import { fakeClefAnswer, type FakeClefAnswer } from '../helpers/fake-clef.ts';
import { slackManifestRefusal } from '../helpers/slack-manifest-rules.ts';

/**
 * In-memory fake Slack + fake Cloudflare Workers AI backend.
 *
 * A single core records every outbound request to a wire log and is dual-exposed:
 *   - `asFetch()` returns a `fetch`-compatible function, used directly by the
 *     fake-slack unit tests (tests/parity-fake-slack.test.ts).
 *   - `listen()` serves the SAME core over HTTP; Lane B (the real Flue app,
 *     which only speaks HTTP) uses this.
 *
 * Everything asserted by the scenario suite is read back from `wireLog` via the
 * behavioral helpers (`finals`, `statusCalls`, `providerCalls`, `callsOfMethod`,
 * `progressPosts`) so the suite only ever depends on wire-observable behavior.
 */

export const STUB_REPLY_MARKER = 'stub-reply::glm-parity-marker';
/** Coprime with any spread under 97, so the held steps visit distinct phases. */
const SPREAD_STRIDE = 97;
export const RAW_PROVIDER_ERROR_MARKER = 'raw_provider_error_marker';
export const FAKE_PROVIDER_KEYS = {
  anthropic: 'anthropic-valid-key',
  openai: 'openai-valid-key',
  openrouter: 'openrouter-valid-key',
  google: 'gemini-valid-key',
} as const;

export interface WireEntry {
  kind: 'slack' | 'provider';
  method: string;
  url: string;
  body: Record<string, unknown>;
  /**
   * Outcome of the call as the fake answered it: `false` when the response
   * envelope was `{ ok:false }` (the real WebClient throws on these). Left
   * `undefined` for provider calls. `finals()` uses it so a delivery that the
   * fake rejected is NOT counted as a delivered final (a rejected markdown
   * `chat.postMessage` never reaches the channel in real Slack).
   */
  ok?: boolean;
  responseTs?: string;
  at: number;
  /** When the HTTP listener answered a Slack call, or finished a delayed provider reply. */
  respondedAt?: number;
}

/**
 * Internal route outcome. `body` is JSON-encoded; `rawBody` (with `contentType`)
 * is written verbatim, used for the OpenAI SSE stream.
 */
interface RouteResult {
  status: number;
  body?: unknown;
  rawBody?: string;
  contentType?: string;
  headers?: Record<string, string>;
  slackEntry?: WireEntry;
  /** Held before the response is written: a provider that answers slowly. */
  delayMs?: number;
}

/**
 * One "final" answer as seen on the wire. Either a `chat.startStream`(markdown_text)
 * paired with a following `chat.stopStream`, or a final `chat.postMessage`.
 */
export interface FinalOnWire {
  channel: string;
  threadTs: string;
  text: string;
  /** The wireLog index of the call that delivered this final (lane-agnostic). */
  index: number;
}

export interface RepliesPage {
  messages: unknown[];
  next_cursor?: string;
}

export interface FakeSlackBehaviorConfig {
  rejectSetStatus?: boolean;
  rejectStartStream?: boolean;
  failStopStreamOnce?: boolean;
  rejectClosedStream?: boolean;
  /**
   * Make conversations.history AND conversations.replies return `{ ok:false }`
   * so the product's WebClient throws during hydration. Exercises the
   * context-read-failure degradation path (web-client-context.ts try/catch →
   * current-message-only context; the turn still completes). Default false.
   */
  failConversationReads?: boolean;
  /**
   * Fail the FIRST final delivery at BOTH transports: the first chat.startStream
   * and the first markdown chat.postMessage each return `{ ok:false }` (the
   * WebClient throws on both), so deliverFinal fully fails and runTurn throws.
   * Every subsequent delivery succeeds. Exercises the claim-release-on-delivery-
   * failure + Slack-retry path. Default false.
   */
  failFinalDeliveryOnce?: boolean;
  identity?: FakeSlackIdentityConfig;
  repliesPages?: RepliesPage[];
  historyMessages?: unknown[];
  /** Channels served by conversations.list / conversations.info. */
  channels?: FakeSlackChannel[];
  /** Page size for conversations.list cursor pagination (default 100). */
  conversationsListPageSize?: number;
  /** Members served by conversations.members for memory authorization. */
  channelMembers?: Record<string, string[]>;
  /** Workspace directory served by users.list/users.info. */
  workspaceUsers?: FakeSlackUser[];
  /** Explicit user-to-DM mapping returned by conversations.open. */
  directMessages?: Record<string, string>;
  /** Inject a conversations.open failure; null restores normal DM behavior. */
  conversationsOpenError?: string | null;
  /**
   * Force `conversations.join` to answer `{ ok:false, error }` (e.g.
   * `missing_scope` for installs that predate the `channels:join` scope). When
   * unset, a join of a known public channel succeeds and flips its membership.
   */
  conversationsJoinError?: string;
  /** Force semantic reaction APIs to return a Slack platform error. */
  reactionsAddError?: string;
  reactionsRemoveError?: string;
  /** Deterministic confidential bot/OIDC fixture used by the workerd smoke. */
  oauth?: FakeSlackOAuthConfig;
  latencyMs?: number;
}

export interface FakeSlackOAuthConfig {
  appId: string;
  clientId: string;
  clientSecret: string;
  configurationToken: string;
  signingSecret: string;
  botToken: string;
  installerUserId: string;
  privateKeyPem: string;
  publicJwk: JsonWebKey & { kid: string; alg: 'RS256'; use: 'sig' };
}

export interface FakeSlackIdentityConfig {
  appId?: string;
  botUserId?: string;
  teamId?: string;
  teamName?: string;
  displayName?: string;
  realName?: string;
  image512Url?: string;
  image72Url?: string;
}

/** A channel the fake exposes via conversations.list / conversations.info. */
export interface FakeSlackChannel {
  id: string;
  name: string;
  isPrivate?: boolean;
  isMember?: boolean;
  isArchived?: boolean;
  isFrozen?: boolean;
  isShared?: boolean;
  isExternallyShared?: boolean;
  isOrganizationShared?: boolean;
  pendingShared?: string[];
  isIm?: boolean;
  isMpim?: boolean;
  teamId?: string;
  contextTeamId?: string;
}

export interface FakeSlackUser {
  id: string;
  teamId?: string;
  email?: string;
  timezone?: string;
  isBot?: boolean;
  isAppUser?: boolean;
  deleted?: boolean;
  isRestricted?: boolean;
  isUltraRestricted?: boolean;
}

export interface FakeProviderConfig {
  mode: 'ok' | 'http_500';
  replyText?: string;
  /**
   * Hold the openai-completions SSE response open this long BEFORE emitting the
   * reply content, simulating a slow model turn. The stream head + periodic
   * SSE keepalive comments are sent immediately so the connection stays active
   * (an idle stream is reset by workerd/miniflare); only the content is
   * deferred. Used by the cf-smoke slow-turn case to prove a held turn is
   * acknowledged first and still delivers via the DO alarm relay. `0`
   * (default) responds immediately. HTTP transport only.
   */
  delayMs?: number;
  delaySpreadMs?: number;
}

/**
 * The Clef answer the Workers AI smoke stub relays for `@cf/cloudflare/clef`
 * (`scripts/fixtures/cloudflare-ai-binding-smoke.mjs` posts the call to
 * `/ai/run/clef` when `AI_SMOKE_CLEF_URL` names this backend). Each call lands
 * in the wire log as `ai/run`, so the perf harness counts `clefCalls`. The
 * default, `uncertain`, sends every turn down today's path.
 */
export interface FakeClefConfig {
  /** Held before answering; the measured in-network p50 is about 260 ms. */
  delayMs?: number;
  answer?: FakeClefAnswer;
}

export interface FakeSlackBackendConfig {
  slack?: FakeSlackBehaviorConfig;
  provider?: FakeProviderConfig;
  clef?: FakeClefConfig;
}

/** Default 2-page cursor fixture copied from tests/slack-events-route.test.ts. */
export const DEFAULT_REPLIES_PAGES: RepliesPage[] = [
  {
    messages: [
      { user: 'U_ALICE', text: 'root thread topic', ts: '1782770400.000100' },
      // Another app's reply: context keeps it, labeled role=app, so a
      // question asked under an alert can see the alert.
      { user: 'UBOTUSER', bot_id: 'B_OTHER', text: 'bot prior reply', ts: '1782770405.000100' },
      // Human `user` but a non-message subtype: a system event, which
      // context still excludes.
      { user: 'U_JOINER', subtype: 'channel_join', text: 'subtype prior row', ts: '1782770405.000200' },
    ],
    next_cursor: 'cursor_2',
  },
  {
    messages: [
      { user: 'U_BOB', text: 'prior thread detail', ts: '1782770406.000100' },
      { user: 'U_ALICE', text: 'continue from the prior answer', ts: '1782770410.000200' },
    ],
  },
];

/** Default channel/DM history messages (human-authored). */
export const DEFAULT_HISTORY_MESSAGES: unknown[] = [
  { user: 'U_BOB', text: 'recent channel context', ts: '1782770300.000100' },
];

export class FakeSlackBackend {
  readonly wireLog: WireEntry[] = [];

  // Behavior knobs are mutable so the HTTP-transport backend can be
  // reconfigured between offline-verification scenarios via `POST /__config`
  // (the constructor still sets them once for backends used directly, e.g.
  // via `asFetch()` in the fake-slack unit tests).
  private rejectSetStatus: boolean;
  private rejectStartStream: boolean;
  private failStopStreamOnce: boolean;
  private rejectClosedStream: boolean;
  private failConversationReads: boolean;
  private failFinalDeliveryOnce: boolean;
  private identity: Required<FakeSlackIdentityConfig>;
  private providerMode: 'ok' | 'http_500';
  private replyText: string;
  private providerDelayMs: number;
  private providerDelaySpreadMs: number;
  private clef: Required<FakeClefConfig>;
  private heldAgentCalls = 0;
  private channels: FakeSlackChannel[];
  private conversationsListPageSize: number;
  private conversationsJoinError: string | undefined;
  private reactionsAddError: string | undefined;
  private reactionsRemoveError: string | undefined;
  private channelMembers: Record<string, string[]>;
  private workspaceUsers: FakeSlackUser[];
  private directMessages: Record<string, string>;
  private conversationsOpenError: string | undefined;
  private slackLatencyMs: number;
  private userGroups: Array<{
    id: string;
    name: string;
    handle: string;
    description?: string;
    is_disabled: boolean;
    date_update: number;
  }> = [];
  private oauth: FakeSlackOAuthConfig | undefined;
  private repliesPages: RepliesPage[] = [];
  private readonly historyMessages: unknown[];
  private readonly cursorToIndex = new Map<string, number>();

  private tsCounter = 0;
  private stopStreamCalls = 0;
  /** The created app's manifest; it outlives wire-log resets, as the app does. */
  private appManifest: unknown;
  // One-shot latches for `failFinalDeliveryOnce`: the first startStream and the
  // first markdown postMessage each fail once, then recover.
  private finalStreamFailedOnce = false;
  private finalPostFailedOnce = false;
  private servers: Server[] = [];

  constructor(config: FakeSlackBackendConfig = {}, private readonly timestamp?: () => string) {
    const slack = config.slack ?? {};
    this.rejectSetStatus = slack.rejectSetStatus ?? false;
    this.rejectStartStream = slack.rejectStartStream ?? false;
    this.failStopStreamOnce = slack.failStopStreamOnce ?? false;
    this.rejectClosedStream = slack.rejectClosedStream ?? false;
    this.failConversationReads = slack.failConversationReads ?? false;
    this.failFinalDeliveryOnce = slack.failFinalDeliveryOnce ?? false;
    this.identity = {
      appId: slack.identity?.appId ?? 'ADEMO',
      botUserId: slack.identity?.botUserId ?? 'UBOT',
      teamId: slack.identity?.teamId ?? 'TDEMO',
      teamName: slack.identity?.teamName ?? 'Fake Workspace',
      displayName: slack.identity?.displayName ?? 'Chickpea',
      realName: slack.identity?.realName ?? 'Chickpea',
      image512Url: slack.identity?.image512Url ?? 'https://avatars.slack-edge.com/fake/flue_512.png',
      image72Url: slack.identity?.image72Url ?? 'https://avatars.slack-edge.com/fake/flue_72.png',
    };
    this.useRepliesPages(slack.repliesPages ?? DEFAULT_REPLIES_PAGES);
    this.historyMessages = slack.historyMessages ?? DEFAULT_HISTORY_MESSAGES;
    this.channels = slack.channels ?? [];
    this.conversationsListPageSize = slack.conversationsListPageSize ?? 100;
    this.conversationsJoinError = slack.conversationsJoinError;
    this.reactionsAddError = slack.reactionsAddError;
    this.reactionsRemoveError = slack.reactionsRemoveError;
    this.channelMembers = slack.channelMembers ?? {};
    this.workspaceUsers = slack.workspaceUsers ?? [];
    this.directMessages = slack.directMessages ?? {};
    this.conversationsOpenError = slack.conversationsOpenError ?? undefined;
    this.slackLatencyMs = slack.latencyMs ?? 0;
    this.oauth = slack.oauth;
    this.providerMode = config.provider?.mode ?? 'ok';
    this.replyText = config.provider?.replyText ?? STUB_REPLY_MARKER;
    this.providerDelayMs = config.provider?.delayMs ?? 0;
    this.providerDelaySpreadMs = config.provider?.delaySpreadMs ?? 0;
    this.clef = { delayMs: config.clef?.delayMs ?? 0, answer: config.clef?.answer ?? 'uncertain' };
  }

  private useRepliesPages(pages: RepliesPage[]): void {
    this.repliesPages = pages;
    this.cursorToIndex.clear();
    pages.forEach((page, index) => {
      if (page.next_cursor) {
        this.cursorToIndex.set(page.next_cursor, index + 1);
      }
    });
  }

  /** fetch-compatible function that routes into the shared core. */
  asFetch(): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const arrivedAt = Date.now();
      const request = input instanceof Request ? input : new Request(input, init);
      const headers = headersObject(request.headers);
      // A multipart upload (an icon PNG) stays bytes; only text bodies decode.
      const body = isMultipart(headers)
        ? new Uint8Array(await request.clone().arrayBuffer())
        : await request.clone().text();
      const result = this.route(request.url, body, headers, arrivedAt);
      if (result.delayMs) await new Promise((resolve) => setTimeout(resolve, result.delayMs));
      if (result.rawBody !== undefined) {
        return new Response(result.rawBody, {
          status: result.status,
          headers: { 'content-type': result.contentType ?? 'text/plain', ...result.headers },
        });
      }
      return Response.json(result.body, {
        status: result.status,
        ...(result.headers ? { headers: result.headers } : {}),
      });
    }) as typeof fetch;
  }

  /** Serve the SAME core over HTTP (for a future HTTP-transport lane). */
  async listen(port = 0): Promise<{ url: string; close: () => Promise<void> }> {
    const server = createServer((req, res) => {
      const arrivedAt = Date.now();
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        const headers = normalizeNodeHeaders(req.headers);
        const body = isMultipart(headers) ? new Uint8Array(raw) : raw.toString('utf8');
        // Slow-turn path streams its own (delayed) response over `res`.
        if (typeof body === 'string' && this.tryStreamDelayedProvider(req.url ?? '/', body, res, arrivedAt)) {
          return;
        }
        const result = this.route(req.url ?? '/', body, headers, arrivedAt);
        const write = () => {
          if (res.destroyed) return;
          if (result.slackEntry) result.slackEntry.respondedAt = Date.now();
          if (result.rawBody !== undefined) {
            res.writeHead(result.status, {
              'content-type': result.contentType ?? 'text/plain',
              ...result.headers,
            });
            res.end(result.rawBody);
          } else {
            res.writeHead(result.status, { 'content-type': 'application/json', ...result.headers });
            res.end(JSON.stringify(result.body));
          }
        };
        if (result.slackEntry && this.slackLatencyMs > 0) {
          setTimeout(write, this.slackLatencyMs);
        } else if (result.delayMs) {
          setTimeout(write, result.delayMs);
        } else {
          write();
        }
      });
    });
    this.servers.push(server);

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        reject(err);
      };
      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', onError);
        resolve();
      });
    });
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}`;
    return {
      url,
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    };
  }

  /** Close any HTTP servers started via listen(). */
  async close(): Promise<void> {
    await Promise.all(
      this.servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
    this.servers = [];
  }

  /**
   * Resolve once no new wire entries have landed for `idleMs` (cap `capMs`).
   * Lets floating async turn handlers drain before assertions run.
   */
  async quiesce(idleMs = 150, capMs = 5000): Promise<void> {
    const startedAt = Date.now();
    let lastLength = this.wireLog.length;
    let lastChangeAt = Date.now();

    while (Date.now() - startedAt < capMs) {
      await delay(25);
      if (this.wireLog.length !== lastLength) {
        lastLength = this.wireLog.length;
        lastChangeAt = Date.now();
      } else if (Date.now() - lastChangeAt >= idleMs) {
        return;
      }
    }
  }

  callsOfMethod(method: string): WireEntry[] {
    return this.wireLog.filter((entry) => entry.method === method);
  }

  statusCalls(): WireEntry[] {
    return this.callsOfMethod('assistant.threads.setStatus');
  }

  providerCalls(): WireEntry[] {
    return this.wireLog.filter((entry) => entry.kind === 'provider');
  }

  /** Progress placeholder posts (plain-text `chat.postMessage`, i.e. no markdown blocks). */
  progressPosts(): WireEntry[] {
    return this.callsOfMethod('chat.postMessage').filter((entry) => !isMarkdownPost(entry.body));
  }

  /**
   * The finals delivered on the wire. A stream final is a `chat.startStream`
   * carrying `markdown_text` paired with a subsequent `chat.stopStream`; a
   * post final is a markdown `chat.postMessage`. Progress posts are excluded.
   */
  finals(): FinalOnWire[] {
    const finals: FinalOnWire[] = [];
    const pendingStreams = new Map<string, {
      channel: string;
      threadTs: string;
      text: string;
      index: number;
    }>();

    this.wireLog.forEach((entry, index) => {
      if (entry.kind !== 'slack') {
        return;
      }
      if (
        entry.method === 'chat.startStream' &&
        entry.ok !== false && entry.responseTs
      ) {
        pendingStreams.set(entry.responseTs, {
          channel: String(entry.body.channel ?? ''),
          threadTs: String(entry.body.thread_ts ?? ''),
          text: streamText(entry.body),
          index,
        });
      } else if (entry.method === 'chat.appendStream' && entry.ok !== false) {
        const stream = pendingStreams.get(String(entry.body.ts ?? ''));
        if (stream) stream.text += streamText(entry.body);
      } else if (entry.method === 'chat.stopStream') {
        // Deliberately NOT gated on `entry.ok`: S18 fails the first
        // chat.stopStream call ({ ok:false, error:'timeout' }) and still
        // expects that stream counted as one delivered final (the markdown
        // content already reached the channel via startStream; a stopStream
        // failure is a finalization-signal hiccup, not a lost delivery).
        // Filtering this branch on `ok` would make S18 see zero finals.
        const ts = String(entry.body.ts ?? '');
        const stream = pendingStreams.get(ts);
        if (stream) {
          stream.text += streamText(entry.body);
          finals.push({
            channel: stream.channel,
            threadTs: stream.threadTs,
            text: stream.text,
            index: stream.index,
          });
          pendingStreams.delete(ts);
        }
      } else if (
        entry.method === 'chat.postMessage' &&
        entry.ok !== false &&
        isMarkdownPost(entry.body)
      ) {
        finals.push({
          channel: String(entry.body.channel ?? ''),
          threadTs: String(entry.body.thread_ts ?? ''),
          text: postText(entry.body),
          index,
        });
      }
    });

    return finals;
  }

  /**
   * Reconfigure behavior knobs at runtime (HTTP-transport lanes reuse one
   * backend across scenarios). Merges the same shape as the constructor config.
   */
  configure(config: FakeSlackBackendConfig): void {
    if (config.slack) {
      if (config.slack.rejectSetStatus !== undefined) {
        this.rejectSetStatus = config.slack.rejectSetStatus;
      }
      if (config.slack.rejectStartStream !== undefined) {
        this.rejectStartStream = config.slack.rejectStartStream;
      }
      if (config.slack.failStopStreamOnce !== undefined) {
        this.failStopStreamOnce = config.slack.failStopStreamOnce;
      }
      if (config.slack.rejectClosedStream !== undefined) {
        this.rejectClosedStream = config.slack.rejectClosedStream;
      }
      if (config.slack.failConversationReads !== undefined) {
        this.failConversationReads = config.slack.failConversationReads;
      }
      if (config.slack.failFinalDeliveryOnce !== undefined) {
        this.failFinalDeliveryOnce = config.slack.failFinalDeliveryOnce;
      }
      if (config.slack.identity !== undefined) {
        this.identity = { ...this.identity, ...config.slack.identity };
      }
      if (config.slack.channels !== undefined) {
        this.channels = config.slack.channels;
      }
      if (config.slack.repliesPages !== undefined) {
        this.useRepliesPages(config.slack.repliesPages);
      }
      if (config.slack.conversationsListPageSize !== undefined) {
        this.conversationsListPageSize = config.slack.conversationsListPageSize;
      }
      if (config.slack.conversationsJoinError !== undefined) {
        this.conversationsJoinError = config.slack.conversationsJoinError;
      }
      if (config.slack.reactionsAddError !== undefined) {
        this.reactionsAddError = config.slack.reactionsAddError;
      }
      if (config.slack.reactionsRemoveError !== undefined) {
        this.reactionsRemoveError = config.slack.reactionsRemoveError;
      }
      if (config.slack.channelMembers !== undefined) {
        this.channelMembers = config.slack.channelMembers;
      }
      if (config.slack.workspaceUsers !== undefined) {
        this.workspaceUsers = config.slack.workspaceUsers;
      }
      if (config.slack.directMessages !== undefined) {
        this.directMessages = config.slack.directMessages;
      }
      if (config.slack.conversationsOpenError !== undefined) {
        this.conversationsOpenError = config.slack.conversationsOpenError ?? undefined;
      }
      if (config.slack.oauth !== undefined) {
        this.oauth = config.slack.oauth;
      }
      if (config.slack.latencyMs !== undefined) {
        this.slackLatencyMs = config.slack.latencyMs;
      }
    }
    if (config.provider) {
      if (config.provider.mode !== undefined) {
        this.providerMode = config.provider.mode;
      }
      if (config.provider.replyText !== undefined) {
        this.replyText = config.provider.replyText;
      }
      if (config.provider.delayMs !== undefined) {
        this.providerDelayMs = config.provider.delayMs;
      }
      if (config.provider.delaySpreadMs !== undefined) {
        this.providerDelaySpreadMs = config.provider.delaySpreadMs;
      }
    }
    if (config.clef) {
      if (config.clef.delayMs !== undefined) this.clef.delayMs = config.clef.delayMs;
      if (config.clef.answer !== undefined) this.clef.answer = config.clef.answer;
    }
  }

  /** Clear the wire log and per-turn counters (keeps behavior config). */
  reset(): void {
    this.wireLog.length = 0;
    // Slack message timestamps remain unique for the lifetime of a workspace.
    // Reusing them after a log reset makes restart tests manufacture a delivery
    // coordinate collision that the real Slack API cannot produce.
    this.stopStreamCalls = 0;
    this.finalStreamFailedOnce = false;
    this.finalPostFailedOnce = false;
  }

  /** `rawBody` is text, or the bytes of a multipart upload. */
  private route(
    url: string,
    rawBody: string | Uint8Array,
    headers: Record<string, string> = {},
    arrivedAt = Date.now(),
  ): RouteResult {
    const pathname = url.startsWith('http') ? new URL(url).pathname : (url.split('?')[0] ?? url);

    // Control surface (never recorded to the wire log): reconfigure or reset the
    // backend between HTTP-transport scenarios.
    if (pathname === '/__config') {
      this.configure(wireBody(rawBody, headers) as FakeSlackBackendConfig);
      return { status: 200, body: { ok: true } };
    }
    if (pathname === '/__reset') {
      this.reset();
      return { status: 200, body: { ok: true } };
    }

    const apiIndex = pathname.indexOf('/api/');
    const isSlack = apiIndex >= 0;
    // OpenAI-completions surface for the Flue `local-stub` and
    // `cloudflare-workers-ai` providers. The official OpenAI SDK posts to
    // `<base>/chat/completions` and streams SSE.
    const isOpenAiCompletions = !isSlack && pathname.endsWith('/chat/completions');
    // OpenAI Responses surface used by current catalog-backed OpenAI models.
    const isOpenAiResponses = !isSlack && pathname.endsWith('/responses');
    // Anthropic-messages surface. The official Anthropic SDK
    // posts to `<base>/v1/messages` and pi-ai parses the SSE event stream.
    const isAnthropicMessages = !isSlack && pathname.endsWith('/v1/messages');
    // Gemini surface: `@google/genai` posts to `<base>/models/<id>:streamGenerateContent?alt=sse`.
    const isGeminiStream = !isSlack && pathname.endsWith(':streamGenerateContent');
    let method: string;
    if (isSlack) {
      method = pathname.slice(apiIndex + '/api/'.length);
    } else if (isOpenAiCompletions) {
      method = 'chat/completions';
    } else if (isOpenAiResponses) {
      method = 'responses';
    } else if (isAnthropicMessages) {
      method = 'messages';
    } else if (isGeminiStream) {
      method = 'streamGenerateContent';
    } else if (pathname === '/ai/run/clef') {
      method = 'ai/run';
    } else if (this.isProviderModelsPath(pathname)) {
      method = 'models';
    } else if (this.isOpenRouterAuthPath(pathname)) {
      method = 'auth/key';
    } else {
      method = 'provider.run';
    }
    const body = wireBody(rawBody, headers);

    const entry: WireEntry = { kind: isSlack ? 'slack' : 'provider', method, url, body, at: arrivedAt };
    this.wireLog.push(entry);

    if (!isSlack) {
      if (method === 'ai/run') return this.clefResponse();
      const providerAdmin = this.providerAdminResponse(pathname, headers);
      if (providerAdmin) {
        return providerAdmin;
      }
      if (isOpenAiCompletions) {
        return this.openAiCompletionsResponse(body);
      }
      if (isOpenAiResponses) {
        return this.openAiResponsesResponse();
      }
      if (isAnthropicMessages) {
        return this.anthropicMessagesResponse();
      }
      if (isGeminiStream) {
        return this.geminiStreamResponse(headers);
      }
      return this.providerResponse();
    }
    const slackBody = this.slackResponse(method, body, headers);
    // Record the outcome so `finals()` can tell a delivered final from one the
    // fake rejected (a rejected `{ ok:false }` makes the real WebClient throw).
    entry.ok = slackBody.ok !== false;
    if (typeof slackBody.ts === 'string') entry.responseTs = slackBody.ts;
    entry.respondedAt = Date.now();
    return {
      status: 200,
      body: slackBody,
      slackEntry: entry,
      ...(method === 'auth.test'
        ? { headers: { 'x-oauth-scopes': REQUIRED_SLACK_BOT_SCOPES.join(',') } }
        : {}),
    };
  }

  private providerAdminResponse(
    pathname: string,
    headers: Record<string, string>,
  ): RouteResult | null {
    if (pathname === '/v1/models') {
      return this.anthropicModelsResponse(headers);
    }
    if (pathname === '/openai/v1/models') {
      return this.openAiModelsResponse(headers);
    }
    if (pathname === '/openrouter/auth/key') {
      return this.openRouterAuthResponse(headers);
    }
    if (pathname === '/openrouter/models') {
      return this.openRouterModelsResponse();
    }
    if (pathname === '/gemini/v1beta/models') {
      return this.geminiModelsResponse(headers);
    }
    if (pathname.endsWith('/ai/models/search')) {
      return {
        status: 200,
        body: {
          result: [
            { id: '11111111-1111-4111-8111-111111111111', name: '@cf/moonshotai/kimi-k2.6' },
            { id: '22222222-2222-4222-8222-222222222222', name: '@cf/zai-org/glm-5.2' },
          ],
        },
      };
    }
    return null;
  }

  private isProviderModelsPath(pathname: string): boolean {
    return (
      pathname === '/v1/models' ||
      pathname === '/openai/v1/models' ||
      pathname === '/openrouter/models' ||
      pathname === '/gemini/v1beta/models' ||
      pathname.endsWith('/ai/models/search')
    );
  }

  private isOpenRouterAuthPath(pathname: string): boolean {
    return pathname === '/openrouter/auth/key';
  }

  private anthropicModelsResponse(headers: Record<string, string>): RouteResult {
    if (
      headers['x-api-key'] !== FAKE_PROVIDER_KEYS.anthropic ||
      headers['anthropic-version'] !== '2023-06-01'
    ) {
      return {
        status: 401,
        body: {
          type: 'error',
          error: { type: 'authentication_error', message: 'invalid x-api-key' },
        },
      };
    }
    return {
      status: 200,
      body: {
        data: [
          { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' },
          { id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5' },
        ],
      },
    };
  }

  private openAiModelsResponse(headers: Record<string, string>): RouteResult {
    if (bearer(headers) !== FAKE_PROVIDER_KEYS.openai) {
      return {
        status: 401,
        body: {
          error: {
            message: 'Incorrect API key provided',
            type: 'invalid_request_error',
            code: 'invalid_api_key',
          },
        },
      };
    }
    return {
      status: 200,
      body: {
        object: 'list',
        data: [
          { id: 'gpt-4.1', object: 'model', owned_by: 'openai' },
          { id: 'text-embedding-3-large', object: 'model', owned_by: 'openai' },
          { id: 'gpt-4.1-mini', object: 'model', owned_by: 'openai' },
          { id: 'whisper-1', object: 'model', owned_by: 'openai' },
        ],
      },
    };
  }

  private geminiModelsResponse(headers: Record<string, string>): RouteResult {
    if (headers['x-goog-api-key'] !== FAKE_PROVIDER_KEYS.google) {
      return {
        status: 400,
        body: { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } },
      };
    }
    return {
      status: 200,
      body: { models: [{ name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash' }] },
    };
  }

  private geminiStreamResponse(headers: Record<string, string>): RouteResult {
    if (headers['x-goog-api-key'] !== FAKE_PROVIDER_KEYS.google) {
      return { status: 400, body: { error: { code: 400, message: 'API key not valid.', status: 'INVALID_ARGUMENT' } } };
    }
    const chunk = {
      candidates: [{ content: { role: 'model', parts: [{ text: this.replyText }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    };
    return { status: 200, contentType: 'text/event-stream', rawBody: `data: ${JSON.stringify(chunk)}\n\n` };
  }

  private openRouterAuthResponse(headers: Record<string, string>): RouteResult {
    if (bearer(headers) !== FAKE_PROVIDER_KEYS.openrouter) {
      return { status: 401, body: { error: { message: 'invalid OpenRouter key' } } };
    }
    return { status: 200, body: { data: { label: 'fake-openrouter-key', usage: 0 } } };
  }

  private openRouterModelsResponse(): RouteResult {
    return {
      status: 200,
      body: {
        data: [
          {
            id: 'anthropic/claude-sonnet-4',
            name: 'Claude Sonnet 4',
            context_length: 200000,
            pricing: { prompt: '0.000003', completion: '0.000015' },
          },
          {
            id: 'meta-llama/llama-3.3-70b-instruct',
            name: 'Llama 3.3 70B Instruct',
            context_length: 131072,
            pricing: { prompt: '0.00000013', completion: '0.0000004' },
          },
        ],
      },
    };
  }

  private slackResponse(
    method: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Record<string, unknown> {
    switch (method) {
      case 'apps.manifest.export':
      case 'apps.manifest.update': {
        // Only the app this configuration token created, holding the manifest
        // Slack last accepted for it.
        if (!this.oauth || bearer(headers) !== this.oauth.configurationToken) return { ok: false, error: 'invalid_auth' };
        if (body.app_id !== this.oauth.appId || !this.appManifest) return { ok: false, error: 'invalid_app_id' };
        if (method === 'apps.manifest.export') return { ok: true, manifest: this.appManifest };
        if (!body.manifest || typeof body.manifest !== 'object') return { ok: false, error: 'invalid_manifest' };
        const refusedUpdate = slackManifestRefusal(body.manifest);
        if (refusedUpdate) return refusedUpdate;
        this.appManifest = body.manifest;
        return { ok: true, app_id: this.oauth.appId };
      }
      case 'apps.manifest.create': {
        if (!this.oauth || bearer(headers) !== this.oauth.configurationToken) return { ok: false, error: 'invalid_auth' };
        const refusedCreate = slackManifestRefusal(body.manifest);
        if (refusedCreate) return refusedCreate;
        this.appManifest = body.manifest;
        return {
          ok: true,
          app_id: this.oauth.appId,
          credentials: {
            client_id: this.oauth.clientId,
            client_secret: this.oauth.clientSecret,
            signing_secret: this.oauth.signingSecret,
          },
        };
      }
      case 'apps.icon.set': {
        // Only an app this configuration token created.
        if (!this.oauth || bearer(headers) !== this.oauth.configurationToken) return { ok: false, error: 'invalid_auth' };
        if (body.app_id !== this.oauth.appId) return { ok: false, error: 'invalid_app_id' };
        // Exactly one file part: a PNG named `file` (a repeated name reads as
        // a list), and no `url` alternative.
        const fileParts = Object.keys(body).filter((key) => key.endsWith('_sha256'));
        return fileParts.length === 1 && typeof body.file_sha256 === 'string' &&
            body.file_type === 'image/png' && body.url === undefined
          ? { ok: true }
          : { ok: false, error: 'missing_arguments' };
      }
      case 'oauth.v2.access':
        // Slack returns a browser, and exchanges its code, only for a
        // redirect at or below a Redirect URL the app registered.
        if (this.appManifest && typeof body.redirect_uri === 'string' &&
            !registersRedirect(this.appManifest, body.redirect_uri)) return { ok: false, error: 'bad_redirect_uri' };
        return this.oauth && body.client_id === this.oauth.clientId &&
            body.client_secret === this.oauth.clientSecret
          ? {
              ok: true,
              access_token: this.oauth.botToken,
              token_type: 'bot',
              scope: REQUIRED_SLACK_BOT_SCOPES.join(','),
              bot_user_id: this.identity.botUserId,
              app_id: this.oauth.appId,
              team: { id: this.identity.teamId, name: this.identity.teamName },
              authed_user: { id: this.oauth.installerUserId },
            }
          : { ok: false, error: 'invalid_client_id' };
      case 'openid.connect.keys':
        return this.oauth ? { keys: [this.oauth.publicJwk] } : { keys: [] };
      case 'openid.connect.token':
        return this.fakeOidcToken(body);
      case 'openid.connect.userInfo':
        return this.oauth && bearer(headers) === 'xoxp-fake-oidc-access'
          ? {
              ok: true,
              sub: this.oauth.installerUserId,
              name: 'Smoke Owner',
              'https://slack.com/team_id': this.identity.teamId,
              'https://slack.com/user_id': this.oauth.installerUserId,
            }
          : { ok: false, error: 'invalid_auth' };
      case 'assistant.threads.setStatus': {
        if (this.rejectSetStatus) {
          return { ok: false, error: 'missing_scope' };
        }
        // Real Slack rejects a loading_messages entry of 51+ characters; mirror
        // that so an over-long status is caught by the parity suite, not only in
        // production (where the rejection trips the presenter's status latch).
        const loadingMessages = Array.isArray(body.loading_messages) ? body.loading_messages : [];
        if (loadingMessages.some((message) => typeof message === 'string' && message.length > 50)) {
          return { ok: false, error: 'invalid_arguments' };
        }
        return { ok: true };
      }
      case 'assistant.threads.setTitle':
        return { ok: true };
      case 'chat.postMessage':
        // Fail only the FIRST markdown (final) post under failFinalDeliveryOnce;
        // plain progress posts and later finals go through.
        if (this.failFinalDeliveryOnce && isMarkdownPost(body) && !this.finalPostFailedOnce) {
          this.finalPostFailedOnce = true;
          return { ok: false, error: 'internal_error' };
        }
        return { ok: true, channel: body.channel, ts: this.nextTs() };
      case 'chat.update':
        return { ok: true, channel: body.channel, ts: body.ts };
      case 'reactions.add':
        return this.reactionsAddError
          ? { ok: false, error: this.reactionsAddError }
          : { ok: true };
      case 'reactions.remove':
        return this.reactionsRemoveError
          ? { ok: false, error: this.reactionsRemoveError }
          : { ok: true };
      case 'reactions.get':
        return this.reactionTargetResponse(body);
      case 'chat.startStream':
        if (this.rejectStartStream) {
          return { ok: false, error: 'missing_scope' };
        }
        if (this.failFinalDeliveryOnce && !this.finalStreamFailedOnce) {
          this.finalStreamFailedOnce = true;
          return { ok: false, error: 'internal_error' };
        }
        return { ok: true, channel: body.channel, ts: this.nextTs() };
      case 'chat.appendStream':
        return { ok: true, channel: body.channel, ts: body.ts };
      case 'chat.stopStream':
        if (this.rejectClosedStream && this.wireLog.some((entry) => entry.method === method && entry.ok &&
            entry.body.channel === body.channel && entry.body.ts === body.ts)) {
          return { ok: false, error: 'message_not_in_streaming_state' };
        }
        if (this.failStopStreamOnce && this.stopStreamCalls === 0) {
          this.stopStreamCalls += 1;
          return { ok: false, error: 'timeout' };
        }
        this.stopStreamCalls += 1;
        return { ok: true };
      case 'conversations.replies':
        return this.failConversationReads
          ? { ok: false, error: 'internal_error' }
          : this.repliesResponse(body);
      case 'conversations.history':
        return this.failConversationReads
          ? { ok: false, error: 'internal_error' }
          : { ok: true, messages: this.historyMessages };
      case 'auth.test':
        return {
          ok: true,
          user_id: this.identity.botUserId,
          bot_id: 'B_FAKE',
          app_id: this.identity.appId,
          team_id: this.identity.teamId,
          team: this.identity.teamName,
        };
      case 'conversations.list':
        return this.conversationsListResponse(body);
      case 'conversations.open': {
        if (this.conversationsOpenError) return { ok: false, error: this.conversationsOpenError };
        const user = String(body.users ?? '');
        const id = this.directMessages[user];
        return id
          ? { ok: true, channel: { id, is_im: true, user } }
          : { ok: false, error: 'channel_not_found' };
      }
      case 'conversations.info': {
        const channelId = String(body.channel ?? '');
        const found = this.channels.find((channel) => channel.id === channelId);
        return found
          ? { ok: true, channel: channelPayload(found) }
          : { ok: false, error: 'channel_not_found' };
      }
      case 'conversations.members': {
        const channelId = String(body.channel ?? '');
        const found = this.channels.find((channel) => channel.id === channelId);
        if (!found) return { ok: false, error: 'channel_not_found' };
        return {
          ok: true,
          members: this.channelMembers[channelId] ?? [],
          response_metadata: { next_cursor: '' },
        };
      }
      case 'conversations.join': {
        // A configured error (e.g. missing_scope on installs predating the
        // channels:join scope) short-circuits without joining.
        if (this.conversationsJoinError) {
          return { ok: false, error: this.conversationsJoinError };
        }
        const channelId = String(body.channel ?? '');
        const found = this.channels.find((channel) => channel.id === channelId);
        if (!found) {
          return { ok: false, error: 'channel_not_found' };
        }
        // Slack forbids self-joining a private channel.
        if (found.isPrivate) {
          return { ok: false, error: 'method_not_supported_for_channel_type' };
        }
        // Mutate the fixture so a follow-up conversations.info reports membership.
        found.isMember = true;
        return { ok: true, channel: channelPayload(found) };
      }
      case 'usergroups.list': {
        const includeDisabled = body.include_disabled === true || body.include_disabled === 'true';
        return {
          ok: true,
          usergroups: this.userGroups.filter((group) => includeDisabled || !group.is_disabled),
        };
      }
      case 'usergroups.create': {
        const handle = String(body.handle ?? '');
        if (!handle || this.userGroups.some((group) => group.handle === handle)) {
          return { ok: false, error: handle ? 'handle_already_exists' : 'invalid_arguments' };
        }
        const group = {
          id: `SFAKE${this.userGroups.length + 1}`,
          name: String(body.name ?? handle),
          handle,
          ...(body.description ? { description: String(body.description) } : {}),
          is_disabled: false,
          date_update: Math.floor(Date.now() / 1000),
        };
        this.userGroups.push(group);
        return { ok: true, usergroup: group };
      }
      case 'usergroups.update': {
        const group = this.userGroups.find((candidate) => candidate.id === String(body.usergroup ?? ''));
        if (!group) return { ok: false, error: 'no_such_subteam' };
        if (body.name !== undefined) group.name = String(body.name);
        if (body.handle !== undefined) group.handle = String(body.handle);
        if (body.description !== undefined) group.description = String(body.description);
        group.date_update = Math.floor(Date.now() / 1000);
        return { ok: true, usergroup: group };
      }
      case 'usergroups.disable':
      case 'usergroups.enable': {
        const group = this.userGroups.find((candidate) => candidate.id === String(body.usergroup ?? ''));
        if (!group) return { ok: false, error: 'no_such_subteam' };
        group.is_disabled = method === 'usergroups.disable';
        group.date_update = Math.floor(Date.now() / 1000);
        return { ok: true, usergroup: group };
      }
      case 'users.info': {
        const requested = String(body.user ?? '');
        const configured = this.workspaceUsers.find((user) => user.id === requested);
        return {
          ok: true,
          user: {
            id: requested,
            team_id: configured?.teamId,
            tz: configured?.timezone,
            is_bot: configured?.isBot ?? false,
            is_app_user: configured?.isAppUser ?? false,
            deleted: configured?.deleted ?? false,
            is_restricted: configured?.isRestricted ?? false,
            is_ultra_restricted: configured?.isUltraRestricted ?? false,
            name: this.identity.displayName,
            profile: {
              display_name: this.identity.displayName,
              real_name: this.identity.realName,
              email: configured?.email,
              image_512: this.identity.image512Url,
              image_72: this.identity.image72Url,
            },
          },
        };
      }
      case 'users.list':
        return {
          ok: true,
          members: this.workspaceUsers.map((user) => ({
            id: user.id,
            team_id: user.teamId,
            is_bot: user.isBot ?? false,
            is_app_user: user.isAppUser ?? false,
            deleted: user.deleted ?? false,
            is_restricted: user.isRestricted ?? false,
            is_ultra_restricted: user.isUltraRestricted ?? false,
            profile: { email: user.email },
          })),
          response_metadata: { next_cursor: '' },
        };
      default:
        return { ok: true };
    }
  }

  private fakeOidcToken(body: Record<string, unknown>): Record<string, unknown> {
    if (!this.oauth || body.client_id !== this.oauth.clientId ||
        body.client_secret !== this.oauth.clientSecret || typeof body.code !== 'string' ||
        !body.code.startsWith('oidc.')) {
      return { ok: false, error: 'invalid_code' };
    }
    const nonce = body.code.slice('oidc.'.length);
    if (!/^[A-Za-z0-9_-]{32,512}$/.test(nonce)) return { ok: false, error: 'invalid_code' };
    const accessToken = 'xoxp-fake-oidc-access';
    const now = Math.floor(Date.now() / 1_000);
    const header = base64urlJson({ alg: 'RS256', kid: this.oauth.publicJwk.kid, typ: 'JWT' });
    const payload = base64urlJson({
      iss: 'https://slack.com',
      aud: this.oauth.clientId,
      sub: this.oauth.installerUserId,
      iat: now,
      exp: now + 600,
      nonce,
      at_hash: createHash('sha256').update(accessToken).digest().subarray(0, 16).toString('base64url'),
      'https://slack.com/team_id': this.identity.teamId,
      'https://slack.com/user_id': this.oauth.installerUserId,
    });
    const signingInput = `${header}.${payload}`;
    const signature = signBytes('RSA-SHA256', Buffer.from(signingInput), this.oauth.privateKeyPem)
      .toString('base64url');
    return {
      ok: true,
      access_token: accessToken,
      token_type: 'Bearer',
      id_token: `${signingInput}.${signature}`,
    };
  }

  private reactionTargetResponse(body: Record<string, unknown>): Record<string, unknown> {
    const timestamp = String(body.timestamp ?? '');
    const root = this.repliesPages[0]?.messages.find(isUnknownRecord);
    const rootTs = typeof root?.ts === 'string' ? root.ts : undefined;
    for (const page of this.repliesPages) {
      const messages = page.messages.filter(isUnknownRecord);
      const message = messages.find((candidate) => candidate.ts === timestamp);
      if (message) {
        return {
          ok: true,
          type: 'message',
          channel: body.channel,
          message: {
            ...message,
            ...(rootTs && timestamp !== rootTs ? { thread_ts: rootTs } : {}),
          },
        };
      }
    }
    const history = this.historyMessages.filter(isUnknownRecord);
    const message = history.find((candidate) => candidate.ts === timestamp);
    return message
      ? { ok: true, type: 'message', channel: body.channel, message }
      : { ok: false, error: 'message_not_found' };
  }

  // Cursor-paginated conversations.list over the configured channel fixture.
  // The cursor is simply the next offset encoded as a string — enough to drive
  // the proxy's multi-page merge deterministically.
  private conversationsListResponse(body: Record<string, unknown>): Record<string, unknown> {
    const pageSize = this.conversationsListPageSize;
    const cursor = body.cursor ? Number(body.cursor) : 0;
    const start = Number.isFinite(cursor) && cursor > 0 ? cursor : 0;
    const slice = this.channels.slice(start, start + pageSize);
    const nextIndex = start + pageSize;
    const hasMore = nextIndex < this.channels.length;
    return {
      ok: true,
      channels: slice.map(channelPayload),
      response_metadata: hasMore ? { next_cursor: String(nextIndex) } : {},
    };
  }

  private repliesResponse(body: Record<string, unknown>): Record<string, unknown> {
    const cursor = body.cursor ? String(body.cursor) : undefined;
    const index = cursor ? (this.cursorToIndex.get(cursor) ?? 0) : 0;
    const page = this.repliesPages[index] ?? { messages: [] };
    return {
      ok: true,
      messages: page.messages,
      ...(page.next_cursor ? { response_metadata: { next_cursor: page.next_cursor } } : {}),
    };
  }

  /** Clef's wire answer, or HTTP 500 for `error`, after `clef.delayMs`. */
  private clefResponse(): RouteResult {
    const delayMs = this.clef.delayMs;
    if (this.clef.answer === 'error') {
      return {
        status: 500,
        body: { success: false, errors: [{ message: 'Clef unavailable', code: 500 }] },
        delayMs,
      };
    }
    return { status: 200, body: fakeClefAnswer(this.clef.answer), delayMs };
  }

  private providerResponse(): RouteResult {
    if (this.providerMode === 'http_500') {
      return {
        status: 500,
        body: {
          success: false,
          errors: [{ message: `${RAW_PROVIDER_ERROR_MARKER} upstream failure`, code: 500 }],
          result: { response: RAW_PROVIDER_ERROR_MARKER },
        },
      };
    }
    return {
      status: 200,
      body: { success: true, result: { response: this.replyText } },
    };
  }

  /**
   * OpenAI chat-completions streaming response. The Flue `local-stub` and
   * `cloudflare-workers-ai` providers use the official OpenAI SDK with
   * `stream: true`, so the reply is delivered as `text/event-stream` chunks
   * terminated by `data: [DONE]`.
   */
  private openAiCompletionsResponse(body?: Record<string, unknown>): RouteResult {
    if (this.providerMode === 'http_500') {
      return {
        status: 500,
        contentType: 'application/json',
        rawBody: JSON.stringify({
          error: {
            message: `${RAW_PROVIDER_ERROR_MARKER} upstream failure`,
            type: 'server_error',
            code: 500,
          },
        }),
      };
    }

    return this.openAiTextStream(interactionClassifierReply(body) ?? this.replyText);
  }

  /** OpenAI SSE stream carrying a single assistant text block. */
  private openAiTextStream(text: string): RouteResult {
    return { status: 200, contentType: 'text/event-stream', rawBody: openAiTextStreamBody(text) };
  }

  /** OpenAI Responses SSE stream with one assistant text item and final usage. */
  private openAiResponsesResponse(): RouteResult {
    if (this.providerMode === 'http_500') {
      return {
        status: 500,
        contentType: 'application/json',
        rawBody: JSON.stringify({
          error: {
            message: `${RAW_PROVIDER_ERROR_MARKER} upstream failure`,
            type: 'server_error',
            code: 'server_error',
          },
        }),
      };
    }

    return {
      status: 200,
      contentType: 'text/event-stream',
      rawBody: openAiResponsesStreamBody(this.replyText),
    };
  }

  /**
   * Anthropic-messages streaming response. pi-ai's anthropic
   * client posts to `<base>/v1/messages` and parses the SSE event stream
   * (`message_start` → `content_block_*` → `message_delta` → `message_stop`).
   * Text-only; the tool loop runs through the openai-completions surface.
   */
  private anthropicMessagesResponse(): RouteResult {
    if (this.providerMode === 'http_500') {
      return {
        status: 500,
        contentType: 'application/json',
        rawBody: JSON.stringify({
          type: 'error',
          error: { type: 'api_error', message: `${RAW_PROVIDER_ERROR_MARKER} upstream failure` },
        }),
      };
    }

    const events: Array<[string, Record<string, unknown>]> = [
      [
        'message_start',
        {
          type: 'message_start',
          message: {
            id: 'msg_stub',
            type: 'message',
            role: 'assistant',
            model: 'anthropic-stub',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        },
      ],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
      [
        'content_block_delta',
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: this.replyText } },
      ],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      [
        'message_delta',
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      ],
      ['message_stop', { type: 'message_stop' }],
    ];
    const rawBody = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
    return { status: 200, contentType: 'text/event-stream', rawBody };
  }

  /**
   * Slow openai-completions turn: hold the SSE response open for
   * `providerDelayMs` before emitting the reply content, keeping the connection
   * alive with immediate + periodic keepalive comments so workerd/miniflare
   * does not reset an idle stream. Returns true if it took over the response.
   */
  private tryStreamDelayedProvider(
    url: string,
    bodyString: string,
    res: ServerResponse,
    arrivedAt: number,
  ): boolean {
    const pathname = url.startsWith('http') ? new URL(url).pathname : (url.split('?')[0] ?? url);
    if (!pathname.endsWith('/chat/completions')) return false;
    if (this.providerMode !== 'ok' || this.providerDelayMs <= 0) return false;
    const body = decodeWireBody(bodyString);

    const entry: WireEntry = { kind: 'provider', method: 'chat/completions', url, body, at: arrivedAt };
    this.wireLog.push(entry);
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(': keepalive\n\n');
    const keepalive = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 2000);
    const classifierReply = interactionClassifierReply(body);
    const content = openAiTextStreamBody(classifierReply ?? this.replyText);
    setTimeout(() => {
      clearInterval(keepalive);
      if (res.writableEnded) return;
      res.write(content);
      res.end();
      entry.respondedAt = Date.now();
    }, this.heldDelayMs(classifierReply !== null));
    return true;
  }

  private heldDelayMs(classifier: boolean): number {
    const spread = this.providerDelaySpreadMs;
    if (spread <= 0) return this.providerDelayMs;
    const position = classifier ? this.heldAgentCalls : this.heldAgentCalls++;
    const step = ((position * SPREAD_STRIDE) % spread) - Math.floor(spread / 2);
    return Math.max(0, this.providerDelayMs + (classifier ? -step : step));
  }

  private nextTs(): string {
    if (this.timestamp) return this.timestamp();
    this.tsCounter += 1;
    return `1990000000.${String(this.tsCounter).padStart(6, '0')}`;
  }
}

/** The OpenAI SSE body (content chunks + [DONE]) for a single text reply. */
function openAiTextStreamBody(text: string): string {
  const base = { id: 'chatcmpl-parity', object: 'chat.completion.chunk', created: 0, model: 'parity-stub' };
  const chunks: Record<string, unknown>[] = [
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { ...base, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ];
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`;
}

function openAiResponsesStreamBody(text: string): string {
  const item = {
    id: 'msg_parity',
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  const events: Record<string, unknown>[] = [
    {
      type: 'response.created',
      response: { id: 'resp_parity', status: 'in_progress', output: [], usage: null },
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, status: 'in_progress', content: [] },
    },
    {
      type: 'response.content_part.added',
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    },
    {
      type: 'response.output_text.delta',
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      delta: text,
    },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id: 'resp_parity',
        status: 'completed',
        output: [item],
        usage: {
          input_tokens: 1,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 1,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 2,
        },
      },
    },
  ];
  return events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

export function isMarkdownPost(body: Record<string, unknown>): boolean {
  return Array.isArray(body.blocks) && body.blocks.length > 0 &&
    !body.blocks.some((block) =>
      isUnknownRecord(block) && block.block_id === 'chickpea_work_checklist'
    );
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Raw Slack conversation object shape (subset the proxy reads). */
function channelPayload(channel: FakeSlackChannel): Record<string, unknown> {
  return {
    id: channel.id,
    name: channel.name,
    is_private: channel.isPrivate ?? false,
    is_member: channel.isMember ?? false,
    is_archived: channel.isArchived ?? false,
    is_frozen: channel.isFrozen ?? false,
    is_shared: channel.isShared ?? false,
    is_ext_shared: channel.isExternallyShared ?? false,
    is_org_shared: channel.isOrganizationShared ?? false,
    pending_shared: channel.pendingShared ?? [],
    is_im: channel.isIm ?? false,
    is_mpim: channel.isMpim ?? false,
    ...(channel.teamId ? { team_id: channel.teamId } : {}),
    ...(channel.contextTeamId ? { context_team_id: channel.contextTeamId } : {}),
  };
}

function postText(body: Record<string, unknown>): string {
  if (Array.isArray(body.blocks) && body.blocks.length > 0) {
    const first = body.blocks[0] as { text?: unknown };
    if (first && typeof first.text === 'string') {
      return first.text;
    }
  }
  return String(body.text ?? '');
}

function streamText(body: Record<string, unknown>): string {
  let text = typeof body.markdown_text === 'string' ? body.markdown_text : '';
  if (!Array.isArray(body.chunks)) return text;
  for (const chunk of body.chunks) {
    if (isUnknownRecord(chunk) && chunk.type === 'markdown_text' &&
        typeof chunk.text === 'string') {
      text += chunk.text;
    }
  }
  return text;
}

function interactionClassifierReply(body: Record<string, unknown> | undefined): string | null {
  const serialized = JSON.stringify(body ?? {});
  if (!serialized.includes('Classify one Slack interaction')) return null;
  if (serialized.includes('top-level channel chatter')) {
    return JSON.stringify({ disposition: 'ignore', reason: 'social_chatter' });
  }
  if (serialized.includes('PARITY_REACT_AGREEMENT')) {
    return JSON.stringify({
      disposition: 'react_only', reason: 'pure_ack', reaction: 'agreement', target: 'trigger',
    });
  }
  if (serialized.includes('PARITY_WORK_REQUEST')) {
    return JSON.stringify({
      disposition: 'work', reason: 'substantive_request',
      checklist: ['Result artifact', 'Verification result'],
    });
  }
  if (serialized.includes('PARITY_AMBIENT_WORK')) {
    return JSON.stringify({
      disposition: 'work', reason: 'useful_ambient',
      checklist: ['Ambient result artifact'],
    });
  }
  // A substantive @-mention that is NOT obvious-work by the admission regex, so
  // it reaches this LATE model classifier (unlike ambient work, which is
  // classified before admission). Work + checklist here exercises the
  // late-plan-attachment path that renders a native task card for mentions.
  if (serialized.includes('PARITY_MENTION_WORK')) {
    return JSON.stringify({
      disposition: 'work', reason: 'substantive_request',
      checklist: ['Mention result artifact'],
    });
  }
  // A substantive @-mention the LATE classifier judges an ordinary reply: it
  // must never open a task card, proving the plan attachment is work-gated.
  if (serialized.includes('PARITY_MENTION_REPLY')) {
    return JSON.stringify({ disposition: 'reply', reason: 'substantive_request' });
  }
  if (serialized.includes('Reacted :bulb:')) {
    return JSON.stringify({ disposition: 'reply', reason: 'useful_ambient' });
  }
  return JSON.stringify({ disposition: 'reply', reason: 'substantive_request' });
}

function decodeWireBody(raw: string): Record<string, unknown> {
  if (!raw) {
    return {};
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return Object.fromEntries(
    Array.from(new URLSearchParams(raw).entries()).map(([key, value]) => [
      key,
      coerceFormValue(value),
    ]),
  );
}

function coerceFormValue(value: string): unknown {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^\d+$/.test(value)) return Number(value);
  // Slack Web API clients form-encode complex arguments (e.g. `blocks`,
  // `loading_messages`) as JSON strings; real Slack parses them back. Mirror
  // that so `isMarkdownPost` sees `blocks` as an array under form transport.
  const trimmed = value.trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      // Not actually JSON — fall through to the raw string.
    }
  }
  return value;
}

function isMultipart(headers: Record<string, string>): boolean {
  return /^multipart\/form-data/i.test(headers['content-type'] ?? '');
}

/** A multipart upload is logged by its fields and each file's digest. */
function wireBody(rawBody: string | Uint8Array, headers: Record<string, string>): Record<string, unknown> {
  return typeof rawBody === 'string'
    ? decodeWireBody(rawBody)
    : multipartWireBody(rawBody, headers['content-type'] ?? '');
}

function multipartWireBody(raw: Uint8Array, contentType: string): Record<string, unknown> {
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (!boundary) return {};
  const delimiter = Buffer.from(`--${boundary[1] ?? boundary[2]}`);
  const buffer = Buffer.from(raw);
  const fields: Record<string, unknown> = {};
  // A repeated part name collects its values, so two files never read as one.
  const add = (key: string, value: string) => {
    const prior = fields[key];
    fields[key] = prior === undefined ? value : [prior, value].flat();
  };
  let start = buffer.indexOf(delimiter);
  while (start >= 0) {
    const next = buffer.indexOf(delimiter, start + delimiter.length);
    if (next < 0) break;
    // Each part sits between the delimiter's CRLF and the CRLF before the next one.
    const part = buffer.subarray(start + delimiter.length + 2, next - 2);
    const split = part.indexOf('\r\n\r\n');
    const head = split >= 0 ? part.subarray(0, split).toString('utf8') : '';
    const name = /name="([^"]+)"/.exec(head)?.[1];
    if (name) {
      const content = part.subarray(split + 4);
      if (/filename="/.test(head)) {
        add(`${name}_sha256`, createHash('sha256').update(content).digest('hex'));
        add(`${name}_type`, /content-type:\s*([^\r\n]+)/i.exec(head)?.[1]?.trim() ?? '');
      } else {
        add(name, content.toString('utf8'));
      }
    }
    start = next;
  }
  return fields;
}

function headersObject(headers: Headers): Record<string, string> {
  return Object.fromEntries([...headers.entries()].map(([key, value]) => [key.toLowerCase(), value]));
}

function normalizeNodeHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (Array.isArray(value)) {
      normalized[key.toLowerCase()] = value.join(', ');
    } else if (value !== undefined) {
      normalized[key.toLowerCase()] = value;
    }
  }
  return normalized;
}

function registersRedirect(manifest: unknown, redirectUri: string): boolean {
  const registered = (manifest as { oauth_config?: { redirect_urls?: unknown } }).oauth_config?.redirect_urls;
  let redirect: URL;
  try { redirect = new URL(redirectUri); } catch { return false; }
  return Array.isArray(registered) && registered.some((value) => {
    let url: URL;
    try { url = new URL(String(value)); } catch { return false; }
    return url.origin === redirect.origin &&
      (redirect.pathname === url.pathname || redirect.pathname.startsWith(`${url.pathname}/`));
  });
}

function bearer(headers: Record<string, string>): string | undefined {
  const match = headers.authorization?.match(/^Bearer (.+)$/);
  return match?.[1];
}

function base64urlJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
