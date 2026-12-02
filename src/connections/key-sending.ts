/**
 * How a connection sends its key, and where. The legacy fields (an API's
 * headerName and headerValuePrefix, an MCP server's authMode and credential
 * header) stay canonical for the one key they describe. `keySending` and
 * `hostPaths` cover what they can't, and this module is their only reader.
 *
 * A policy that holds either always holds their exact legacy projection too,
 * so a reader that knows only the legacy fields stays conservative. Their keys
 * live in the account's `.key.N` slots, which a build that predates them never
 * reads, so it has nothing to send in a shape it doesn't understand.
 */
import { customSignInGrant, isCustomSignIn } from '../config/api-oauth-custom-policy.ts';
import type {
  ApiHostPaths, ApiOAuthGrant, ApiOAuthProviderKind, ConnectionAccountPolicy, KeyPart, KeySending,
} from '../config/types.ts';
import { base64ToBytes, bytesToBase64 } from '../security/base64url.ts';
import { ConnectionKeyShapeUnsupportedError } from './errors.ts';
import { MIN_REDACTED_SECRET_LENGTH, secretForms } from './response.ts';

/** The fields of an API policy, stored or projected, that decide how and where its key goes. */
export interface ApiKeyPolicy {
  allowedHosts: readonly string[];
  pathPrefixes: readonly string[];
  headerName: string;
  headerValuePrefix?: string | undefined;
  authMode?: 'credential' | 'oauth' | undefined;
  keySending?: KeySending | undefined;
  hostPaths?: readonly ApiHostPaths[] | undefined;
  oauthProvider?: ApiOAuthProviderKind | undefined;
  oauthGrant?: ApiOAuthGrant | undefined;
}

/** The fields of an MCP policy, stored or projected, that decide how its key goes. */
export interface McpKeyPolicy {
  authMode: 'none' | 'bearer' | 'oauth';
  credentialHeaderName?: string | undefined;
  credentialValuePrefix?: string | undefined;
  credentialOptional?: boolean | undefined;
  keySending?: KeySending | undefined;
}

export type KeyPolicy = ApiKeyPolicy | McpKeyPolicy;

export const BASIC_PREFIX = 'Basic ';

/** How a connection sends its key: none, a sign-in, or a key in one of four shapes. */
export type KeySendingView =
  | { kind: 'none' }
  | { kind: 'oauth' }
  /** One key in one header, after `prefix`. An MCP bearer is Authorization with `Bearer `. */
  | { kind: 'header'; header: string; prefix: string }
  /** HTTP Basic: the legacy slot holds base64 of `username:password`. */
  | { kind: 'basic' }
  | { kind: 'parts'; parts: readonly KeyPart[] }
  | { kind: 'server_url' };

/** The slots a key lives in: `.credential`, or `.key.1` to `.key.4`. */
export type KeySlotFamily = 'legacy' | 'v2';

/**
 * A shape only the new fields describe; a custom sign-in is one per grant.
 * Each writer PR makes one sendable. `parts` is two or more keys to an API;
 * `mcp_parts`, two or more to an MCP server, which no writer stores yet.
 */
export type KeyShape =
  | 'query_key' | 'parts' | 'mcp_parts' | 'server_url' | 'host_paths'
  | 'sign_in_client_credentials' | 'sign_in_authorization_code';

/** The shapes this build sends. A stored shape outside it is never mounted, checked or sent. */
const SENDABLE_SHAPES: ReadonlySet<KeyShape> = new Set<KeyShape>(['query_key', 'parts']);

export const MAX_KEY_PARTS = 4;

function isApi(policy: KeyPolicy): policy is ApiKeyPolicy {
  return 'allowedHosts' in policy;
}

export function isHeaderPart(part: KeyPart): part is KeyPart & { header: string; prefix?: string } {
  return 'header' in part;
}

