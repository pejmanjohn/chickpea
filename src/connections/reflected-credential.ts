/**
 * What an MCP server sends back is kept in the clear: a connection's tools
 * and the account it works as. A server can put the credential it was sent
 * into either, so both are read against that credential before they are
 * stored or shown.
 */
import type { McpConnectInput, McpDiscoveryResult } from '../config/mcp-test.ts';
import type { McpConnectionIdentity } from '../config/types.ts';
import { MIN_REDACTED_SECRET_LENGTH, secretForms } from './response.ts';

type Sent = Pick<McpConnectInput, 'headers' | 'query' | 'serverUrl'>;

/**
 * The credential as a request carried it and as a server may echo it: each
 * header value, whole and without its scheme, each query value, and the
 * secret URL with its path. A header's last characters stand for a key sent
 * after a prefix that ends in no space, which is not told apart from the key.
 */
export function sentCredentialForms(sent: Sent): string[] {
  const values = [
    ...Object.values(sent.headers).flatMap((value) => {
      const key = value.trim().split(/\s+/).at(-1)!;
      return [value, key, ...(key.length > MIN_REDACTED_SECRET_LENGTH ? [key.slice(-MIN_REDACTED_SECRET_LENGTH)] : [])];
    }),
    ...(sent.query ?? []).map(({ value }) => value),
    ...(sent.serverUrl ? [sent.serverUrl, sent.serverUrl.slice(new URL(sent.serverUrl).origin.length)] : []),
  ];
  return [...new Set(values.filter(Boolean).flatMap(secretForms))];
}

/**
 * A listing with nothing that holds the credential: a title or a description
 * that does is dropped, and so is a tool whose name or input schema does,
 * since neither can be stored in part.
 */
export function listingWithoutCredential(listing: McpDiscoveryResult, sent: Sent): McpDiscoveryResult {
  const forms = sentCredentialForms(sent);
  if (forms.length === 0) return listing;
  const holds = (value: unknown) => value !== undefined && forms.some((form) => JSON.stringify(value).includes(form));
  const clean = <Tool extends { name: string }>(tool: Tool): Tool => Object.fromEntries(Object.entries(tool)
    .filter(([field, value]) => !((field === 'title' || field === 'description') && holds(value)))) as Tool;
  const tools = listing.tools.filter(({ name, inputSchema }) => !holds(name) && !holds(inputSchema));
  return {
    ...listing,
    tools: tools.map(clean),
    total: listing.total - (listing.tools.length - tools.length),
    ...(listing.matches ? { matches: listing.matches.filter(({ name }) => !holds(name)).map(clean) } : {}),
  };
}

/** An account's labels without any that holds the credential; undefined when none is left. */
export function identityWithoutCredential(
  identity: McpConnectionIdentity | undefined,
  sent: Sent,
): McpConnectionIdentity | undefined {
  if (!identity) return undefined;
  const forms = sentCredentialForms(sent);
  const kept = Object.fromEntries(Object.entries(identity)
    .filter(([, label]) => typeof label !== 'string' || !forms.some((form) => label.includes(form))));
  return Object.keys(kept).length > 0 ? kept : undefined;
}
