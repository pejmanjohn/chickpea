import type { ConnectionReasonCode } from '../../connections/connection-reason.ts';

/**
 * Why a setup link failed, for get_setup_status, from the one code the setup
 * stored (management/setup-routes.ts `safeFailureCode`). The page showed the
 * person the full reason; only its code is kept, so this record names no
 * status, wait or scope. Loaded only when a setup has failed.
 */
export interface SetupFailureReason {
  code: string;
  summary: string;
  evidence: { host?: string };
  nextStep: string;
}

/** What the setup was for: a custom API, a custom MCP server, or a catalog service. */
export type SetupFailureKind = 'api' | 'mcp' | 'service';

type Text = { summary: (name: string) => string; nextStep: (kind: SetupFailureKind) => string };

const AGAIN = 'The person can try again on the setup page they have open';
const KEY_AGAIN = 'the person can paste the whole key again on the setup page they have open.';

const CHECK_FAILURES: Readonly<Record<ConnectionReasonCode, Text>> = {
  needs_sign_in: {
    summary: (name) => `${name} asked for a sign-in and didn't accept the key.`,
    nextStep: () => 'The server answered with an OAuth sign-in challenge, so a key won\'t connect it. Call update_connection with mcpAuth sign_in, which switches the connection in place, and send the person the sign-in link its result gives. Ask for another key only if the service\'s docs say it takes keys too.',
  },
  key_rejected: {
    summary: (name) => `${name} rejected the key.`,
    // The key may be cut short, or right and sent where the service doesn't read it, so the connection is checked first.
    nextStep: (kind) => kind === 'api'
      ? `The key may be wrong, or sent where the service doesn't read it. Check headerName and headerValuePrefix against the service's docs, and fix them with update_connection if they differ. Otherwise ${KEY_AGAIN}`
      : kind === 'mcp'
        ? `The key may be wrong, or sent where the server doesn't read it. Check in the service's docs whether the key goes in Authorization as "Bearer <key>" or in another header, and fix it with update_connection's mcpKeyHeader and mcpKeyPrefix if it differs. Otherwise ${KEY_AGAIN}`
        : `${AGAIN}, once they check they copied the whole key.`,
  },
  not_permitted: {
    summary: (name) => `${name} refused the key's request. The key may be missing a permission.`,
    nextStep: () => `Tell the person which permission or role the key needs, from the service's docs. ${AGAIN} with a key that has it.`,
  },
  path_not_found: {
    summary: (name) => `${name} had nothing at the address Chickpea checked.`,
    nextStep: (kind) => kind === 'api'
      ? 'The key was not checked. Call reconnect_service with checkPath set to a read endpoint inside the connection, such as a list endpoint, never the bare prefix, and send the person the new link.'
      : 'The key was not checked. Find the server\'s MCP URL in the service\'s docs and correct it with update_connection url.',
  },
  rate_limited: {
    summary: (name) => `${name} was limiting requests, so Chickpea couldn't finish its check.`,
    nextStep: () => `${AGAIN} after a minute. Change nothing: a rate limit says nothing about the key.`,
  },
  server_error: {
    summary: (name) => `${name} had an error on its side, so Chickpea couldn't finish its check.`,
    nextStep: () => `${AGAIN} in a few minutes. Change nothing: a server error says nothing about the key.`,
  },
  unreachable: {
    summary: (name) => `Chickpea couldn't reach ${name}.`,
    nextStep: () => `No answer: a network error or a timeout. Check the address against the service's docs and that the service is on the public internet. ${AGAIN} if it may have been brief.`,
  },
  blocked_url: {
    summary: () => 'Chickpea connects only to public internet addresses, and only to the one the connection names.',
    nextStep: () => 'The address is private or internal, or redirected elsewhere. Use the service\'s public HTTPS address, the one a redirect points to, and correct it with update_connection.',
  },
  not_mcp: {
    summary: (name) => `${name} answered, but not as an MCP server.`,
    nextStep: () => 'Call inspect_connection with its URL for the server\'s MCP address and transport, or connect it as an API instead.',
  },
  discovery_failed: {
    summary: (name) => `Chickpea connected to ${name}, but couldn't read its list of tools.`,
    nextStep: () => `${AGAIN} once. If it fails again, tell the person the server's tool list is broken and only its maintainer can fix it.`,
  },
  tool_name_collision: {
    summary: (name) => `Two of ${name}'s tools have names that clash once Chickpea formats them.`,
    nextStep: () => 'Tell the person only the server\'s maintainer can fix it, by renaming one of them.',
  },
  mcp_protocol_too_new: {
    summary: (name) => `${name} speaks only a newer MCP version that Chickpea can't use yet.`,
    nextStep: () => 'Tell the person Chickpea can\'t connect to this server yet. If the service\'s docs list an older MCP endpoint, correct the URL to it with update_connection. A different key or sign-in won\'t help.',
  },
  inconclusive: {
    summary: () => 'Chickpea couldn\'t confirm the key with its check.',
    nextStep: () => `${AGAIN}. If it fails again, check the connection's address and auth against the service's docs.`,
  },
};