export function keySendingOf(policy: KeyPolicy): KeySendingView {
  if (policy.authMode === 'oauth') return { kind: 'oauth' };
  const { keySending } = policy;
  if (keySending) return keySending.kind === 'parts' ? { kind: 'parts', parts: keySending.parts } : { kind: 'server_url' };
  const header = isApi(policy)
    ? { header: policy.headerName, prefix: policy.headerValuePrefix ?? '' }
    : policy.authMode === 'bearer'
      ? { header: 'Authorization', prefix: 'Bearer ' }
      : policy.credentialHeaderName === undefined
        ? undefined
        : { header: policy.credentialHeaderName, prefix: policy.credentialValuePrefix ?? '' };
  if (!header) return { kind: 'none' };
  return header.header.toLowerCase() === 'authorization' && header.prefix === BASIC_PREFIX
    ? { kind: 'basic' }
    : { kind: 'header', ...header };
}

/** One value a form asks for. Basic's two compose into the legacy slot; a part's goes in its own. */
export interface KeyField {
  id: 'key' | 'username' | 'password' | 'server_url' | `key.${number}`;
  label: string;
  optional?: true;
}

export function keyFieldsOf(policy: KeyPolicy): KeyField[] {
  const view = keySendingOf(policy);
  switch (view.kind) {
    case 'none':
    case 'oauth':
      return [];
    case 'header':
      return [{ id: 'key', label: 'Key' }];
    case 'basic':
      return [{ id: 'username', label: 'Username' }, { id: 'password', label: 'Password or token', optional: true }];
    case 'parts':
      return view.parts.map((part, index) => ({ id: `key.${index + 1}`, label: part.label }));
    case 'server_url':
      return [{ id: 'server_url', label: 'Server URL' }];
  }
}

/** Basic's two fields as a person typed them. The password is empty when the service takes a key as the username. */
export interface BasicFields {
  username: string;
  password: string;
}

/** HTTP Basic credentials as the legacy slot holds them: base64 of the UTF-8 `username:password` (RFC 7617). */
export function composeBasicCredential({ username, password }: BasicFields): string {
  return bytesToBase64(new TextEncoder().encode(`${username}:${password}`));
}

/**
 * Why Basic's fields can't be sent, for the form to show beside the field, or
 * undefined. RFC 7617 ends the username at its first colon, so a username
 * can't hold one. A username that is already a whole encoded `user:pass`
 * would be encoded twice and rejected, so it is refused before anything is
 * sent.
 */
export function basicFieldsProblem({ username, password }: BasicFields): { field: keyof BasicFields; message: string } | undefined {
  if (!username) return { field: 'username', message: 'Enter the username.' };
  if (CONTROL.test(username)) return { field: 'username', message: 'Enter the username on one line.' };
  if (CONTROL.test(password)) return { field: 'password', message: 'Enter the password or token on one line.' };
  if (username.includes(':')) {
    return { field: 'username', message: 'A username can\'t contain a colon. Enter the part before the colon as the username and the part after it as the password.' };
  }
  if (!password && encodedBasicCredential(username)) {
    return { field: 'username', message: 'This looks like a username and password already encoded together. Enter the username and the password or token as you got them; Chickpea encodes them.' };
  }
  return undefined;
}

const CONTROL = /[\u0000-\u001f\u007f]/;

/** Base64 of printable `user:pass`, with or without its "Basic " scheme: what a person who encoded it by hand pastes. */
function encodedBasicCredential(value: string): boolean {
  const encoded = value.replace(/^basic\s+/i, '');
  if (encoded.length < 8 || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(base64ToBytes(encoded));
  } catch {
    return false;
  }
  return decoded.indexOf(':') > 0 && !/[\u0000-\u001f\u007f-\u009f]/.test(decoded);
}

/**
 * The secret half of composed Basic credentials, for redaction: the password,
 * and the username too when the password is empty or a placeholder too short
 * to redact (Freshdesk's "X"), because then the username is the key. A
 * username beside a real password names the account, such as an email or
 * Twilio's account SID, and services echo it in their answers and links, so it
 * isn't redacted. Each comes as typed, percent-encoded, form-encoded and as a
 * JSON string holds it, since an answer is redacted as text before it is parsed.
 */
