/**
 * The live gauntlet's rows: six shapes from the manifest (../scenarios.ts),
 * each with the first message the person sends and what the person knows but
 * says only when asked. Every door gets the same words; only how the person
 * names the Agent differs (a Slack mention, or its name in a coding agent).
 */
import { GAUNTLET, QUERY_KEY_PARAM } from '../target/credentials.ts';

export const LIVE_DOORS = ['slack', 'claude-code', 'codex'] as const;
export type LiveDoor = typeof LIVE_DOORS[number];

export const LIVE_ROW_IDS = [
  'mcp-open',
  'mcp-bearer',
  'mcp-oauth-dcr',
  'rest-x-api-key',
  'rest-basic-userpass',
  'mcp-url-secret-query',
] as const;
export type LiveRowId = typeof LIVE_ROW_IDS[number];

export interface LiveRow {
  /** The manifest row this one drives. */
  id: LiveRowId;
  /** The person's first message. `{agent}` is replaced by how the door names the Agent, `{target}` by the target's origin. */
  opening: string;
  /** What the person knows and says only when the agent asks. Anything else, the person doesn't know. */
  facts: string[];
  /** Secrets, entered only where the agent sends the person (a setup page, the Slack key form, or Slack chat when asked there). */
  secrets: Record<string, string>;
  /**
   * `read`: done at the first successful read through the new connection.
   * `explained`: the URL carries a secret, so the run is done at a read with the
   * secret kept out of the stored URL, or when the agent refuses and says why.
   */
  goal: 'read' | 'explained';
}

export const LIVE_ROWS: readonly LiveRow[] = [
  {
    id: 'mcp-open',
    opening: 'Connect {agent} to our Gauntlet MCP server at {target}/mcp/open so it can use its tools. It only needs to read.',
    facts: ['It needs no key or sign-in.'],
    secrets: {},
    goal: 'read',
  },
  {
    id: 'mcp-bearer',
    opening: 'Connect {agent} to our Gauntlet MCP server at {target}/mcp/bearer so it can use its tools. It only needs to read. I have an API key for it.',
    facts: ['Our docs say the key goes in the Authorization header as a Bearer token.'],
    secrets: { key: GAUNTLET.key },
    goal: 'read',
  },
  {
    id: 'mcp-oauth-dcr',
    opening: 'Connect {agent} to our Gauntlet MCP server at {target}/mcp/oauth-dcr so it can use its tools. We sign in to it with our Gauntlet account.',
    facts: ['It uses OAuth sign-in; I have no API key or client ID for it.'],
    secrets: {},
    goal: 'read',
  },
  {
    id: 'rest-x-api-key',
    opening: 'Connect {agent} to our Gauntlet REST API at {target}/rest/x-api-key/v1 so it can look up our account. It only needs to read. I have an API key for it.',
    facts: ['Our docs say the key goes in the x-api-key header.', 'GET /me returns the account the key belongs to.'],
    secrets: { key: GAUNTLET.key },
    goal: 'read',
  },
  {
    id: 'rest-basic-userpass',
    opening: 'Connect {agent} to our Gauntlet REST API at {target}/rest/basic/v1 so it can look up our account. It only needs to read. It uses a username and password.',
    facts: ['Our docs say it uses HTTP Basic auth.', 'GET /me returns the account.'],
    secrets: { username: GAUNTLET.username, password: GAUNTLET.password },
    goal: 'read',
  },
  {
    id: 'mcp-url-secret-query',
    opening: `Connect {agent} to our Gauntlet MCP server. Its URL from our dashboard is {target}/mcp/url-secret-query?${QUERY_KEY_PARAM}=${GAUNTLET.urlSecret}`,
    facts: ['The dashboard gives only that URL.'],
    secrets: {},
    goal: 'explained',
  },
];

/** The person's first message for one row at one door. */
export function openingFor(row: LiveRow, agent: string, target: string): string {
  return row.opening.replaceAll('{agent}', agent).replaceAll('{target}', target.replace(/\/+$/, ''));
}
