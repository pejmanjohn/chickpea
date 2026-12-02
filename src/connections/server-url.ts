/**
 * An MCP server whose URL is its secret, such as `https://mcp.example.com/s/<secret>/mcp`.
 * The connection's policy holds only its public URL: the origin, plus a path
 * that holds no secret. The person pastes the whole URL on Chickpea's setup
 * page, and it lives in the account's `.key.1` slot.
 *
 * The MCP clients (the SDK in a check, Flue in a turn) are given the public
 * URL. The fetch here swaps the secret URL in as each request leaves, so no
 * client, error, log or result Chickpea writes holds it. Loaded only when a
 * connection sends one.
 */
import { CREDENTIAL_REPLACEMENT } from '../security/content-validation.ts';
import { canonicalMcpServerUrl, validateMcpUrl } from '../config/mcp-url.ts';
import { MIN_REDACTED_SECRET_LENGTH, secretForms } from './response.ts';

export type ServerUrlAdmission = { ok: true; url: string } | { ok: false; message: string };

/**
 * The pasted URL in the one form it is stored and sent in (the SSRF guard's:
 * https, no user info, a public host, no fragment), or why it can't be used.
 * It must be on the connection's own origin, which every request is pinned to.
 */
export function admitServerUrl(raw: string, publicUrl: string): ServerUrlAdmission {
  const validated = validateMcpUrl(raw.trim());
  if (!validated.ok) return { ok: false, message: `Paste the server URL as the service gave it. ${validated.reason}` };
  const origin = new URL(canonicalMcpServerUrl(publicUrl)).origin;
  if (new URL(validated.url).origin !== origin) {
    return { ok: false, message: `That URL isn't on ${origin}, the server this connection is for. Paste the URL the service gave you for that server.` };
  }
  return { ok: true, url: validated.url };
}

/**
 * Every form of the secret URL a server, a client or an error may echo,
 * whatever its shape, since a key can look like a word: its whole href, its
 * path and query, each path segment and query value the public URL doesn't
 * show, a query name that stands alone (`?<secret>`), and each piece of those
 * between other punctuation, cut both with and without `-` and `_`, so a key
 * joined to more (`/s/<key>.json`, `prefix_<key>`, `<key>-v2`) is found alone
 * too. A segment, value or name counts as typed and as decoded, since a server
 * may read `+` or an escape either way.
 * Each raw, percent- or form-encoded and as a JSON string holds it, and at
 * least MIN_REDACTED_SECRET_LENGTH long. Longest first.
 *
 * A part the public URL shows stays, as does the name of a query parameter
 * with a value. A plain word of 8 characters or more that only the pasted URL
 * holds, such as a tool set's name or a word of the key itself, is cleaned
 * too, even inside a tool's name: the secret wins.
 */
export function serverUrlSecrets(serverUrl: string, publicUrl: string): string[] {
  const secret = new URL(serverUrl);
  const shown = new URL(canonicalMcpServerUrl(publicUrl));
  const shownSegments = new Set(shown.pathname.split('/').map(decoded));
  const shownValues = new Set(shown.searchParams.values());
  const hidden = [
    ...secret.pathname.split('/').filter((segment) => !shownSegments.has(decoded(segment))).flatMap((segment) => [segment, decoded(segment)]),
    ...typedQuery(secret).flatMap(([name, value]) => {
      // A value is hidden unless the public URL shows it; a name is only when it stands alone (`?<secret>`).
      if (value !== '') return shownValues.has(formDecoded(value)) ? [] : [value, decoded(value), formDecoded(value)];
      return shown.searchParams.has(formDecoded(name.replace(/=+$/, ''))) ? [] : [name, decoded(name), formDecoded(name)];
    }),
  ];
  const parts = [
    secret.href,
    secret.pathname + secret.search,
    ...hidden,
    // Both splits: `-` and `_` join a key's own characters (base64url) as often as a name's words.
    ...hidden.flatMap((part) => [...part.split(/[^A-Za-z0-9_-]+/), ...part.split(/[^A-Za-z0-9]+/)]),
  ];
  return [...new Set(parts.flatMap(secretForms))]
    .filter((form) => form.length >= MIN_REDACTED_SECRET_LENGTH)
    .sort((left, right) => right.length - left.length);
}

/**
 * The query's names and values as typed, which URLSearchParams would decode
 * (`+` to a space). A pair with nothing after its `=` signs, as a padded
 * base64 key has (`?<secret>==`), is a name that stands alone, `=` and all.
 */
function typedQuery(url: URL): [name: string, value: string][] {
  return url.search.slice(1).split('&').filter(Boolean).map((pair) => {
    const equals = pair.indexOf('=');
    if (equals < 0 || /^=*$/.test(pair.slice(equals + 1))) return [pair, ''];
    return [pair.slice(0, equals), pair.slice(equals + 1)];
  });
}

/**
 * Which characters of `text` a form of the secret covers: 1 for each. Every
 * place a form is found counts, so the answer for a character depends only on
 * the text around it, never on the order the forms are tried in or on how a
 * body was cut into chunks.
 */
