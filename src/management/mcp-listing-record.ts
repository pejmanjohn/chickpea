/**
 * The runtime listing record: a conversation's MCP mount already lists the
 * server's tools, and this stores that listing as a listing writer would,
 * with no request of its own. Loaded with import() by the mount that observed
 * the listing, so Worker startup never loads it.
 */
import { isMcpToolReviewRequired } from '../config/mcp-access.ts';
import { mapMcpListing, type ListedMcpTool } from '../config/mcp-test.ts';
import { sameMcpServerUrl } from '../config/mcp-url.ts';
import type { ConfigStore } from '../config/store.ts';
import type { ConnectionAccount, ConnectionAccountMcpPolicy, McpConnectionToolInfo } from '../config/types.ts';
import { credentialScreen, toolWithoutCredential, type CredentialScreen, type SentCredential } from '../connections/reflected-credential.ts';
import { recordConnectionAccountListing } from '../connections/store.ts';
import { isRecord } from '../security/content-validation.ts';
import { withListing } from './mcp-listing.ts';

/** A changed listing is stored at most this often, so a server that changes on every listing writes rarely. */
const CHANGED_LISTING_FLOOR_MS = 10 * 60_000;
/** A record this old is refreshed by the next listing, changed or not. */
const LISTING_REFRESH_MS = 24 * 60 * 60_000;
const MAX_LOGGED_NAMES = 20;

/** A listing a conversation's MCP connection made, and the account its first request was sent under. */
export interface ObservedMcpListing {
  config: ConfigStore;
  /** The stored account as the mount read it for the listing's first request. Its revision is the fence. */
  account: ConnectionAccount;
  /** Where and how the listing was made. */
  url: string;
  transport: ConnectionAccountMcpPolicy['transport'];
  authMode: ConnectionAccountMcpPolicy['authMode'];
  /** Every tool the server listed, across all its pages, as the server sent them. */
  tools: readonly Record<string, unknown>[];
  /** What the listing's requests carried the connection's credential in. */
  sent: SentCredential;
  now: number;
}

export type McpListingRecord = 'recorded' | 'unchanged' | 'skipped';

/**
 * Store the tool list a conversation's MCP connection already fetched, with
 * no request of its own, for an account-backed server outside review mode.
 *
 * It writes only the tools and `toolsListed`, on the revision the listing
 * began under, and only while the account is ready with the URL, transport
 * and auth mode that listed and grants at least one tool. It reads nothing:
 * the put is conditional on that revision. It never stores an empty list, and
 * the first record of a row no listing recorded needs every granted tool in
 * it, since only a listing writer narrows a grant to a new server. It stores a listing that changed (names, a granted tool's
 * input schema, or a read hint, in any order) once the record is 10 minutes
 * old, and any listing once the record is a day old, so a title or
 * description change waits for the daily refresh.
 *
 * Nothing of the credential the listing was asked with is stored or logged:
 * each tool is read against it as the server sent it (reflected-credential.ts).
 *
 * A granted tool keeps its stored read hint when the server now calls it
 * read-only: practice runs call tools marked as reads, and only a person's
 * listing may make a granted tool one.
 */
export async function recordMcpListing(observed: ObservedMcpListing): Promise<McpListingRecord> {
  const { account } = observed;
  if (account.lifecycle !== 'ready') return 'skipped';
  const { policy } = account;
  if (policy.kind !== 'mcp' || isMcpToolReviewRequired(policy) || policy.allowedTools.length === 0 ||
      !sameMcpServerUrl(policy.url, observed.url) || policy.transport !== observed.transport ||
      policy.authMode !== observed.authMode) {
    return 'skipped';
  }
  const screen = await credentialScreen({ ...observed.sent, url: observed.url });
  const listed = observed.tools.flatMap(listedMcpTool).flatMap((tool) => toolWithoutCredential(tool, screen) ?? []);
  const mapped = mapMcpListing(listed, {
    url: observed.url, grantedTools: policy.allowedTools,
  });
  if (mapped.tools.length === 0) return 'skipped';
  if (!policy.toolsListed && !policy.allowedTools.every((name) => mapped.tools.some((tool) => tool.name === name))) {
    return 'skipped';
  }
  const tools = withStoredReadHints(mapped.tools, policy);
  const changed = listingChanged(policy, tools);
  const age = policy.toolsListed ? observed.now - policy.toolsListed.at : Infinity;
  const due = age >= LISTING_REFRESH_MS || (changed && age >= CHANGED_LISTING_FLOOR_MS);
  const recorded = due && await recordConnectionAccountListing(observed.config, account,
    withListing(policy, { tools, total: mapped.total }, observed.now));
  logDrift(account.id, policy, tools, mapped.total, recorded, screen);
  return recorded ? 'recorded' : due ? 'skipped' : 'unchanged';
}

