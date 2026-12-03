import type { Transport } from '@modelcontextprotocol/server';

import { envValue } from '../../config/env-value.ts';
import type { McpReadMarks } from '../../config/mcp-tool-policy.ts';
import type { PlatformEnv } from '../../config/state-backend.ts';
import type { CardName } from '../../mcp-cards/published.ts';

/**
 * Which management MCP surface a client gets: the tools and what each
 * lists, takes and returns, the server's instructions and version, the
 * cards' URIs, and the guide `get_guide` and the discovery guide serve.
 *
 * - `next`: the surface as this commit builds it.
 * - `directory-1.0`: the surface OpenAI reviews for the ChatGPT plugin
 *   1.0.0, as `tests/fixtures/mcp-v5/directory-1.0.json` holds it byte for
 *   byte. While that review is open, production serves it, so a Core pin
 *   cannot change what the reviewer sees. A change ships to next only: the
 *   tool's `frozen` field (tools.ts) keeps what the frozen surface serves,
 *   and the names a next-only change adds go in NEXT_ONLY_NAMES. The
 *   coordinator lifts the freeze once OpenAI publishes 1.0.0.
 */
export type McpSurface = 'next' | typeof FROZEN_MCP_SURFACE;

export const FROZEN_MCP_SURFACE = 'directory-1.0';

/**
 * The deployment variable. Unset or `next` serves next. Every other value,
 * including a misspelling, serves the frozen surface, so a typo on
 * production can never change what a reviewer sees.
 */
export const MCP_SURFACE_VARIABLE = 'CHICKPEA_MCP_SURFACE';

export function mcpSurface(env: PlatformEnv | undefined): McpSurface {
  const value = envValue(env, MCP_SURFACE_VARIABLE);
  return value === undefined || value === 'next' ? 'next' : FROZEN_MCP_SURFACE;
}

/**
 * Clients that get next on a frozen deployment: Anthropic's, by exact OAuth
 * client ID (auth/mcp-client-name.ts). Claude's connector directory syncs
 * tools from the live server and has no review to hold, so it gets new
 * tools at once. Every other client stays frozen, ChatGPT and Codex
 * included, because OpenAI's scanner connects under a client ID nobody
 * knows, and an unknown client is the one to keep frozen.
 */
export const NEXT_SURFACE_CLIENT_IDS: ReadonlySet<string> = new Set([
  'https://claude.ai/oauth/mcp-oauth-client-metadata',
  'https://claude.ai/oauth/claude-code-client-metadata',
]);

/**
 * Which marks make an MCP tool a read for a practice run started from a
 * surface. Next counts a server's read-only hint where no person marked the
 * tool; the frozen surface describes a practice run that uses a person's
 * marks only (get_service's `practice`, get_agent's `readTools`), so its runs
 * keep to those.
 */
export function practiceReadMarks(surface: McpSurface): McpReadMarks {
  return surface === 'next' ? 'person_or_server' : 'person';
}

/** The surface one client gets from a deployment that serves `deployment`. */
export function clientSurface(deployment: McpSurface, clientId: string): McpSurface {
  return deployment === 'next' || NEXT_SURFACE_CLIENT_IDS.has(clientId) ? 'next' : deployment;
}

/**
 * Each card's version the frozen surface lists and names in its tools'
 * `_meta`. A card that changes publishes a new version (mcp-cards/published.ts),
 * which only next names. A card missing here has no frozen version: no
 * frozen tool names it, and the frozen surface does not list it.
 */
export const FROZEN_CARD_VERSIONS: Readonly<Partial<Record<CardName, number>>> = {
  'agent-card': 16,
  'connect-card': 14,
  'health-card': 9,
  'report-card': 3,
};

/**
 * Every tool and input field name a next-only change adds. On the frozen
 * surface, a result, a guide or an error that names one tells the reviewer's
 * model to call something that surface lacks. A change that adds a
 * next-only tool or field adds its name here, and the frozen surface logs
 * each message that names one. Names are matched as whole words, so add
 * only names that never appear in other text, such as `inspect_connection`.
 * A frozen client that sends a next-only name itself is logged too, because
 * the refusal names what it refused.
 */