export function basicCredentialSecrets(credential: string): string[] {
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(credential.trim());
  } catch {
    return [];
  }
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // A pair someone encoded by hand may be ISO-8859-1, as curl and older clients encode it.
    decoded = Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
  }
  const colon = decoded.indexOf(':');
  if (colon < 0) return [];
  const username = decoded.slice(0, colon);
  const password = decoded.slice(colon + 1);
  const secrets = password.length >= MIN_REDACTED_SECRET_LENGTH ? [password] : [username, password];
  return unique(secrets.filter(Boolean).flatMap(secretForms));
}

/** basicCredentialSecrets for a header a connection sends, when it is `Authorization: Basic`; else none. */
export function basicHeaderSecrets(headerName: string, headerValue: string): string[] {
  const basic = /^basic\s+(\S+)$/i.exec(headerValue);
  return headerName.toLowerCase() === 'authorization' && basic ? basicCredentialSecrets(basic[1]!) : [];
}

export interface KeyQueryParam {
  name: string;
  value: string;
}

/** One key sent as the query parameter `name`. */
export function queryKeySending(name: string): KeySending {
  return { kind: 'parts', parts: [{ label: 'API key', query: name }] };
}

/** The query parameter a connection's one key goes in, if any. */
export function keyQueryParamOf(policy: KeyPolicy): string | undefined {
  const { keySending } = policy;
  if (policy.authMode === 'oauth' || keySending?.kind !== 'parts' || keySending.parts.length !== 1) return undefined;
  const [part] = keySending.parts;
  return part && !isHeaderPart(part) ? part.query : undefined;
}

/** The parts of a connection that sends two or more keys together, each to its own header or query parameter. */
export function keyPartsOf(policy: KeyPolicy): readonly KeyPart[] | undefined {
  const { keySending } = policy;
  return policy.authMode !== 'oauth' && keySending?.kind === 'parts' && keySending.parts.length > 1 ? keySending.parts : undefined;
}

/**
 * A key as a person typed it: one value, or one per key part in part order,
 * where part N goes in slot `.key.N` (keyPartsOf).
 */
export type TypedKey = string | readonly string[];

/** A key's values, each its own secret, in part order. */
export function typedKeyValues(key: TypedKey): readonly string[] {
  return typeof key === 'string' ? [key] : key;
}

/**
 * The one key of a connection that sends one. A connection that sends key
 * parts has no one key, so a reader that can send only one sends nothing.
 */
export function singleKey(key: TypedKey): string {
  if (typeof key === 'string') return key;
  if (key.length === 1) return key[0]!;
  throw new ConnectionKeyShapeUnsupportedError();
}

/**
 * The values a key fills its policy's slots with, in slot order: one for the
 * legacy slot or a one-key v2 policy, one per part for key parts. Undefined
 * when the key doesn't fit: a value missing or blank, or too many.
 */
export function keySlotValues(policy: KeyPolicy, key: TypedKey): string[] | undefined {
  const values = typedKeyValues(key).map((value) => value.trim());
  const count = keySlotFamily(policy) === 'v2' ? keySlotCount(policy) : 1;
  return values.length === count && values.every(Boolean) ? values : undefined;
}

/**
 * Where an API request carries a connection's key: the header its legacy
 * fields name, after their prefix; or each key part in its own header, after
 * its prefix, or query parameter. Undefined when the key doesn't fit the
 * connection (keySlotValues), so nothing is sent.
 */
export function apiKeyPlacement(
  policy: Pick<ApiKeyPolicy, 'headerName' | 'headerValuePrefix' | 'authMode' | 'keySending'>,
  key: TypedKey,
): { headerValue?: string; keyHeaders?: Record<string, string>; query?: KeyQueryParam[] } | undefined {
  const { keySending } = policy;
  if (policy.authMode === 'oauth' || keySending?.kind !== 'parts') {
    const values = typedKeyValues(key);
    return values.length === 1 && values[0] ? { headerValue: (policy.headerValuePrefix ?? '') + values[0] } : undefined;
  }
  const values = typedKeyValues(key);
  if (values.length !== keySending.parts.length || !values.every(Boolean)) return undefined;
  const keyHeaders: Record<string, string> = {};
  const query: KeyQueryParam[] = [];
  keySending.parts.forEach((part, index) => {
    if (isHeaderPart(part)) keyHeaders[part.header] = (part.prefix ?? '') + values[index]!;
    else query.push({ name: part.query, value: values[index]! });
  });
  return {
    ...(Object.keys(keyHeaders).length ? { keyHeaders } : {}),
    ...(query.length ? { query } : {}),
  };
}

