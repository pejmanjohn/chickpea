/**
 * The OAuth app a person registered with a service, for both lanes' sign-ins:
 * an MCP server's (config/mcp-oauth.ts) and a custom REST API's. Nothing here
 * knows a lane's keys or errors.
 */
import type { AddClientAuthentication } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  OAuthClientInformationFullSchema,
  OAuthClientInformationSchema,
  OAuthMetadataSchema,
  OpenIdProviderDiscoveryMetadataSchema,
} from '@modelcontextprotocol/sdk/shared/auth.js';

import { applicationIdentity } from '../release/identity.ts';
import { isRecord } from '../security/content-validation.ts';
import type { McpOAuthSdk } from './mcp-sdk.ts';
import { createMcpGuardedFetch } from './mcp-url.ts';

const OAUTH_FETCH_TIMEOUT_MS = 8_000;
const OAUTH_USER_AGENT = `Chickpea/${applicationIdentity.version}`;

/** How a token endpoint authenticates an app the person registered (RFC 8414's names). */
export type OAuthTokenAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';

/** Every kind's client record fields; only the person's app may lack issuer and callback (`unbound`). */
export interface OAuthClientRecordFields {
  authorizationServerUrl?: string;
  callbackUrl?: string;
  tokenEndpointHost?: string;
  clientInformation: OAuthClientInformationMixed;
  scope?: string;
}

export function parseOAuthClientRecordFields(
  value: Record<string, unknown>,
  unbound: boolean,
): OAuthClientRecordFields | undefined {
  if (
    (typeof value.authorizationServerUrl !== 'string' && !(unbound && value.authorizationServerUrl === undefined)) ||
    (typeof value.callbackUrl !== 'string' && !(unbound && value.callbackUrl === undefined)) ||
    (value.tokenEndpointHost !== undefined && typeof value.tokenEndpointHost !== 'string') ||
    (value.scope !== undefined && typeof value.scope !== 'string') ||
    !isRecord(value.clientInformation) ||
    typeof value.clientInformation.client_id !== 'string'
  ) {
    return undefined;
  }
  const clientInformation = parseOAuthClientInformation(value.clientInformation);
  if (!clientInformation) return undefined;
  return {
    ...(typeof value.authorizationServerUrl === 'string' ? { authorizationServerUrl: value.authorizationServerUrl } : {}),
    ...(typeof value.callbackUrl === 'string' ? { callbackUrl: value.callbackUrl } : {}),
    ...(typeof value.tokenEndpointHost === 'string' ? { tokenEndpointHost: value.tokenEndpointHost } : {}),
    clientInformation,
    ...(typeof value.scope === 'string' ? { scope: value.scope } : {}),
  };
}

export function parseOAuthClientInformation(value: Record<string, unknown>): OAuthClientInformationMixed | undefined {
  const full = OAuthClientInformationFullSchema.safeParse(value);
  if (full.success) return full.data;
  const minimal = OAuthClientInformationSchema.safeParse(value);
  return minimal.success ? minimal.data : undefined;
}

/** A rejected app keeps its client ID and issuer for the page to show; the page asks only for a new secret. */
export function clientInformationWithoutSecret(clientInformation: OAuthClientInformationMixed): OAuthClientInformationMixed {
  const { client_secret: _secret, client_secret_expires_at: _expiry, ...withoutSecret } = clientInformation;
  return withoutSecret;
}

/**
 * How the app authenticates at the token endpoint: by its secret in HTTP
 * Basic, RFC 8414's default when the server lists no methods, or in the form
 * body when that is all it lists; with no secret, as a public client. A
 * server that lists only `none` gets no secret. Undefined when the server
 * takes neither the secret it has nor a public client. The SDK picks the same
 * method again from the server's list at each exchange and refresh (the
 * stored method doesn't survive its client schema), so what this decides is
 * whether a secret is sent at all, and the refusals.
 */
export function registeredClientTokenAuthMethod(
  metadata: AuthorizationServerMetadata,
  secret: string | undefined,
): OAuthTokenAuthMethod | undefined {
  const supported = metadata.token_endpoint_auth_methods_supported;
  if (secret === undefined) return !supported || supported.includes('none') ? 'none' : undefined;
  if (!supported || supported.includes('client_secret_basic')) return 'client_secret_basic';
  if (supported.includes('client_secret_post')) return 'client_secret_post';
  return supported.includes('none') ? 'none' : undefined;
}

/** The token endpoint's host, when it is not the issuer's: there the page must show it before a secret goes. */
export function foreignTokenHost(issuer: string, metadata: AuthorizationServerMetadata): string | undefined {
  const tokenHost = URL.canParse(metadata.token_endpoint) ? new URL(metadata.token_endpoint).host : undefined;
  return tokenHost && URL.canParse(issuer) && new URL(issuer).host !== tokenHost ? tokenHost : undefined;
}

/**
 * client_secret_basic as RFC 6749 §2.3.1 sends it, for the person's own app
 * whose client ID has a colon: the ID and the secret each form-encoded before
 * they are joined, so the server can tell where the ID ends. The SDK joins
 * them as they are, which a colon in the ID breaks. Every other client keeps
 * the header the SDK sends, including a registration a server issued with a
 * colon, which may work today with a server that reads it raw.
 */
