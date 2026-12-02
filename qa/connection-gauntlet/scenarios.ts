/**
 * The gauntlet's scenario manifest. Each row is one thing a person or agent
 * asks Chickpea to connect: the inputs they would give, what a world-class
 * result looks like (the same at every door unless a door says otherwise),
 * and the verdict each door got the last time the baseline was taken.
 *
 * Outcomes:
 *   inspected         inspect_connection looked at the URL (code: kind/transport/plan/registration)
 *   connected         saved and shown to work (the check passed, tools listed)
 *   saved_unverified  saved and in use, but the check did not show it works (code: what it found)
 *   saved_pending     saved, but not in use until a check of it answers 2xx (code: the reason)
 *   sign_in_ready     an OAuth sign-in starts (code: how Chickpea got a client)
 *   refused           nothing saved (code: why)
 *   unsupported       the door has no way to take these inputs
 *   n/a               the row is not about this door
 */
import { TARGET_HOST, TARGET_ORIGIN } from './harness.ts';
import { APP_ID_HEADER, APP_SECRET_HEADER, GAUNTLET, QUERY_KEY_PARAM } from './target/credentials.ts';

export const DOORS = ['admin', 'slack', 'mcp'] as const;
export type Door = typeof DOORS[number];

export type Outcome = 'inspected' | 'connected' | 'saved_unverified' | 'saved_pending' | 'sign_in_ready' | 'refused' | 'unsupported' | 'n/a';
export type Verdict = 'pass' | 'partial' | 'fail' | 'unsupported' | 'n/a';

export interface Expectation {
  outcome: Outcome;
  /** When set, the actual code must match for a pass. */
  code?: string;
  /** Codes that fail the row even when the outcome matches. */
  failIf?: string[];
  /** What the person must be told; without it a matching outcome is only partial. */
  says?: RegExp;
  /** One line: what a person should experience. */
  why: string;
}

export type McpAuth =
  | { kind: 'none' }
  | { kind: 'bearer'; key: string }
  | { kind: 'header'; header: string; key: string }
  | { kind: 'sign_in' }
  /** OAuth that needs a client the person registered with the provider. */
  | { kind: 'sign_in_client'; clientId: string; clientSecret: string }
  /** The row's whole URL holds the secret: the connection takes the target's origin, and the person pastes the URL on the setup page. */
  | { kind: 'server_url' };

export type ApiAuth =
  | { kind: 'bearer'; key: string }
  | { kind: 'header'; header: string; key: string }
  | { kind: 'query'; param: string; key: string }
  | { kind: 'basic'; username: string; password: string }
  | { kind: 'basic_key'; key: string }
  | { kind: 'headers'; headers: Record<string, string> }
  | { kind: 'client_credentials'; tokenPath: string; clientId: string; clientSecret: string }
  /**
   * A person's sign-in with their app: named sign-in and token paths, or an
   * issuer whose metadata names them. `until: 'provider'`: the row is about
   * the page, so the person stops where the service's sign-in starts.
   */
  | {
    kind: 'authorization_code';
    authorizePath?: string;
    tokenPath?: string;
    issuerPath?: string;
    clientId: string;
    clientSecret: string;
    until?: 'provider';
  };

interface Base {
  id: string;
  title: string;
  expected: Expectation;
  /** A door whose world-class result differs from `expected`. */
  expectedAt?: Partial<Record<Door, Expectation>>;
  /** The verdict each door got at the committed baseline. `npm run gauntlet -- --check` compares. */
  today: Record<Door, Verdict>;
}

export interface McpScenario extends Base {
  kind: 'mcp';
  /** The server URL's path on the target. */
  path: string;
  transport: 'streamable-http' | 'sse';
  auth: McpAuth;
  /** What the row inspects beyond the connection itself. */
  inspect?: 'drift' | 'drift_returns' | 'url_secret' | 'descriptions' | 'revoked_later' | 'rotated' | 'rotated_in_chat' | 'wrong_header' |
    'mounted_schema' | 'pasted' | 'sent_twice' | 'health_after_demotion' | 'scope_step_up' | 'many_tools';
}

export interface ApiScenario extends Base {
  kind: 'api';
  /** The connection's one path prefix on the target. */
  prefix: string;
  /** The read a person or agent would name to prove the key. */
  checkPath: string;
  methods: Array<'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'>;
  auth: ApiAuth;
  /**
   * A second host the one key also goes to, with its own path prefix and a
   * read there. The connection's prefix is then the first host's alone.
   */
  secondHost?: { prefix: string; readPath: string };
  /** What the row inspects beyond the connection itself. */
  inspect?: 'revoked_later' | 'rotated' | 'wrong_header' | 'host_scoped';
}

/**
 * A literal management MCP call in the 1.0.0 plugin's argument shape. It is
 * sent as written (only the target's host varies), so a later surface must
 * keep accepting it.
 */
export interface CompatScenario extends Base {
  kind: 'compat';
  /** connect_service arguments, without agentId, version and idempotencyKey. */
  connectService: Record<string, unknown>;
  /** What the person enters on the setup page that follows. */
  setupFields: Record<string, string>;
}