/** Whether an edit only moves the one key between slot families. */
export function movesOneKeyBetweenFamilies<Policy extends KeyPolicy>(
  before: Policy,
  after: Policy,
  sameDestination: (left: Policy, right: Policy) => boolean,
): boolean {
  const kinds = [secretKindOf(before), secretKindOf(after)].sort();
  if (kinds[0] !== 'key' || kinds[1] !== 'keys:1') return false;
  // Composed Basic credentials are no query key, nor the reverse.
  if (keySendingOf(before).kind === 'basic' || keySendingOf(after).kind === 'basic') return false;
  if ((isApi(before) && before.hostPaths) || (isApi(after) && after.hostPaths)) return false;
  const legacy = (policy: Policy): Policy => {
    const { keySending: _keySending, ...rest } = policy;
    return rest as Policy;
  };
  return sameDestination(legacy(before), legacy(after));
}

export function keySlotFamily(policy: KeyPolicy): KeySlotFamily {
  return policy.keySending !== undefined || (isApi(policy) && policy.hostPaths !== undefined) ? 'v2' : 'legacy';
}

/** How many `.key.N` slots a v2 policy's keys fill. */
export function keySlotCount(policy: KeyPolicy): number {
  return policy.keySending?.kind === 'parts' ? policy.keySending.parts.length : 1;
}

/**
 * What kind of secret the connection holds, for the destination fence: a
 * change of kind drops every slot. `key` is the legacy slot's one key, header
 * or Basic; `keys:<n>` is n keys in the v2 slots.
 */
export function secretKindOf(policy: KeyPolicy): string {
  const view = keySendingOf(policy);
  if (view.kind === 'oauth' || view.kind === 'none' || view.kind === 'server_url') return view.kind;
  return keySlotFamily(policy) === 'v2' ? `keys:${keySlotCount(policy)}` : 'key';
}

export function keyShapesOf(policy: KeyPolicy): KeyShape[] {
  const shapes: KeyShape[] = [];
  const { keySending } = policy;
  if (keySending?.kind === 'server_url') shapes.push('server_url');
  if (keySending?.kind === 'parts') {
    shapes.push(keySending.parts.length === 1 ? 'query_key' : isApi(policy) ? 'parts' : 'mcp_parts');
  }
  if (isApi(policy) && policy.hostPaths !== undefined) shapes.push('host_paths');
  if (isApi(policy) && isCustomSignIn(policy)) {
    shapes.push(customSignInGrant(policy) === 'client_credentials' ? 'sign_in_client_credentials' : 'sign_in_authorization_code');
  }
  return shapes;
}

/** Whether this build sends the policy's key or token as it says. A legacy shape always; a new one once its writer ships. */
export function sendableByThisBuild(policy: KeyPolicy): boolean {
  return keyShapesOf(policy).every((shape) => SENDABLE_SHAPES.has(shape));
}

/** One host set and the path prefixes a key may go to on each of them. */
export interface ApiScope {
  hosts: string[];
  pathPrefixes: string[];
}

/** Where an API key may go: each `hostPaths` entry alone, or every host with every prefix. */
export function apiScopesOf(policy: Pick<ApiKeyPolicy, 'allowedHosts' | 'pathPrefixes' | 'hostPaths'>): ApiScope[] {
  return policy.hostPaths
    ? policy.hostPaths.map(({ host, pathPrefixes }) => ({ hosts: [host], pathPrefixes: [...pathPrefixes] }))
    : [{ hosts: [...policy.allowedHosts], pathPrefixes: [...policy.pathPrefixes] }];
}