function coveredIn(text: string, secrets: readonly string[]): Uint8Array {
  const covered = new Uint8Array(text.length);
  for (const secret of secrets) {
    let filled = 0;
    for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + 1)) {
      covered.fill(1, Math.max(at, filled), at + secret.length);
      filled = at + secret.length;
    }
  }
  return covered;
}

/** `text` up to `end`, each covered run as one replacement. `open` says a run was already replaced just before the text. */
function replaced(text: string, covered: Uint8Array, end: number, open: boolean): string {
  let out = '';
  let start = 0;
  for (let index = 0; index < end; index += 1) {
    if (!covered[index]) continue;
    out += text.slice(start, index);
    if (index === 0 ? !open : !covered[index - 1]) out += CREDENTIAL_REPLACEMENT;
    start = index + 1;
  }
  return out + text.slice(start, end);
}

/** What takes every form in `secrets` out of text. */
function cleanerOf(secrets: readonly string[]): (text: string) => string {
  return (text) => replaced(text, coveredIn(text, secrets), text.length, false);
}

/** Where a legacy SSE server said to send messages, kept for the connection's later requests. */
export interface ServerUrlSession {
  endpoint?: string;
}

export interface ServerUrlFetchOptions {
  /** The URL the MCP client was given: the policy's. */
  publicUrl: string;
  /** The URL requests go to, as admitServerUrl gave it. */
  serverUrl: string;
  transport: 'streamable-http' | 'sse';
  /** One per connection, so a legacy SSE stream's endpoint reaches the requests after it. */
  session: ServerUrlSession;
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
/** Bodies read as text, which MCP's JSON and event streams are, and one with no type. Every answer that isn't 2xx is too. */
const TEXT_TYPE = /json|text\/|xml|javascript|x-www-form-urlencoded/i;

/**
 * A fetch that sends the client's requests for the public URL to the secret
 * one. Streamable HTTP sends every request there. Legacy SSE opens its stream
 * there and posts messages to the endpoint the stream names, which the client
 * sees as the public URL. The guarded fetch underneath holds the origin and
 * its redirects. Every header, text body and error that comes back is cleaned
 * of the secret URL, since a client quotes an answer's body in its errors and
 * a tool's answer reaches the model.
 */
export function fetchWithServerUrl(fetch: typeof globalThis.fetch, options: ServerUrlFetchOptions): typeof globalThis.fetch {
  const secrets = serverUrlSecrets(options.serverUrl, options.publicUrl);
  const clean = cleanerOf(secrets);
  const shown = withoutFragment(new URL(canonicalMcpServerUrl(options.publicUrl)));
  return async (input, init) => {
    const request = new Request(input, init);
    const forShown = withoutFragment(new URL(request.url)) === shown;
    const opensStream = forShown && options.transport === 'sse' && request.method === 'GET';
    let target = request.url;
    if (forShown) {
      if (options.transport === 'sse' && request.method === 'POST') {
        if (!options.session.endpoint) throw new Error('The MCP server has not said where to send messages yet.');
        target = options.session.endpoint;
      } else {
        target = options.serverUrl;
      }
      if (opensStream) delete options.session.endpoint;
    }
    const body = request.body === null ? undefined : await request.arrayBuffer();
    const placed = new Request(target, {
      method: request.method,
      headers: request.headers,
      signal: request.signal,
      redirect: request.redirect,
      ...(body === undefined ? {} : { body }),
    });
    let response: Response;
    try {
      response = await fetch(placed);
    } catch (error) {
      throw withoutSecret(error, clean);
    }
    const headers = new Headers();
    for (const [name, value] of response.headers) headers.append(name, clean(value));
    const type = response.headers.get('content-type') ?? '';
    let stream: ReadableStream<Uint8Array> | null = NULL_BODY_STATUSES.has(response.status) ? null : response.body;
    if (stream && /^text\/event-stream/i.test(type)) {
      stream = stream.pipeThrough(eventStreamRewriter(clean, opensStream && response.ok
        ? { serverUrl: options.serverUrl, shown, session: options.session } : undefined));
    } else if (stream && (!response.ok || !type || TEXT_TYPE.test(type))) {
      // A refusal is read as text whatever type it names: a client quotes its body in the error it throws.
      stream = stream.pipeThrough(cleanedText(secrets));
    }
    if (stream !== response.body) headers.delete('content-length');
    // A new answer: the URL the request went to and whether it was redirected stay behind.
    return new Response(stream, { status: response.status, statusText: response.statusText, headers });
  };
}

/**
 * Text with every form of the secret cleaned out as it streams. The last
 * characters wait for the next chunk, uncleaned, so a form split across two
 * chunks is found whole, and a short form is never taken out of a longer one
 * that hasn't all arrived. What a form reaching back out of them covers is
 * kept with them.
 */
function cleanedText(secrets: readonly string[]): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const longest = secrets[0]?.length ?? 0;
  let tail = '';
  let tailCovered = new Uint8Array(0);
  let open = false;
  const pass = (more: string, final: boolean): string => {
    const text = tail + more;
    const covered = coveredIn(text, secrets);
    tailCovered.forEach((mark, index) => { if (mark) covered[index] = 1; });
    let cut = final ? text.length : Math.max(0, text.length - Math.max(0, longest - 1));
    // Never between the halves of a surrogate pair.
    if (!final && cut > 0 && /[\uD800-\uDBFF]/.test(text[cut - 1]!)) cut -= 1;
    const out = replaced(text, covered, cut, open);
    if (cut > 0) open = covered[cut - 1] === 1;
    tail = text.slice(cut);
    tailCovered = covered.slice(cut);
    return out;
  };
  return new TransformStream({
    transform(chunk, controller) {
      const out = pass(decoder.decode(chunk, { stream: true }), false);
      if (out) controller.enqueue(encoder.encode(out));
    },
    flush(controller) {
      const out = pass(decoder.decode(), true);
      if (out) controller.enqueue(encoder.encode(out));
    },
  });
}