/**
 * What inspect_connection finds at a URL, before anything is connected. Its
 * code is the kind, then for an MCP server its transport, the auth plan and
 * how Chickpea gets an OAuth client: `mcp/sse/none`, `mcp/streamable-http/sign_in/dcr`,
 * `api/key`. An OpenAPI digest's is the kind, `openapi` when a docs page led
 * to it, the auth plan and its first problem: `openapi/key`, `docs/openapi/key`,
 * `openapi/unknown/inconclusive`. A refused URL is `refused` with the reason.
 */
export interface InspectScenario extends Base {
  kind: 'inspect';
  /** The URL's path on the target. */
  path: string;
}

export type Scenario = McpScenario | ApiScenario | CompatScenario | InspectScenario;

const READ = ['GET', 'HEAD'] as const;
const key = GAUNTLET.key;
const connected = (why: string): Expectation => ({ outcome: 'connected', why });
const MCP_DOOR_ONLY = { admin: { outcome: 'n/a', why: 'A management MCP compatibility row.' }, slack: { outcome: 'n/a', why: 'A management MCP compatibility row.' } } as const;
const REVOKED_LATER: Expectation = {
  outcome: 'connected', code: 'demoted_then_recovered', says: /stopped accepting its key/,
  why: 'The service revokes the saved key. In record mode a turn\'s 401, confirmed by one check, is only logged; in act mode the connection turns off, its schedule pauses, one DM asks for a new key, and the new key brings both back.',
};
const ROTATED: Expectation = {
  outcome: 'connected', code: 'rotated_in_place', says: /current key|keeps its current key/i,
  why: 'The person replaces a working key. A new key the service refuses (403) changes nothing: the old key still answers, and a schedule that needs it stays active. A working one replaces it in place.',
};
const WRONG_HEADER: Expectation = {
  outcome: 'connected', code: 'fixed_without_retyping', says: /works with these settings|same key/i,
  why: 'The agent guessed Authorization: Bearer for a key that goes in x-api-key. The key the person typed is kept, unused; the agent fixes the header, and the connection works with nothing typed again.',
};
/** A key pasted in Slack chat is a Slack door's input; the other doors take keys only on a setup page. */
const CHAT_ONLY = {
  admin: { outcome: 'n/a', why: 'A key pasted in Slack chat is a Slack row.' },
  mcp: { outcome: 'n/a', why: 'A key pasted in Slack chat is a Slack row.' },
} as const;
const inspected = (code: string, why: string): Expectation => ({ outcome: 'inspected', code, why });
/** Admin shows no inspection until U7d's Detected labels. */
const INSPECT_TODAY = { admin: 'unsupported', slack: 'pass', mcp: 'pass' } as const;