const SIGN_IN_AGAIN = 'Ask the person to sign in again on the setup page they have open.';
const SIGN_IN_FAILED: Text = {
  summary: (name) => `The sign-in to ${name} didn't finish.`,
  nextStep: () => SIGN_IN_AGAIN,
};
const REGISTER_AN_APP = 'Tell the person where the service registers OAuth apps, from its docs, with the redirect URI and scopes inspect_connection names; the setup page then takes the app\'s client ID, and its client secret if it has one.';
const SIGN_IN_UNAVAILABLE: Text = {
  summary: (name) => `Chickpea couldn't start a sign-in with ${name}.`,
  nextStep: () => `Call inspect_connection with its URL: sign_in_needs_client means the service needs an OAuth app registered on its side. ${REGISTER_AN_APP} Otherwise the person can try again on the setup page they have open.`,
};

/** Setup failures that are not a connection check's, by their stored code. */
const SETUP_FAILURES: Readonly<Record<string, Text>> = {
  target_changed: {
    summary: (name) => `${name} changed after this link was made, so the link can't save to it.`,
    nextStep: () => 'Call reconnect_service for a new link to the connection as it is now.',
  },
  validation_failed: {
    summary: () => 'What was entered on the setup page wasn\'t accepted.',
    nextStep: () => 'Ask the person to check what they entered and try again on the setup page they have open.',
  },
  oauth_discovery_failed: {
    summary: (name) => `Chickpea couldn't find how ${name} signs people in.`,
    nextStep: () => 'The server publishes no OAuth details Chickpea can use. Call inspect_connection with its URL: if it takes a key, call update_connection with mcpAuth key and send the person the link its result gives; otherwise tell the person Chickpea can\'t sign in to it yet.',
  },
  oauth_unavailable: SIGN_IN_UNAVAILABLE,
  oauth_configuration_required: SIGN_IN_UNAVAILABLE,
  authorization_expired: {
    summary: (name) => `The sign-in to ${name} took too long and expired.`,
    nextStep: () => SIGN_IN_AGAIN,
  },
  oauth_client_required: {
    summary: (name) => `${name}'s sign-in needs an OAuth app registered with the service.`,
    nextStep: () => `${REGISTER_AN_APP} ${AGAIN} once they have it.`,
  },
  oauth_client_rejected: {
    summary: () => 'The service rejected the OAuth app\'s client ID or secret.',
    nextStep: () => `${AGAIN}: it asks only for the app's client ID and secret. They copy both from where they registered the app on the service's side; if the service showed the secret only once, they make a new one there.`,
  },
  oauth_issuer_mismatch: {
    summary: (name) => `The sign-in answer didn't come from the service the sign-in to ${name} started at, so Chickpea didn't use it.`,
    nextStep: () => `${SIGN_IN_AGAIN} If it happens again, tell them the server's sign-in settings send people to another service.`,
  },
  reauthorization_required: SIGN_IN_FAILED,
  invalid_state: SIGN_IN_FAILED,
  oauth_attempt_superseded: SIGN_IN_FAILED,
  oauth_storage_invalid: SIGN_IN_FAILED,
  connection_missing: SIGN_IN_FAILED,
};