/**
 * An event stream with each line cleaned of the secret URL. On a legacy SSE
 * stream, each `endpoint` event's URL is kept in the session and replaced by
 * the public URL, which the client then posts to; an endpoint on another
 * origin is shown as that origin alone, which the client refuses.
 */
function eventStreamRewriter(
  clean: (text: string) => string,
  endpoints: { serverUrl: string; shown: string; session: ServerUrlSession } | undefined,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  let lines: string[] = [];
  let event = '';
  let data: string[] = [];
  const dispatch = (): string => {
    let text: string;
    if (endpoints && event === 'endpoint') {
      const origin = new URL(endpoints.serverUrl).origin;
      let endpoint: URL | undefined;
      try {
        endpoint = new URL(data.join('\n'), endpoints.serverUrl);
      } catch {
        endpoint = undefined;
      }
      if (endpoint?.origin === origin) endpoints.session.endpoint = endpoint.href;
      const kept = lines.filter((line) => /^(?:id|retry)(?::|$)/.test(line)).map(clean);
      const named = endpoint && endpoint.origin !== origin ? endpoint.origin : endpoints.shown;
      text = ['event: endpoint', ...kept, `data: ${named}`].join('\n') + '\n\n';
    } else {
      text = lines.map(clean).join('\n') + '\n\n';
    }
    lines = [];
    event = '';
    data = [];
    return text;
  };
  const read = (line: string): string => {
    if (line === '') return dispatch();
    lines.push(line);
    if (line.startsWith(':')) return '';
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    if (field === 'data') data.push(value);
    return '';
  };
  const drain = (final: boolean): string => {
    let out = '';
    let start = 0;
    for (let index = 0; index < buffer.length; index += 1) {
      const char = buffer[index];
      if (char !== '\n' && char !== '\r') continue;
      // A CR at the end may be the first half of a CRLF.
      if (char === '\r' && index === buffer.length - 1 && !final) break;
      out += read(buffer.slice(start, index));
      if (char === '\r' && buffer[index + 1] === '\n') index += 1;
      start = index + 1;
    }
    buffer = buffer.slice(start);
    return out;
  };
  return new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const out = drain(false);
      if (out) controller.enqueue(encoder.encode(out));
    },
    flush(controller) {
      buffer += decoder.decode();
      let out = drain(true);
      if (buffer) out += read(buffer);
      // An event the stream never finished is never dispatched, and an unfinished endpoint isn't passed on.
      if (lines.length && !(endpoints && event === 'endpoint')) out += lines.map(clean).join('\n') + '\n';
      if (out) controller.enqueue(encoder.encode(out));
    },
  });
}

/**
 * `error` itself unless its message, a text it carries or its cause holds a
 * form of the secret URL; then an error of the same name whose message is
 * cleaned, with nothing else kept. fetch's TypeError stays one, which is how
 * a reader knows no answer arrived (config/mcp-unavailable.ts).
 */
function withoutSecret(error: unknown, clean: (text: string) => string): unknown {
  if (!holdsSecret(error, clean, 0)) return error;
  const message = clean(error instanceof Error ? error.message : String(error));
  if (!(error instanceof Error)) return new Error(message);
  const cleaned = error instanceof TypeError ? new TypeError(message) : new Error(message);
  cleaned.name = error.name;
  return cleaned;
}

function holdsSecret(value: unknown, clean: (text: string) => string, depth: number): boolean {
  if (value === undefined || value === null || depth > 3) return false;
  if (value instanceof Error) {
    return clean(value.message) !== value.message ||
      Object.entries(value).some(([key, field]) => key !== 'name' && holdsSecret(field, clean, depth + 1)) ||
      holdsSecret(value.cause, clean, depth + 1);
  }
  let text: string | undefined;
  try {
    text = typeof value === 'object' && !(value instanceof URL) ? JSON.stringify(value) : String(value);
  } catch {
    text = undefined;
  }
  return text !== undefined && clean(text) !== text;
}

function withoutFragment(url: URL): string {
  url.hash = '';
  return url.href;
}

function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** As a form reader decodes it: `+` is a space. */
function formDecoded(part: string): string {
  return decoded(part.replaceAll('+', ' '));
}