export const NEXT_ONLY_NAMES: readonly string[] = [
  // U2a: the inspect tool, and connect_service's transport for an SSE-only server.
  'inspect_connection',
  'mcpTransport',
  // U4a: the connection test, and the check request it reports.
  'test_connection',
  'checkRequest',
  // U1b: get_setup_status's wait, a sign-in's scope, and get_agent's tools a server offers and marks.
  'waitSeconds',
  'oauthScope',
  'availableTools',
  'serverReadTools',
  'toolsTotal',
  // U9: inspect_connection's OpenAPI digest. Its securitySchemes and operations aren't
  // listed: the frozen listing says securitySchemes of every tool, and operations is a plain word.
  'specUrl',
  'specVersion',
  'apiVersion',
  'serverUrls',
  'operationsTotal',
  'methodCounts',
  'tagCounts',
  // U4c: an MCP server's key header and prefix, and its auth on update_connection.
  'mcpKeyHeader',
  'mcpKeyPrefix',
  'mcpAuth',
  // U5: connect_service's OAuth app client ID, and inspect_connection's suggestion for a server that needs one.
  // `requires` isn't listed: it is a plain word.
  'oauthClientId',
  'oauth_client',
  'oauthApp',
  // X3: the reason code for a server that speaks only a newer MCP version.
  'mcp_protocol_too_new',
  // U7c: reconnect_service's scopes for a sign-in a tool call was refused for.
  'addScopes',
  // U6b-2: connect_service's and update_connection's HTTP Basic, which get_agent and inspect_connection name too.
  'keyFormat',
  // U6b-3: a key sent as a query parameter, which get_agent and inspect_connection name too.
  'keyQueryParam',
  // U6b-5: keyFormat's MCP server whose URL is its secret, which get_agent names too.
  'server_url',
  // U6b-4: the values a custom API sends together, on connect_service, update_connection and get_agent.
  'keyParts',
  // U6b-6: each host with its own path prefixes, on connect_service, update_connection and get_agent.
  'hostPaths',
  // U7a-2: get_agent's connection health. Its reason, since and fix aren't listed: they are plain words.
  'connectionHealth',
  'pausedSchedules',
  'toolsListedAt',
  'toolsOnServer',
  // U7b-3: get_agent's tool states and update_connection's tool listing. `incompatible` isn't listed: it is a plain word.
  'blockedTools',
  'unavailableTools',
  'not_listed',
  'outside_ceiling',
  'admin_only',
  'addTools',
  'refreshTools',
  // U7b-4: a reviewed service's tools on get_agent. `reporting` is a plain word.
  'reviewedTools',
  'approvedAccountIds',
  'accessLevel',
  'reporting_and_editing',
  'needs_editing_access',
  'not_reviewed',
  // P6: a schedule's runs, their report dates, triggers, outcomes and posts. `trigger`, `uncertain`
  // and `link` aren't listed: they are plain words.
  'list_schedule_runs',
  'reportDate',
  'scheduledFor',
  'run_now',
  'replied_in_thread',
  'posted_nothing',
  'same_as_todays_post',
  'no_op',
  'messageTs',
  'threadTs',
  // P4: a schedule's preview, its verdicts, and what it would post. `why`, `post`, `step` and `ran` aren't listed: the
  // frozen surface uses them.
  'preview_schedule',
  'would_post',
  'would_reply_in_thread',
  'would_post_nothing',
  'replyTo',
  'changeKey',
  'toolsUsed',
  'gaps',
  // U8-2: a custom API's OAuth sign-in by client credentials, and why one was turned off.
  'oauthGrant',
  'oauthIssuer',
  'oauthTokenUrl',
  'oauthAudience',
  'oauthResource',
  'client_credentials',
  'oauth_client_rejected',
  'sign_in_not_renewable',
  // U8-3: a person's sign-in with their own app.
  'authorization_code',
  'oauthAuthorizationUrl',
  'signInNotice',
  'toolsNotFound',
  // U11-2: test_connection's tool search, and explain_agent's count of the Agent's tools. `matches` is a plain word;
  // toolsOnServer, which both also give, is U7a-2's.
  'toolSearch',
  'functionCount',
  // Board PR 2: the Work Board's tools, their fields, and a task's waiting state. `waitSeconds` and `threadTs`
  // are above; `idempotencyKey`, `labels`, `scope` and `state` aren't listed: the frozen surface uses them.
  'list_board_tasks',
  'get_board_task',
  'create_board_task',
  'claim_board_task',
  'update_board_task',
  'ask_board_task',
  'complete_board_task',
  'taskId',
  'dependsOn',
  'postToSlack',
  'questionId',
  'sinceSeq',
  'blockedBy',
  'needs_input',
  'holderLabel',
  'leaseSeconds',
];

/** The first next-only name `text` mentions, if any. */
export function nextOnlyNameIn(text: string, names: readonly string[] = NEXT_ONLY_NAMES): string | undefined {
  return names.find((name) => new RegExp(`(?<![A-Za-z0-9_])${escaped(name)}(?![A-Za-z0-9_])`).test(text));
}

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * On the frozen surface, logs each message this transport sends that names
 * a next-only tool or field, by that name only. The message goes out as it
 * is: a stray name in a sentence is a bug to fix, not a reason to fail the
 * reviewer's call.
 */
export function watchNextOnlyNames(transport: Transport, names: readonly string[] = NEXT_ONLY_NAMES): void {
  if (names.length === 0) return;
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    try {
      const name = nextOnlyNameIn(JSON.stringify(message), names);
      if (name !== undefined) {
        console.warn('[chickpea:management] the frozen MCP surface named a next-only name', JSON.stringify({ name }));
      }
    } catch {
      // Watching never changes what is sent.
    }
    return send(message, options);
  };
}