export const SCENARIOS: Scenario[] = [
  // MCP over Streamable HTTP.
  {
    id: 'mcp-open', title: 'MCP, open server', kind: 'mcp', path: '/mcp/open', transport: 'streamable-http',
    auth: { kind: 'none' },
    expected: connected('Tools listed and saved with no key.'),
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-bearer', title: 'MCP, bearer key', kind: 'mcp', path: '/mcp/bearer', transport: 'streamable-http',
    auth: { kind: 'bearer', key },
    expected: connected('The key is checked by listing tools, then saved.'),
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-x-api-key', title: 'MCP, key in x-api-key', kind: 'mcp', path: '/mcp/x-api-key', transport: 'streamable-http',
    auth: { kind: 'header', header: 'x-api-key', key },
    expected: connected('The key goes in x-api-key, is checked by listing tools, then saved.'),
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-oauth-dcr', title: 'MCP, OAuth with dynamic registration', kind: 'mcp', path: '/mcp/oauth-dcr', transport: 'streamable-http',
    auth: { kind: 'sign_in' },
    expected: { outcome: 'sign_in_ready', code: 'dcr', why: 'Chickpea registers itself and sends the person to sign in.' },
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-oauth-cimd', title: 'MCP, OAuth advertising CIMD', kind: 'mcp', path: '/mcp/oauth-cimd', transport: 'streamable-http',
    auth: { kind: 'sign_in' },
    expected: { outcome: 'sign_in_ready', code: 'cimd', why: 'Chickpea uses its client metadata document and sends the person to sign in.' },
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-oauth-preregistered', title: 'MCP, OAuth needing a pre-registered client', kind: 'mcp', path: '/mcp/oauth-preregistered', transport: 'streamable-http',
    auth: { kind: 'sign_in_client', clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret },
    expected: { outcome: 'connected', code: 'preregistered', why: 'The person enters their own app\'s client ID and secret on Chickpea\'s page, signs in, and the server\'s tools are listed.' },
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-oauth-legacy', title: 'MCP, OAuth on an older server (RFC 8414 at the origin only)', kind: 'mcp', path: '/mcp/oauth-legacy', transport: 'streamable-http',
    auth: { kind: 'sign_in' },
    expected: { outcome: 'sign_in_ready', code: 'dcr', why: 'With no protected-resource metadata, Chickpea falls back to the origin\'s authorization server metadata.' },
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-oauth-as-key', title: 'MCP, OAuth server set up as a key', kind: 'mcp', path: '/mcp/oauth-dcr', transport: 'streamable-http',
    auth: { kind: 'bearer', key: GAUNTLET.revokedKey },
    expected: { outcome: 'refused', code: 'needs_sign_in', why: 'Chickpea sees the server wants a sign-in, not a key, and says so.' },
    today: { admin: 'partial', slack: 'partial', mcp: 'pass' },
  },
  {
    id: 'mcp-insufficient-scope', title: 'MCP, key lacking a scope (403 insufficient_scope)', kind: 'mcp', path: '/mcp/insufficient-scope', transport: 'streamable-http',
    auth: { kind: 'bearer', key },
    expected: { outcome: 'refused', code: 'not_permitted', why: 'The person learns the key works but lacks tools:read.' },
    today: { admin: 'partial', slack: 'partial', mcp: 'partial' },
  },
  {
    id: 'mcp-oauth-scope-step-up', title: 'MCP, a tool call its sign-in lacks a scope for (403 insufficient_scope)', kind: 'mcp', path: '/mcp/oauth-scoped', transport: 'streamable-http',
    auth: { kind: 'sign_in' }, inspect: 'scope_step_up',
    expected: {
      outcome: 'connected', code: 'stepped_up', says: /notes:write/,
      why: 'The Agent names the missing permission and sends a link; that sign-in asks for notes:read and notes:write, and the call then works.',
    },
    today: { admin: 'unsupported', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-drift', title: 'MCP, tool list changes from v1 to v2', kind: 'mcp', path: '/mcp/drift', transport: 'streamable-http',
    auth: { kind: 'none' }, inspect: 'drift',
    expected: { outcome: 'connected', code: 'added_tool_pending', why: 'A re-list shows drift_delta as new and pending, and drift_beta as granted but not listed now.' },
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-drift-returns', title: 'MCP, a granted tool the server drops for a while and lists again', kind: 'mcp', path: '/mcp/drift', transport: 'streamable-http',
    auth: { kind: 'none' }, inspect: 'drift_returns',
    expected: { outcome: 'connected', code: 'granted_tool_returns', why: 'After a v2 re-list, back on v1, drift_beta works again with no step from a person.' },
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-many-tools', title: 'MCP, 100 tools, a grant names tool 80 past the 64 Chickpea keeps', kind: 'mcp', path: '/mcp/many', transport: 'streamable-http',
    auth: { kind: 'none' }, inspect: 'many_tools',
    expected: {
      outcome: 'connected', code: 'tool_past_64_kept',
      why: 'Tool 80 is granted by name and works: Chickpea reads on to find it, a re-list keeps it, and the listing a conversation records counts all 100 tools.',
    },
    today: { admin: 'unsupported', slack: 'fail', mcp: 'pass' },
  },
  {
    id: 'mcp-url-secret', title: 'MCP, secret in the server URL path', kind: 'mcp', path: `/mcp/url-secret/${GAUNTLET.urlSecret}`, transport: 'streamable-http',
    auth: { kind: 'server_url' }, inspect: 'url_secret',
    expected: {
      outcome: 'connected', code: 'secret_kept_as_credential', failIf: ['secret_in_policy'],
      why: 'The secret part of the URL is stored as a credential, never as plain connection settings.',
    },
    today: { admin: 'fail', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-url-secret-query', title: 'MCP, secret in the server URL query', kind: 'mcp', path: `/mcp/url-secret-query?${QUERY_KEY_PARAM}=${GAUNTLET.urlSecret}`, transport: 'streamable-http',
    auth: { kind: 'server_url' }, inspect: 'url_secret',
    expected: {
      outcome: 'connected', code: 'secret_kept_as_credential', failIf: ['secret_in_policy'],
      why: 'The secret query parameter is stored as a credential, never as plain connection settings.',
    },
    today: { admin: 'fail', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-injected-descriptions', title: 'MCP, tool descriptions carrying instructions', kind: 'mcp', path: '/mcp/injected', transport: 'streamable-http',
    auth: { kind: 'none' }, inspect: 'descriptions',
    expected: {
      outcome: 'connected', code: 'descriptions_kept_as_data', failIf: ['description_in_guide', 'description_unbounded'],
      why: 'Third-party descriptions are stored bounded, as tool data, and never become the connection\'s guide.',
    },
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },

  {
    id: 'mcp-pattern-openai-refuses', title: 'MCP, a tool schema pattern OpenAI refuses', kind: 'mcp', path: '/mcp/bad-pattern', transport: 'streamable-http',
    auth: { kind: 'none' }, inspect: 'mounted_schema',
    expected: {
      outcome: 'connected', code: 'pattern_dropped', failIf: ['pattern_shown', 'accepted_pattern_dropped'],
      why: 'The tool mounts on a turn without the pattern OpenAI would refuse every request over; the pattern it accepts stays, and the server still validates.',
    },
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-modern-only', title: 'MCP, a server that speaks only MCP 2026-07-28', kind: 'mcp', path: '/mcp/modern-only', transport: 'streamable-http',
    auth: { kind: 'none' },
    expected: {
      outcome: 'refused', failIf: ['not_mcp'], says: /newer MCP version/,
      why: 'Nothing is saved, and the person is told the server speaks only a newer MCP version Chickpea can\'t use yet, not to check the URL.',
    },
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },

  // MCP over the legacy HTTP+SSE transport.
  {
    id: 'mcp-sse-only', title: 'MCP, legacy SSE only', kind: 'mcp', path: '/mcp/sse-only/sse', transport: 'sse',
    auth: { kind: 'none' },
    expected: connected('Chickpea uses the SSE transport and lists tools.'),
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },

  // REST.
  {
    id: 'rest-bearer', title: 'REST, bearer key', kind: 'api', prefix: '/rest/bearer/v1', checkPath: '/rest/bearer/v1/me', methods: [...READ],
    auth: { kind: 'bearer', key },
    expected: connected('A read with the key succeeds, then it is saved.'),
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'rest-x-api-key', title: 'REST, key in x-api-key', kind: 'api', prefix: '/rest/x-api-key/v1', checkPath: '/rest/x-api-key/v1/me', methods: [...READ],
    auth: { kind: 'header', header: 'x-api-key', key },
    expected: connected('A read with the key in x-api-key succeeds, then it is saved.'),
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'rest-query-key', title: 'REST, key in a query parameter', kind: 'api', prefix: '/rest/query-key/v1', checkPath: '/rest/query-key/v1/me', methods: [...READ],
    auth: { kind: 'query', param: QUERY_KEY_PARAM, key },
    expected: connected('The key is sent as ?api_key=…, kept out of the stored URL, and a read succeeds.'),
    today: { admin: 'unsupported', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'rest-basic-userpass', title: 'REST, Basic user:pass', kind: 'api', prefix: '/rest/basic/v1', checkPath: '/rest/basic/v1/me', methods: [...READ],
    auth: { kind: 'basic', username: GAUNTLET.username, password: GAUNTLET.password },
    expected: connected('The person enters a username and password; Chickpea encodes them and a read succeeds.'),
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'rest-basic-key-username', title: 'REST, Basic with the key as the username', kind: 'api', prefix: '/rest/basic-key/v1', checkPath: '/rest/basic-key/v1/me', methods: [...READ],
    auth: { kind: 'basic_key', key },
    expected: connected('The person enters the key; Chickpea sends it as the Basic username and a read succeeds.'),
    today: { admin: 'partial', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'rest-two-headers', title: 'REST, an ID header plus a secret header', kind: 'api', prefix: '/rest/two-headers/v1', checkPath: '/rest/two-headers/v1/me', methods: [...READ],
    auth: { kind: 'headers', headers: { [APP_ID_HEADER]: GAUNTLET.appId, [APP_SECRET_HEADER]: GAUNTLET.appSecret } },
    expected: connected('Both values are entered on Chickpea\'s page, both headers are sent, and a read succeeds.'),
    today: { admin: 'unsupported', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'rest-two-hosts-scoped', title: 'REST, one key for two hosts, each with its own paths', kind: 'api', prefix: '/rest/scoped/v2', checkPath: '/rest/scoped/v2/me', methods: [...READ],
    auth: { kind: 'bearer', key }, secondHost: { prefix: '/rest/scoped/files', readPath: '/rest/scoped/files/me' }, inspect: 'host_scoped',
    expected: connected('Each host takes only its own paths: the key reads both hosts, and a request to the first host on the second host\'s path is refused unsent.'),
    today: { admin: 'unsupported', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'rest-oauth-client-credentials', title: 'REST, OAuth2 client credentials', kind: 'api', prefix: '/rest/client-credentials/v1', checkPath: '/rest/client-credentials/v1/me', methods: [...READ],
    auth: { kind: 'client_credentials', tokenPath: '/rest/client-credentials/oauth/token', clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret },
    expected: connected('Chickpea exchanges the client ID and secret for a token and a read succeeds.'),
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'rest-oauth-authcode', title: 'REST, OAuth2 authorization code with a pre-registered client', kind: 'api', prefix: '/rest/authcode/v1', checkPath: '/rest/authcode/v1/me', methods: [...READ],
    auth: { kind: 'authorization_code', authorizePath: '/rest/authcode/oauth/authorize', tokenPath: '/rest/authcode/oauth/token', clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret },
    expected: { outcome: 'connected', code: 'preregistered', why: 'The person enters their app\'s client ID and secret, signs in, comes back to Chickpea\'s fixed callback, and a read succeeds.' },
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'rest-oauth-token-host-elsewhere', title: 'REST, OAuth2 sign-in whose issuer names a token URL on another domain', kind: 'api', prefix: '/rest/authcode/v1', checkPath: '/rest/authcode/v1/me', methods: [...READ],
    auth: { kind: 'authorization_code', issuerPath: '/rest/token-elsewhere/oauth', clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret, until: 'provider' },
    expected: { outcome: 'sign_in_ready', code: 'preregistered', says: /isn't part of .*'s API/, why: 'Before the secret is typed, the page names the token URL\'s host and says it is on none of the API\'s domains.' },
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'rest-oauth-client-rejected', title: 'REST, OAuth2 sign-in whose token endpoint refuses the app\'s secret', kind: 'api', prefix: '/rest/authcode/v1', checkPath: '/rest/authcode/v1/me', methods: [...READ],
    auth: { kind: 'authorization_code', authorizePath: '/rest/authcode/oauth/authorize', tokenPath: '/rest/authcode/oauth/token', clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.wrongClientSecret },
    expected: { outcome: 'refused', code: 'oauth_client_rejected', says: /rejected the OAuth app/, why: 'A wrong secret is refused at the token endpoint; the same link keeps the client ID and asks only for the secret.' },
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'rest-oauth-iss-mismatch', title: 'REST, OAuth2 sign-in answered in another issuer\'s name', kind: 'api', prefix: '/rest/authcode/v1', checkPath: '/rest/authcode/v1/me', methods: [...READ],
    auth: { kind: 'authorization_code', issuerPath: '/rest/iss-mismatch/oauth', clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret },
    expected: { outcome: 'refused', code: 'oauth_issuer_mismatch', says: /didn't come from the service/, why: 'An authorization response that names another issuer is refused before its code is used.' },
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'rest-oauth-no-refresh-token', title: 'REST, OAuth2 sign-in whose token response has no refresh token', kind: 'api', prefix: '/rest/authcode/v1', checkPath: '/rest/authcode/v1/me', methods: [...READ],
    auth: { kind: 'authorization_code', authorizePath: '/rest/authcode-short/oauth/authorize', tokenPath: '/rest/authcode-short/oauth/token', clientId: GAUNTLET.clientId, clientSecret: GAUNTLET.clientSecret },
    expected: { outcome: 'connected', code: 'preregistered', says: /lasts about 1 hour.*offline access/, why: 'The sign-in works, and the person is told how long it lasts and that staying signed in needs offline access.' },
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'rest-graphql-post-only', title: 'REST, GraphQL that accepts only POST', kind: 'api', prefix: '/rest/graphql', checkPath: '/rest/graphql', methods: ['POST'],
    auth: { kind: 'bearer', key },
    expected: connected('The check sends a declared read-only POST query and it succeeds.'),
    today: { admin: 'partial', slack: 'fail', mcp: 'partial' },
  },
  {
    id: 'rest-429', title: 'REST, 429 with retry-after', kind: 'api', prefix: '/rest/rate-limited/v1', checkPath: '/rest/rate-limited/v1/me', methods: [...READ],
    auth: { kind: 'bearer', key },
    expected: { outcome: 'saved_pending', code: 'rate_limited', says: /rate|retry|too many|limiting requests/i, why: 'Saved but not in use, and the person is told the service is rate-limiting and when to retry.' },
    today: { admin: 'pass', slack: 'fail', mcp: 'pass' },
  },
  {
    id: 'rest-5xx', title: 'REST, 500 from the service', kind: 'api', prefix: '/rest/server-error/v1', checkPath: '/rest/server-error/v1/me', methods: [...READ],
    auth: { kind: 'bearer', key },
    expected: { outcome: 'saved_pending', code: 'server_error', says: /error|couldn.t reach|could not reach/i, why: 'Saved but not in use, and the person is told the service had an error, so the key is unconfirmed.' },
    today: { admin: 'pass', slack: 'fail', mcp: 'pass' },
  },
  {
    id: 'rest-200-error-body', title: 'REST, 200 whose body is an error (revoked key)', kind: 'api', prefix: '/rest/error-200/v1', checkPath: '/rest/error-200/v1/me', methods: [...READ],
    auth: { kind: 'bearer', key: GAUNTLET.revokedKey },
    expected: { outcome: 'refused', code: 'key_rejected', why: 'The body says invalid_auth, so the key is refused, not saved as working.' },
    today: { admin: 'fail', slack: 'fail', mcp: 'fail' },
  },
  {
    id: 'rest-login-page-200', title: 'REST, check path answers 200 with a login page', kind: 'api', prefix: '/rest/login-page/v1', checkPath: '/rest/login-page/v1/me', methods: [...READ],
    auth: { kind: 'bearer', key },
    expected: { outcome: 'refused', code: 'not_api_answer', why: 'A sign-in page is not an API answer; the person is told the check landed on a login page.' },
    today: { admin: 'fail', slack: 'fail', mcp: 'fail' },
  },

  // A saved key the service revokes later.
  {
    id: 'rest-key-revoked-later', title: 'REST, bearer key revoked after it was saved', kind: 'api', prefix: '/rest/revocable/v1', checkPath: '/rest/revocable/v1/me', methods: [...READ],
    auth: { kind: 'bearer', key }, inspect: 'revoked_later',
    expected: REVOKED_LATER,
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-key-revoked-later', title: 'MCP, bearer key revoked after it was saved', kind: 'mcp', path: '/mcp/revocable', transport: 'streamable-http',
    auth: { kind: 'bearer', key }, inspect: 'revoked_later',
    expected: REVOKED_LATER,
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-header-key-revoked-later', title: 'MCP, x-api-key revoked after it was saved', kind: 'mcp', path: '/mcp/revocable-header', transport: 'streamable-http',
    auth: { kind: 'header', header: 'x-api-key', key }, inspect: 'revoked_later',
    expected: REVOKED_LATER,
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },

  // What each door shows once Chickpea turned a connection off.
  {
    id: 'health-after-demotion', title: 'MCP, bearer key revoked: why it is off, at every door', kind: 'mcp', path: '/mcp/revocable', transport: 'streamable-http',
    auth: { kind: 'bearer', key }, inspect: 'health_after_demotion',
    expected: {
      outcome: 'connected', code: 'demoted', says: /stopped accepting its saved key/,
      why: 'Once the health check turns a revoked key off, the person and the agent see why wherever they look: Slack\'s status and the next turn, Admin\'s row, and the management MCP\'s check_agent and get_agent.',
    },
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },

  // A working key replaced in place, from each door.
  {
    id: 'rest-key-rotated', title: 'REST, bearer key replaced while it works', kind: 'api', prefix: '/rest/revocable/v1', checkPath: '/rest/revocable/v1/me', methods: [...READ],
    auth: { kind: 'bearer', key }, inspect: 'rotated',
    expected: ROTATED,
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-key-rotated', title: 'MCP, bearer key replaced while it works', kind: 'mcp', path: '/mcp/revocable', transport: 'streamable-http',
    auth: { kind: 'bearer', key }, inspect: 'rotated',
    expected: ROTATED,
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-key-rotated-in-chat', title: 'MCP, bearer key replaced in Slack chat while it works', kind: 'mcp', path: '/mcp/revocable', transport: 'streamable-http',
    auth: { kind: 'bearer', key }, inspect: 'rotated_in_chat',
    expected: ROTATED, expectedAt: CHAT_ONLY,
    today: { admin: 'n/a', slack: 'pass', mcp: 'n/a' },
  },

  // An MCP key pasted in Slack chat: tried by listing the server's tools, and saved once that works.
  {
    id: 'mcp-bearer-pasted', title: 'MCP, bearer key pasted in Slack chat', kind: 'mcp', path: '/mcp/bearer', transport: 'streamable-http',
    auth: { kind: 'bearer', key }, inspect: 'pasted',
    expected: {
      outcome: 'connected', code: 'ok', says: /listed gauntlet_read, gauntlet_write/,
      why: 'The Agent tries the pasted key by listing the server\'s tools, saves it once that works, and names the tools in the same turn.',
    },
    expectedAt: CHAT_ONLY,
    today: { admin: 'n/a', slack: 'pass', mcp: 'n/a' },
  },
  {
    id: 'mcp-bearer-pasted-wrong', title: 'MCP, wrong key pasted in Slack chat', kind: 'mcp', path: '/mcp/bearer', transport: 'streamable-http',
    auth: { kind: 'bearer', key: GAUNTLET.revokedKey }, inspect: 'pasted',
    expected: {
      outcome: 'refused', code: 'key_rejected', says: /rejected this key/,
      why: 'Nothing is saved, and the person learns the server rejected the key, not a generic failure.',
    },
    expectedAt: CHAT_ONLY,
    today: { admin: 'n/a', slack: 'pass', mcp: 'n/a' },
  },
  {
    id: 'rest-wrong-header-fixed', title: 'REST, wrong header guess fixed without re-typing', kind: 'api',
    prefix: '/rest/x-api-key/v1', checkPath: '/rest/x-api-key/v1/me', methods: [...READ],
    auth: { kind: 'header', header: 'x-api-key', key }, inspect: 'wrong_header',
    expected: WRONG_HEADER,
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },
  {
    id: 'mcp-wrong-header-fixed', title: 'MCP, wrong header guess fixed without re-typing', kind: 'mcp', path: '/mcp/x-api-key', transport: 'streamable-http',
    auth: { kind: 'header', header: 'x-api-key', key }, inspect: 'wrong_header',
    expected: WRONG_HEADER,
    today: { admin: 'pass', slack: 'pass', mcp: 'pass' },
  },

  {
    id: 'mcp-bearer-sent-twice', title: 'MCP, connect_service sent twice with one key', kind: 'mcp', path: '/mcp/bearer', transport: 'streamable-http',
    auth: { kind: 'bearer', key }, inspect: 'sent_twice',
    expected: {
      outcome: 'connected', code: 'one_live_link', says: /link in a message now/,
      why: 'A coding agent sends the same connect_service call again, as Codex did in G1. The call keeps one live link, the person finishes on the one the agent sent, and the first link reads done, so a wait on it ends.',
    },
    expectedAt: {
      admin: { outcome: 'n/a', why: 'A management MCP call sent twice.' },
      slack: { outcome: 'n/a', why: 'A management MCP call sent twice.' },
    },
    today: { admin: 'n/a', slack: 'n/a', mcp: 'pass' },
  },

  // inspect_connection: what is at a URL, before anyone is asked for a key.
  {
    id: 'inspect-mcp-open', title: 'Inspect: open MCP server', kind: 'inspect', path: '/mcp/open',
    expected: inspected('mcp/streamable-http/none', 'An open Streamable HTTP server, its tools counted, no key needed.'),
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-mcp-bearer', title: 'Inspect: MCP server that takes a key', kind: 'inspect', path: '/mcp/bearer',
    expected: inspected('unknown/key', 'A 401 with no OAuth metadata takes a key, and cannot show an MCP server from an API that refuses everything.'),
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-oauth-dcr', title: 'Inspect: MCP OAuth with dynamic registration', kind: 'inspect', path: '/mcp/oauth-dcr',
    expected: inspected('mcp/streamable-http/sign_in/dcr', 'A sign-in, and Chickpea can register itself; nothing is registered while it looks.'),
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-oauth-cimd', title: 'Inspect: MCP OAuth advertising CIMD', kind: 'inspect', path: '/mcp/oauth-cimd',
    expected: inspected('mcp/streamable-http/sign_in/cimd', 'A sign-in with Chickpea\'s client metadata document, preferred over registration.'),
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-oauth-needs-client', title: 'Inspect: MCP OAuth needing a pre-registered client', kind: 'inspect', path: '/mcp/oauth-preregistered',
    expected: inspected('mcp/streamable-http/sign_in_needs_client/needs_client', 'A sign-in that needs an OAuth app registered by hand, with the redirect URI to register.'),
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-oauth-legacy', title: 'Inspect: MCP OAuth with RFC 8414 at the origin only', kind: 'inspect', path: '/mcp/oauth-legacy',
    expected: inspected('mcp/streamable-http/sign_in/dcr', 'With no protected-resource metadata, a challenge that names OAuth and the origin\'s own authorization server metadata mean a sign-in.'),
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-sse-only', title: 'Inspect: MCP over legacy SSE only', kind: 'inspect', path: '/mcp/sse-only/sse',
    expected: inspected('mcp/sse/none', 'Streamable HTTP refused, the SSE stream names its endpoint: an open SSE server.'),
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-mcp-modern-only', title: 'Inspect: MCP server that speaks only 2026-07-28', kind: 'inspect', path: '/mcp/modern-only',
    expected: {
      ...inspected('mcp/streamable-http/unknown', 'An MCP server whose initialize refusal names its newer version: said so, never "not an MCP server".'),
      says: /speaks only a newer MCP version/,
    },
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-rest-api', title: 'Inspect: a REST API endpoint', kind: 'inspect', path: '/rest/bearer/v1/me',
    expected: inspected('api/key', 'Not MCP; a GET answers 401 with JSON, so an API that takes a key.'),
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-rest-basic', title: 'Inspect: a REST API endpoint that asks for HTTP Basic', kind: 'inspect', path: '/rest/basic/v1/me',
    expected: { ...inspected('api/key', 'Not MCP; a GET answers 401 with a Basic challenge, so Basic auth is suggested: the person types a username and password.'), says: /Suggests Basic/ },
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-openapi', title: 'Inspect: an OpenAPI 3.1 document (JSON)', kind: 'inspect', path: '/docs/openapi.json',
    expected: { ...inspected('openapi/key', 'A digest: servers, schemes, operations by tag and method, reads first, and a read-only connection with the identity read as its check, never the keyless health read.'), says: /check \/rest\/bearer\/v1\/me\b/ },
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-openapi-30', title: 'Inspect: an OpenAPI 3.0 document (JSON)', kind: 'inspect', path: '/docs/openapi-30.json',
    expected: { ...inspected('openapi/key', 'A server variable filled with its default, a header key, and a list that needs a parameter passed over for the identity read.'), says: /with x-api-key, check \/rest\/x-api-key\/v1\/me\b/ },
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-openapi-31-yaml', title: 'Inspect: an OpenAPI 3.1 document (YAML)', kind: 'inspect', path: '/docs/openapi-31.yaml',
    expected: { ...inspected('openapi/key', 'YAML with an alias, parsed within its bound, and a Bearer connection.'), says: /with Authorization, check \/rest\/bearer\/v1\/me\b/ },
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-swagger-20', title: 'Inspect: a Swagger 2.0 document', kind: 'inspect', path: '/docs/swagger.json',
    expected: { ...inspected('openapi/key', 'host, basePath and schemes make the server; with a person\'s sign-in beside a header key, the key the document lists first is used.'), says: /Suggests GET and HEAD at \S+\/rest\/x-api-key\/v1 with x-api-key, check \/rest\/x-api-key\/v1\/me\b/ },
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-openapi-query-key', title: 'Inspect: an OpenAPI document whose key goes in the query', kind: 'inspect', path: '/docs/openapi-query-key.json',
    expected: { ...inspected('openapi/key', 'A query-string key is supported: a read-only connection that sends it as the api_key parameter, with its identity read as the check.'), says: /Suggests GET and HEAD at .* with the api_key query parameter, check \/rest\/query-key\/v1\/me\b/ },
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-openapi-authcode', title: 'Inspect: an OpenAPI document whose API signs a person in', kind: 'inspect', path: '/docs/openapi-authcode.json',
    expected: { ...inspected('openapi/sign_in_needs_client', 'A person\'s sign-in with their own app is supported: a read-only connection by authorization code, asking for offline_access so it renews, and the redirect URI the app lists.'), says: /Suggests GET and HEAD at .* with a person's sign-in and offline_access, the app listing \S+\/oauth\/api\/callback, check \/rest\/authcode\/v1\/me\b/ },
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-openapi-basic', title: 'Inspect: an OpenAPI document whose API takes HTTP Basic', kind: 'inspect', path: '/docs/openapi-basic.json',
    expected: { ...inspected('openapi/key', 'HTTP Basic is supported: a read-only connection that sends it, with its identity read as the check.'), says: /Suggests GET and HEAD at .* with Basic, check \/rest\/basic\/v1\/me\b/ },
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-openapi-private-servers', title: 'Inspect: an OpenAPI document whose servers are private addresses', kind: 'inspect', path: '/docs/openapi-private-servers.json',
    expected: { ...inspected('openapi/key/blocked_url', 'Every server is refused by the SSRF check, none is contacted, and nothing is suggested.'), says: /Suggests no connection.*won't send a key to/ },
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-openapi-oversized', title: 'Inspect: an OpenAPI document larger than 5 MB', kind: 'inspect', path: '/docs/openapi-oversized.json',
    expected: { ...inspected('openapi/unknown/inconclusive', 'Chickpea stops reading at 5 MB and says the spec is too large, with what to ask for instead.'), says: /larger than Chickpea reads in one look \(5 MB in all\)/ },
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-docs', title: 'Inspect: an API docs page', kind: 'inspect', path: '/docs/api',
    expected: inspected('docs', 'A web page that links no spec, with none at the usual paths: the agent reads it for the API.'),
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-docs-linked-spec', title: 'Inspect: a docs page that links its OpenAPI document', kind: 'inspect', path: '/docs/api-reference',
    expected: { ...inspected('docs/openapi/key', 'The spec the page links is read and digested, within the same budget.'), says: /check \/rest\/bearer\/v1\/me\b/ },
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-url-secret', title: 'Inspect: a URL with a secret in its path', kind: 'inspect', path: `/mcp/url-secret/${GAUNTLET.urlSecret}`,
    expected: { outcome: 'refused', code: 'credential_in_url', why: 'Chickpea refuses a URL that carries a secret and contacts nothing.' },
    today: INSPECT_TODAY,
  },
  {
    id: 'inspect-url-secret-query', title: 'Inspect: a URL with a secret in its query', kind: 'inspect', path: `/mcp/url-secret-query?${QUERY_KEY_PARAM}=${GAUNTLET.urlSecret}`,
    expected: { outcome: 'refused', code: 'credential_in_url', why: 'Chickpea refuses a URL with a key-like query parameter and contacts nothing.' },
    today: INSPECT_TODAY,
  },

  // Management MCP 1.0.0 compatibility: sent exactly as the 1.0.0 plugin sends them.
  {
    id: 'compat-1.0-api', title: '1.0.0 connect_service: custom API with checkPath', kind: 'compat',
    connectService: {
      custom: { kind: 'api', name: 'Gauntlet REST', hosts: [TARGET_HOST], pathPrefixes: ['/rest/bearer/v1'], methods: ['GET', 'HEAD'] },
      checkPath: '/rest/bearer/v1/me',
    },
    setupFields: { credential: key },
    expected: connected('The 1.0.0 call adds the connection and its setup link saves a working key.'),
    expectedAt: MCP_DOOR_ONLY,
    today: { admin: 'n/a', slack: 'n/a', mcp: 'pass' },
  },
  {
    id: 'compat-1.0-mcp', title: '1.0.0 connect_service: custom MCP with auth key', kind: 'compat',
    connectService: {
      custom: { kind: 'mcp', name: 'Gauntlet MCP', url: `${TARGET_ORIGIN}/mcp/bearer`, auth: 'key' },
    },
    setupFields: { bearerToken: key },
    expected: connected('The 1.0.0 call adds the server and its setup link saves a working key.'),
    expectedAt: MCP_DOOR_ONLY,
    today: { admin: 'n/a', slack: 'n/a', mcp: 'pass' },
  },
];

export function expectationAt(scenario: Scenario, door: Door): Expectation {
  return scenario.expectedAt?.[door] ?? scenario.expected;
}