export function colonSafeClientAuthentication(
  oauth: McpOAuthSdk,
  clientInformation: OAuthClientInformationMixed,
  metadata: AuthorizationServerMetadata,
  kind: string | undefined,
): { addClientAuthentication?: AddClientAuthentication } {
  const { client_id: id, client_secret: secret } = clientInformation;
  if (kind !== 'registered' || !secret || !id.includes(':') ||
      oauth.selectClientAuthMethod(clientInformation, metadata.token_endpoint_auth_methods_supported ?? []) !== 'client_secret_basic') {
    return {};
  }
  return {
    addClientAuthentication: (headers) => {
      headers.set('Authorization', `Basic ${btoa(`${formEncoded(id)}:${formEncoded(secret)}`)}`);
    },
  };
}

/** application/x-www-form-urlencoded, as RFC 6749 Appendix B encodes a client's ID and secret. */
export function formEncoded(value: string): string {
  return new URLSearchParams([['', value]]).toString().slice(1);
}

export function sameIssuer(left: string, right: string): boolean {
  try {
    return new URL(left).href === new URL(right).href;
  } catch {
    return false;
  }
}

/**
 * RFC 9207: an authorization response that names its issuer must name the
 * attempt's, compared as strings; one from a server that says it always
 * names it must. `iss` is null when the response carried none.
 */
export function authorizationResponseIssuerAccepted(
  metadata: AuthorizationServerMetadata,
  iss: string | null | undefined,
): boolean {
  if (iss === undefined) return true;
  return iss === null
    ? (metadata as { authorization_response_iss_parameter_supported?: unknown })
      .authorization_response_iss_parameter_supported !== true
    : iss === metadata.issuer;
}

export function isBearerTokenType(tokens: Pick<OAuthTokens, 'token_type'>): boolean {
  return tokens.token_type.toLowerCase() === 'bearer';
}

/**
 * The authorization server of an MCP server that publishes no
 * protected-resource metadata, found where MCP revisions before 2025-06-18
 * told clients to look: the MCP server's own origin. In order: RFC 8414 with
 * the server's path inserted (RFC 8414 §3.1), RFC 8414 at the origin, then
 * OpenID Connect discovery at the origin. The first document whose issuer is
 * the one its location implies wins; any other is skipped.
 *
 * Same-origin is the safety condition. Metadata speaks for an issuer only
 * when it comes from that issuer's own well-known location (RFC 8414 §3.3),
 * and protected-resource metadata is how a resource names an issuer
 * elsewhere. Without it, the MCP server can speak only for an issuer on its
 * own origin. A server that owns its origin gains nothing RFC 9728 doesn't
 * already give it: it could publish protected-resource metadata naming its
 * own origin and serve the same document there. A cross-origin issuer would
 * instead be another provider's metadata forged by the server, with
 * endpoints that provider never published, and everything that trusts the
 * issuer would trust it.
 *
 * Accepted limit: a server that is only a path on an origin it doesn't own
 * can't publish that origin's well-known documents, yet the origin-root
 * steps here pair it with the origin's authorization server, and it then
 * receives the token a person gets there. Older MCP revisions and the MCP
 * SDK's clients share this; the resource indicator names the server's URL
 * so an authorization server can restrict the token's audience.
 *
 * Deliberately not tried: the 2025-03-26 revision's default endpoints
 * (`/authorize`, `/token` and `/register` at the origin) for a server with
 * no metadata at all. Without a document, a server that wants a sign-in
 * looks like any API that wants a key, and guessing would send people to
 * pages that aren't sign-ins.
 */
export async function discoverOriginAuthorizationServer(
  serverUrl: string,
  fetchFn: typeof fetch,
): Promise<{ authorizationServerUrl: string; metadata: AuthorizationServerMetadata } | undefined> {
  const { origin, pathname } = new URL(serverUrl);
  const path = pathname.replace(/\/+$/, '');
  const locations = [
    ...(path
      ? [{ issuer: origin + path, url: `${origin}/.well-known/oauth-authorization-server${path}`, oidc: false }]
      : []),
    { issuer: origin, url: `${origin}/.well-known/oauth-authorization-server`, oidc: false },
    { issuer: origin, url: `${origin}/.well-known/openid-configuration`, oidc: true },
  ];
  for (const location of locations) {
    const metadata = await originMetadataAt(location, fetchFn);
    if (metadata) return { authorizationServerUrl: location.issuer, metadata };
  }
  return undefined;
}

/** The document at one location, when it is metadata for the issuer that location implies. */
async function originMetadataAt(
  { issuer, url, oidc }: { issuer: string; url: string; oidc: boolean },
  fetchFn: typeof fetch,
): Promise<AuthorizationServerMetadata | undefined> {
  try {
    const response = await fetchFn(url, { headers: { Accept: 'application/json' } });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    const body: unknown = await response.json();
    const metadata = oidc
      ? OpenIdProviderDiscoveryMetadataSchema.parse(body)
      : OAuthMetadataSchema.parse(body);
    return new URL(metadata.issuer).href === new URL(issuer).href ? metadata : undefined;
  } catch {
    // Unreachable, unreadable or not metadata: nothing is published here.
    return undefined;
  }
}

/** The SSRF-guarded fetch every OAuth request goes through, with a timeout and Chickpea's user agent. */
export function guardedOAuthFetch(fetchFn: typeof fetch | undefined): typeof fetch {
  const guardedFetch = createMcpGuardedFetch(
    fetchFn
      ? {
          fetch: fetchFn,
          cloudflare: true,
          signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
        }
      : { signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS) },
  );
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    request.headers.set('User-Agent', OAUTH_USER_AGENT);
    return guardedFetch(request);
  }) as typeof fetch;
}