/** A catalog service's discovery failure, stored by its error class (setup-routes.ts `SetupMcpDiscoveryError`). */
const CATALOG_DISCOVERY: Readonly<Record<string, ConnectionReasonCode>> = {
  mcp_blocked_url: 'blocked_url',
  mcp_unauthorized: 'key_rejected',
  mcp_timeout: 'unreachable',
  mcp_network: 'unreachable',
  mcp_tool_name_collision: 'tool_name_collision',
  mcp_discovery_failed: 'discovery_failed',
  mcp_connection_failed: 'inconclusive',
};

/**
 * Failures whose next step corrects the connection's address or auth, or
 * inspects its URL. A catalog service's are Chickpea's, and get_agent shows
 * no URL for one, so it gets CATALOG_NEXT_STEP instead.
 */
const CORRECTS_THE_CONNECTION: ReadonlySet<string> = new Set([
  'needs_sign_in', 'path_not_found', 'blocked_url', 'not_mcp', 'unreachable', 'mcp_protocol_too_new', 'inconclusive',
  'oauth_discovery_failed', 'oauth_unavailable', 'oauth_configuration_required', 'oauth_client_required',
]);
const CATALOG_NEXT_STEP = `A catalog service's address and sign-in are set by Chickpea, so the connection has nothing to correct. ${AGAIN}. If it fails again, tell them it can't be connected right now.`;

const SETUP_FAILED: Text = {
  summary: (name) => `The setup of ${name} didn't finish.`,
  nextStep: () => 'Ask the person what the setup page said. cancel_setup_link with sendNewLink gives them a fresh link.',
};

/**
 * A custom connection's key that the setup page saved though its check failed:
 * fixing how an API sends it, or where it checks it, makes it work with nothing
 * typed again. A rate limit or a server error says nothing about either.
 */
const KEY_SAVED_NEXT: Partial<Record<ConnectionReasonCode, (kind: 'api' | 'mcp') => string | undefined>> = {
  key_rejected: (kind) => `${kind === 'api'
    ? 'If headerName or headerValuePrefix may be wrong, check them against the service\'s docs and fix them with update_connection'
    : 'If the key\'s header, prefix or transport may be wrong, check them against the service\'s docs and fix them with update_connection\'s mcpKeyHeader, mcpKeyPrefix or mcpTransport'}: Chickpea checks the saved key again, and the connection is ready once it works, with nothing typed again. If the key itself is wrong, the person can try another key on the setup page they have open.`,
  not_permitted: (kind) => kind === 'api'
    ? `Tell the person which permission or role the key needs, from the service's docs. ${AGAIN} with a key that has it. If the address Chickpea checked may be wrong, update_connection with checkPath checks the saved key at a read endpoint instead.`
    : undefined,
  path_not_found: (kind) => kind === 'api'
    ? 'The key was not checked. Call update_connection with checkPath set to a read endpoint inside the connection, such as a list endpoint, never the bare prefix: Chickpea checks the saved key there, and the connection is ready once it works.'
    : undefined,
  inconclusive: (kind) => kind === 'api'
    ? 'Call update_connection with checkPath set to a read endpoint the key can read, such as a list endpoint: Chickpea checks the saved key there, and the connection is ready once it works.'
    : undefined,
};

export function setupFailureReason(
  stored: string,
  context: { name: string; kind: SetupFailureKind; host?: string | undefined; keySaved?: boolean | undefined },
): SetupFailureReason {
  const code = Object.hasOwn(CATALOG_DISCOVERY, stored) ? CATALOG_DISCOVERY[stored]! : stored;
  const [known, text] = Object.hasOwn(CHECK_FAILURES, code) ? [code, CHECK_FAILURES[code as ConnectionReasonCode]]
    : Object.hasOwn(SETUP_FAILURES, code) ? [code, SETUP_FAILURES[code]!]
      : ['setup_failed', SETUP_FAILED];
  const { kind } = context;
  const saved = context.keySaved && kind !== 'service' ? KEY_SAVED_NEXT[known as ConnectionReasonCode]?.(kind) : undefined;
  return {
    code: known,
    summary: context.keySaved ? `${text.summary(context.name)} Chickpea saved the key, but it isn't in use yet.` : text.summary(context.name),
    evidence: context.host ? { host: context.host } : {},
    nextStep: kind === 'service' && CORRECTS_THE_CONNECTION.has(known) ? CATALOG_NEXT_STEP
      : saved ?? text.nextStep(kind),
  };
}
