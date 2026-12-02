/**
 * A key a connection sends as a query parameter goes on the request's URL at
 * the last step before it leaves, and comes off everything that comes back.
 * The API's connection fetch (config/egress.ts) and an MCP server's fetch
 * (config/mcp-test.ts, config/profile-mcp.ts) both use these, so no URL
 * anyone stores, logs or reads holds the key.
 */
import type { SecureFetch } from 'just-bash';

import type { KeyQueryParam } from './key-sending.ts';
import { secretForms } from './response.ts';

const CREDENTIAL_REDACTED = '[credential redacted]';

/**
 * `url` with each key parameter added after the request's own, in place of
 * any it named. The rest of the query keeps its encoding, which some services
 * read exactly.
 */
export function withQueryKey(url: string, query: readonly KeyQueryParam[]): string {
  const target = new URL(url);
  const kept = withoutKeyParams(target.search, query.map(({ name }) => name)).replace(/^\?$/, '');
  const added = query.map(({ name, value }) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`).join('&');
  target.search = kept ? `${kept}&${added}` : `?${added}`;
  return target.href;
}

/**
 * What takes the keys out of text that came back: each key parameter comes
 * off any URL in it by name, whatever its value, so a link still works when
 * followed, and each key's value comes out in every form a service may echo
 * it.
 */
export function queryKeyCleaner(query: readonly KeyQueryParam[]): (text: string) => string {
  const names = query.map(({ name }) => name);
  const values = query.flatMap(({ value }) => secretForms(value)).sort((left, right) => right.length - left.length);
  return (text) => values.reduce(
    (value, secret) => secret ? value.split(secret).join(CREDENTIAL_REDACTED) : value,
    withoutKeyParams(text, names),
  );
}

/**
 * `error` itself when its message holds no key, so its class still reads;
 * else an error of the same name whose message `clean` took the keys out of.
 */
export function cleanedError(error: unknown, clean: (text: string) => string): unknown {
  const message = error instanceof Error ? error.message : String(error);
  const cleanedMessage = clean(message);
  if (cleanedMessage === message) return error;
  const cleaned = new Error(cleanedMessage);
  if (error instanceof Error) cleaned.name = error.name;
  return cleaned;
}

/**
 * Sends a connection fetch's request with its key in the query, and takes the
 * key out of the URL, every header (a redirect's `Location`, a page's `Link`)
 * and the error that come back. The body is the caller's to redact with the
 * same values (connections/access.ts).
 */
export async function sendWithQueryKey(
  query: readonly KeyQueryParam[],
  delegate: SecureFetch,
  url: string,
  options: Parameters<SecureFetch>[1],
): ReturnType<SecureFetch> {
  const clean = queryKeyCleaner(query);
  let result: Awaited<ReturnType<SecureFetch>>;
  try {
    result = await delegate(withQueryKey(url, query), options);
  } catch (error) {
    throw cleanedError(error, clean);
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(result.headers)) headers[name] = clean(value);
  return { ...result, url: clean(result.url), headers };
}

/**
 * A fetch that sends each request with the key parameters on its URL, for an
 * MCP server whose key goes in the query. The server's origin is the guarded
 * fetch's to hold; a failure's message comes back without the key.
 */
export function fetchWithQueryKey(fetch: typeof globalThis.fetch, query: readonly KeyQueryParam[]): typeof globalThis.fetch {
  const clean = queryKeyCleaner(query);
  return async (input, init) => {
    const request = new Request(input, init);
    const body = request.body === null ? undefined : await request.arrayBuffer();
    const placed = new Request(withQueryKey(request.url, query), {
      method: request.method,
      headers: request.headers,
      signal: request.signal,
      redirect: request.redirect,
      ...(body === undefined ? {} : { body }),
    });
    try {
      return await fetch(placed);
    } catch (error) {
      throw cleanedError(error, clean);
    }
  };
}

/**
 * `text` with every `name=value` pair of the key parameters removed from any
 * URL in it, and the separators kept right: `?api_key=…&page=2` reads
 * `?page=2`, and `/items?api_key=…` reads `/items`.
 */
function withoutKeyParams(text: string, names: readonly string[]): string {
  let result = text;
  for (const name of names) {
    const pair = new RegExp(`([?&;])${escapeRegExp(name)}=[^&;#\\s"'<>]*([&;]?)`, 'gi');
    for (let previous = ''; previous !== result;) {
      previous = result;
      result = result.replace(pair, (_whole, before: string, after: string) =>
        before === '?' ? (after ? '?' : '') : after ? before : '');
    }
  }
  return result;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