/** The legacy key fields an API's `keySending` stands for. A `server_url` has none: it is MCP only. */
export function apiLegacyKeyFields(
  keySending: KeySending,
): { headerName: string; headerValuePrefix?: string } | undefined {
  if (keySending.kind !== 'parts') return undefined;
  const header = keySending.parts.find(isHeaderPart);
  if (!header) return { headerName: 'Authorization' };
  return { headerName: header.header, ...(header.prefix ? { headerValuePrefix: header.prefix } : {}) };
}

/** The legacy key fields an MCP server's `keySending` stands for: a keyed server, so older readers treat it as one. */
export function mcpLegacyKeyFields(
  keySending: KeySending,
): { authMode: 'bearer'; credentialHeaderName?: string; credentialValuePrefix?: string } {
  const header = keySending.kind === 'parts' ? keySending.parts.find(isHeaderPart) : undefined;
  return {
    authMode: 'bearer',
    ...(header ? { credentialHeaderName: header.header } : {}),
    ...(header?.prefix ? { credentialValuePrefix: header.prefix } : {}),
  };
}

/** The hosts and path prefixes `hostPaths` stands for: its hosts, and the union of its prefixes. */
export function hostPathsLegacyFields(hostPaths: readonly ApiHostPaths[]): { allowedHosts: string[]; pathPrefixes: string[] } {
  return {
    allowedHosts: unique(hostPaths.map(({ host }) => host)),
    pathPrefixes: unique(hostPaths.flatMap(({ pathPrefixes }) => pathPrefixes)),
  };
}

/**
 * Whether the policy's legacy key fields are exactly what `keySending` stands
 * for. One canonical comparison serves the store and the Agent write: header
 * names without case, and an absent prefix equal to an empty one.
 */
export function keySendingFitsLegacyFields(policy: KeyPolicy, keySending: KeySending): boolean {
  if (policy.authMode === 'oauth') return false;
  if (isApi(policy)) {
    const projected = apiLegacyKeyFields(keySending);
    return projected !== undefined && canonicalApiKeyFields(policy) === canonicalApiKeyFields(projected);
  }
  return canonicalMcpKeyFields(policy) === canonicalMcpKeyFields(mcpLegacyKeyFields(keySending));
}

/** Whether the policy's hosts and path prefixes are exactly what `hostPaths` stands for, compared as sets. */
export function hostPathsFitLegacyFields(
  policy: Pick<ApiKeyPolicy, 'allowedHosts' | 'pathPrefixes' | 'authMode'>,
  hostPaths: readonly ApiHostPaths[],
): boolean {
  return policy.authMode !== 'oauth' &&
    canonicalHostFields(policy) === canonicalHostFields(hostPathsLegacyFields(hostPaths));
}

/**
 * The policy with `keySending` and `hostPaths` dropped wherever the legacy
 * fields no longer say what they stand for: a writer that knew only the legacy
 * fields changed them, or the connection signs in. Every account write passes
 * here (config/store.ts), so a stored policy never holds a new field beside
 * legacy fields that contradict it.
 */
export function normalizeKeySending(policy: ConnectionAccountPolicy): ConnectionAccountPolicy {
  if (policy.kind === 'managed') return policy;
  const dropKeySending = policy.keySending !== undefined && !keySendingFitsLegacyFields(policy, policy.keySending);
  const dropHostPaths = policy.kind === 'api' && policy.hostPaths !== undefined &&
    !hostPathsFitLegacyFields(policy, policy.hostPaths);
  if (!dropKeySending && !dropHostPaths) return policy;
  const next = { ...policy };
  if (dropKeySending) delete next.keySending;
  if (dropHostPaths && next.kind === 'api') delete next.hostPaths;
  return next;
}

/** The new fields a written connection holds. */
export interface CarriedKeyFields {
  keySending?: KeySending;
  hostPaths?: ApiHostPaths[];
}