/** One raw tools/list entry as discovery reads it, or nothing for an entry without a name. */
function listedMcpTool(raw: Record<string, unknown>): ListedMcpTool[] {
  if (typeof raw.name !== 'string') return [];
  const annotations = isRecord(raw.annotations) ? raw.annotations : {};
  const execution = isRecord(raw.execution) ? raw.execution : {};
  return [{
    name: raw.name,
    ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    inputSchema: raw.inputSchema,
    annotations: {
      ...(typeof annotations.title === 'string' ? { title: annotations.title } : {}),
      ...(typeof annotations.readOnlyHint === 'boolean' ? { readOnlyHint: annotations.readOnlyHint } : {}),
    },
    ...(typeof execution.taskSupport === 'string' ? { execution: { taskSupport: execution.taskSupport } } : {}),
  }];
}

/** The listed tools, with each granted tool the server now calls read-only keeping the hint it had. */
function withStoredReadHints(
  tools: McpConnectionToolInfo[],
  policy: ConnectionAccountMcpPolicy,
): McpConnectionToolInfo[] {
  return tools.map((tool) => {
    if (tool.readOnlyHint !== true || !policy.allowedTools.includes(tool.name)) return tool;
    const stored = policy.discoveredTools.find(({ name }) => name === tool.name)?.readOnlyHint;
    if (stored === true) return tool;
    const { readOnlyHint: _hint, ...kept } = tool;
    return stored === undefined ? kept : { ...kept, readOnlyHint: stored };
  });
}

/** Whether the names, a granted tool's input schema, or any read hint differ from what is stored, in any order. */
function listingChanged(policy: ConnectionAccountMcpPolicy, tools: readonly McpConnectionToolInfo[]): boolean {
  const stored = new Map(policy.discoveredTools.map((tool) => [tool.name, tool]));
  const listed = new Map(tools.map((tool) => [tool.name, tool]));
  if (stored.size !== listed.size || [...listed.keys()].some((name) => !stored.has(name))) return true;
  return [...listed.values()].some((tool) => {
    const before = stored.get(tool.name)!;
    return before.readOnlyHint !== tool.readOnlyHint || (policy.allowedTools.includes(tool.name) &&
      before.inputSchema?.fingerprint !== tool.inputSchema?.fingerprint);
  });
}

/**
 * One line when the server's tool names moved, naming at most a few of each.
 * A stored or granted name is read against the credential like a listed one:
 * a row written before the listing was read may hold it, and is never named.
 */
function logDrift(
  connectionId: string,
  policy: ConnectionAccountMcpPolicy,
  tools: readonly McpConnectionToolInfo[],
  total: number,
  recorded: boolean,
  screen: CredentialScreen | undefined,
): void {
  const loggable = (names: readonly string[]) => names.filter((name) => !screen?.holds(name));
  const before = new Set(loggable(policy.discoveredTools.map(({ name }) => name)));
  const now = new Set(tools.map(({ name }) => name));
  const added = [...now].filter((name) => !before.has(name));
  const removed = [...before].filter((name) => !now.has(name));
  if (added.length === 0 && removed.length === 0) return;
  console.info({
    event: 'chickpea.mcp.tools_drift', connectionId, total, recorded,
    added: added.slice(0, MAX_LOGGED_NAMES), removed: removed.slice(0, MAX_LOGGED_NAMES),
    grantedNotListed: loggable(policy.allowedTools).filter((name) => !now.has(name)).slice(0, MAX_LOGGED_NAMES),
  });
}