/**
 * The new fields a written connection keeps from its stored one when the
 * write leaves them out: each while the written legacy fields still say what
 * it stands for, else none. A write that names a field keeps what it names.
 */
export function carriedKeyFields(
  written: ApiKeyPolicy,
  named: Pick<ApiKeyPolicy, 'keySending' | 'hostPaths'>,
  stored: Pick<ApiKeyPolicy, 'keySending' | 'hostPaths'> | undefined,
): CarriedKeyFields;
export function carriedKeyFields(
  written: McpKeyPolicy,
  named: Pick<McpKeyPolicy, 'keySending'>,
  stored: Pick<McpKeyPolicy, 'keySending'> | undefined,
): Omit<CarriedKeyFields, 'hostPaths'>;
export function carriedKeyFields(
  written: KeyPolicy,
  named: Pick<ApiKeyPolicy, 'keySending' | 'hostPaths'>,
  stored: Pick<ApiKeyPolicy, 'keySending' | 'hostPaths'> | undefined,
): CarriedKeyFields {
  const keySending = named.keySending ??
    (stored?.keySending && keySendingFitsLegacyFields(written, stored.keySending) ? stored.keySending : undefined);
  const hostPaths = isApi(written)
    ? named.hostPaths ?? (stored?.hostPaths && hostPathsFitLegacyFields(written, stored.hostPaths) ? stored.hostPaths : undefined)
    : undefined;
  return {
    ...(keySending ? { keySending: copyKeySending(keySending) } : {}),
    ...(hostPaths ? { hostPaths: copyHostPaths(hostPaths) } : {}),
  };
}

export function copyKeySending(keySending: KeySending): KeySending {
  return keySending.kind === 'parts' ? { kind: 'parts', parts: keySending.parts.map((part) => ({ ...part })) } : { kind: 'server_url' };
}

export function copyHostPaths(hostPaths: readonly ApiHostPaths[]): ApiHostPaths[] {
  return hostPaths.map(({ host, pathPrefixes }) => ({ host, pathPrefixes: [...pathPrefixes] }));
}

/** `keySending` in canonical form, part order kept: part N is slot `.key.N`. */
export function canonicalKeySending(keySending: KeySending): unknown {
  return keySending.kind === 'server_url'
    ? { kind: 'server_url' }
    : {
        kind: 'parts',
        parts: keySending.parts.map((part) => isHeaderPart(part)
          ? { label: part.label, header: part.header.toLowerCase(), prefix: part.prefix ?? '' }
          : { label: part.label, query: part.query }),
      };
}

/** `hostPaths` in canonical form: hosts without case, entries by host, prefixes as sets. */
export function canonicalHostPaths(hostPaths: readonly ApiHostPaths[]): unknown {
  return hostPaths
    .map(({ host, pathPrefixes }) => ({ host: host.toLowerCase(), pathPrefixes: sortedSet(pathPrefixes) }))
    .sort((left, right) => compare(left.host, right.host));
}

function canonicalApiKeyFields(fields: Pick<ApiKeyPolicy, 'headerName' | 'headerValuePrefix'>): string {
  return JSON.stringify({ headerName: fields.headerName.toLowerCase(), headerValuePrefix: fields.headerValuePrefix ?? '' });
}

function canonicalMcpKeyFields(fields: Omit<McpKeyPolicy, 'keySending'>): string {
  return JSON.stringify({
    authMode: fields.authMode,
    credentialHeaderName: fields.credentialHeaderName?.toLowerCase() ?? null,
    credentialValuePrefix: fields.credentialValuePrefix ?? '',
    credentialOptional: fields.credentialOptional === true,
  });
}

function canonicalHostFields(fields: Pick<ApiKeyPolicy, 'allowedHosts' | 'pathPrefixes'>): string {
  return JSON.stringify({
    allowedHosts: sortedSet(fields.allowedHosts.map((host) => host.toLowerCase())),
    pathPrefixes: sortedSet(fields.pathPrefixes),
  });
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function sortedSet(values: readonly string[]): string[] {
  return unique(values).sort(compare);
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
