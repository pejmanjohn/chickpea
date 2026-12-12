import {
  classifyMcpError,
  mcpDiscoveryEvidence,
  mcpProtocolTooNew,
  mcpTransportStatus,
} from '../config/mcp-errors.ts';
import { McpOAuthError } from '../config/mcp-oauth.ts';
import { ConnectionKeyShapeUnsupportedError } from './errors.ts';

/**
 * Why a connection check failed, shared by the API check and MCP discovery.
 * The outcome kinds in connection-check.ts stay as they were for their
 * callers; this record sits beside them and says what to do next.
 */
export type ConnectionReasonCode =
  | 'needs_sign_in'
  | 'key_rejected'
  | 'not_permitted'
  | 'path_not_found'
  | 'rate_limited'
  | 'server_error'
  | 'unreachable'
  | 'blocked_url'
  | 'not_mcp'
  | 'discovery_failed'
  | 'tool_name_collision'
  | 'mcp_protocol_too_new'
  | 'inconclusive';

export interface ConnectionReasonEvidence {
  status?: number;
  /** The service's own answer, redacted. API checks only: an MCP server's text is never kept. */
  excerpt?: string;
  host?: string;
  retryAfterSeconds?: number;
  /** The scopes a 403 challenge names, when each is a plain scope token. */
  scope?: string;
}

export interface ConnectionReason {
  code: ConnectionReasonCode;
  /** The sentence a person reads. Plain words: no codes or HTTP statuses. */
  summary: string;
  evidence: ConnectionReasonEvidence;
  /** What the Agent does next. */
  nextStep: string;
}

const MAX_SCOPE_CHARS = 120;
const MAX_SCOPES = 5;
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]{1,64}$/;
const MAX_RETRY_AFTER_SECONDS = 24 * 60 * 60;
/** Realms OAuth servers put in their Bearer challenge, lower-cased. */
const KNOWN_OAUTH_REALMS = new Set(['oauth']);

interface ApiAnswer {
  status: number;
  host?: string;
  url?: string;
  excerpt?: string;
  /** Lower-cased header names. */
  headers?: Readonly<Record<string, string>>;
  now?: number;
}

/** Why a non-2xx answer to an API check failed. */
export function apiAnswerReason(answer: ApiAnswer): ConnectionReason {
  const { status, host, url } = answer;
  const service = names(host, 'service');
  const evidence: ConnectionReasonEvidence = {
    status,
    ...(host ? { host } : {}),
    ...(answer.excerpt ? { excerpt: answer.excerpt } : {}),
  };
  const at = url ? ` at ${url}` : '';
  if (status === 401) {
    return keyRejected(service, evidence, 'key');
  }
  if (status === 403) {
    return notPermitted(service, withScope(evidence, answer.headers?.['www-authenticate']));
  }
  if (status === 404) {
    return {
      code: 'path_not_found',
      summary: `${service.subject} has nothing at the address Chickpea checked, so the check says nothing about the key.`,
      evidence,
      nextStep: `${service.subject} answered 404${at}. Check with a read endpoint inside the connection, such as a list endpoint, never the bare prefix; the key itself may be fine.`,
    };
  }
  if (status === 429) return rateLimited(service, evidence, answer.headers?.['retry-after'], answer.now);
  if (status >= 500) return serverError(service, evidence);
  return {
    code: 'inconclusive',
    summary: `${service.subject}'s answer didn't show whether the key works.`,
    evidence,
    nextStep: `${service.subject} answered ${status}${at}. Read its answer, then check with a read endpoint the key can read, such as a list endpoint.`,
  };
}

/** An API check whose request did not complete: a network error or a timeout. */
export function apiUnreachableReason(host: string | undefined): ConnectionReason {
  return unreachable(names(host, 'service'), host ? { host } : {});
}

/** An API check that did not run or was stopped by Chickpea. `summary` is Chickpea's own sentence. */
export function apiNotCheckedReason(host: string | undefined, summary: string, nextStep: string): ConnectionReason {
  return { code: 'inconclusive', summary, evidence: host ? { host } : {}, nextStep };
}

/** A key stored in a shape this build doesn't send (connections/key-sending.ts): nothing was sent. */
export function keyShapeUnsupportedReason(host: string | undefined): ConnectionReason {
  return apiNotCheckedReason(
    host,
    'This version of Chickpea can\'t send this connection\'s key yet, so nothing was sent.',
    'Check the connection again in a few minutes, once Chickpea has finished updating.',
  );
}

export interface McpReasonContext {
  /** The server's host, from the connection's own URL. */
  host?: string;
  /** Whether the check sent a key or token. */
  sentCredential?: boolean;
  /** The check sent a key a person just typed: its reason is typedKeyReason's, with none of the server's words. */
  typedKey?: boolean;
}

/**
 * What a check of a key a person just typed observed. It has no field for a
 * service's text: a status is the HTTP answer's own number, the host and the
 * address are the connection's, and the rest is Chickpea's reading of the
 * failure.
 */
export interface TypedKeyFinding {
  noun: 'service' | 'server';
  host?: string;
  /** Where an API check sent its request, as the connection gives it. */
  address?: string;
  /** The status of the HTTP answer or of the transport's error, never read out of a message. */
  status?: number;
  sentCredential?: boolean;
  /** A 401 whose Bearer challenge points to OAuth. */
  oauthChallenge?: boolean;
  stage?: 'connect' | 'list';
  failure?: McpFailure | 'mcp_protocol_too_new';
}

/**
 * The reason for a failed check of a key a person just typed, for every door
 * that takes one. A service can echo the key in any header or message it
 * sends, so the reason, its next step and its evidence are built from the
 * finding alone: no scope, no Retry-After and no excerpt.
 */
export function typedKeyReason(seen: TypedKeyFinding): ConnectionReason {
  const { host } = seen;
  const status = seen.status !== undefined && Number.isInteger(seen.status) && seen.status >= 100 && seen.status <= 599
    ? seen.status : undefined;
  const evidence: ConnectionReasonEvidence = { ...(status === undefined ? {} : { status }), ...(host ? { host } : {}) };
  const who = names(host, seen.noun);
  if (seen.failure === 'mcp_protocol_too_new') return protocolTooNew(who, evidence);
  if (status !== undefined) {
    return seen.noun === 'service'
      ? apiAnswerReason({ status, ...(host ? { host } : {}), ...(seen.address ? { url: seen.address } : {}) })
      : mcpStatusReason(who, evidence, { oauth: seen.oauthChallenge === true }, seen.sentCredential ?? true, seen.stage);
  }
  return unansweredReason(who, evidence, seen.failure ?? 'unclassified', seen.sentCredential);
}

/** What a typed key's MCP check observed in the error discovery threw. */
function typedMcpFinding(error: unknown, context: McpReasonContext): TypedKeyFinding {
  const seen = mcpDiscoveryEvidence(error);
  const status = mcpTransportStatus(error) ?? (postedStatus(error) === undefined ? undefined : seen?.answer?.status);
  return {
    noun: 'server',
    ...(context.host ? { host: context.host } : {}),
    ...(status === undefined ? {} : { status }),
    ...(context.sentCredential === undefined ? {} : { sentCredential: context.sentCredential }),
    oauthChallenge: status === 401 && seen?.answer?.status === 401 && oauthChallenge(seen.answer.wwwAuthenticate),
    ...(seen?.stage ? { stage: seen.stage } : {}),
    failure: mcpProtocolTooNew(error) ? 'mcp_protocol_too_new' : mcpFailureOf(error, seen?.stage),
  };
}

/**
 * Why MCP discovery, or resolving its credential first, failed. It reads the
 * error's status and the headers discovery noted, never the server's text.
 */
export function mcpFailureReason(error: unknown, context: McpReasonContext = {}): ConnectionReason {
  if (error instanceof ConnectionKeyShapeUnsupportedError) return keyShapeUnsupportedReason(context.host);
  const server = names(context.host, 'server');
  const evidence: ConnectionReasonEvidence = context.host ? { host: context.host } : {};
  if (error instanceof McpOAuthError && error.code === 'reauthorization_required') {
    return {
      code: 'needs_sign_in',
      summary: `The sign-in to ${server.object} has expired or was revoked.`,
      evidence,
      nextStep: 'Send the person a link to sign in to this connection again.',
    };
  }
  if (context.typedKey) return typedKeyReason(typedMcpFinding(error, context));
  const seen = mcpDiscoveryEvidence(error);
  const status = mcpTransportStatus(error) ?? postedStatus(error);
  if (mcpProtocolTooNew(error)) return protocolTooNew(server, status === undefined ? evidence : { ...evidence, status });
  if (status !== undefined) {
    const answer = seen?.answer?.status === status ? seen.answer : undefined;
    return mcpStatusReason(server, { ...evidence, status }, {
      oauth: oauthChallenge(answer?.wwwAuthenticate),
      ...(answer?.wwwAuthenticate ? { challenge: answer.wwwAuthenticate } : {}),
      ...(answer?.retryAfter ? { retryAfter: answer.retryAfter } : {}),
    }, context.sentCredential ?? true, seen?.stage);
  }
  return unansweredReason(server, evidence, mcpFailureOf(error, seen?.stage), context.sentCredential);
}

/** How an MCP check that got no status failed, as Chickpea reads the error: one of its own names, never the error's text. */
type McpFailure =
  | 'blocked_url'
  | 'redirected'
  | 'unauthorized'
  | 'unreachable'
  | 'tool_name_collision'
  | 'discovery_failed'
  | 'not_mcp'
  | 'unclassified';

function mcpFailureOf(error: unknown, stage: 'connect' | 'list' | undefined): McpFailure {
  switch (classifyMcpError(error)) {
    case 'blocked_url':
      return /redirect/i.test(error instanceof Error ? error.message : '') ? 'redirected' : 'blocked_url';
    case 'unauthorized':
      return 'unauthorized';
    case 'timeout':
    case 'network':
      return 'unreachable';
    case 'tool_name_collision':
      return 'tool_name_collision';
    case 'discovery_failed':
      return 'discovery_failed';
    case 'mcp_connection_failed':
      break;
  }
  if (stage === 'list') return 'discovery_failed';
  if (answeredButNotMcp(error)) return 'not_mcp';
  return /\b(?:dns|getaddrinfo|enotfound|eai_again|econnrefused|econnreset|certificate|tls|ssl)\b/i.test(errorText(error))
    ? 'unreachable' : 'unclassified';
}

function unansweredReason(
  server: Names,
  evidence: ConnectionReasonEvidence,
  failure: McpFailure,
  sentCredential: boolean | undefined,
): ConnectionReason {
  switch (failure) {
    case 'blocked_url':
    case 'redirected':
      return blockedUrl(server, evidence, failure === 'redirected');
    case 'unauthorized':
      return keyRejected(server, evidence, sentCredential === false ? 'none' : 'key');
    case 'unreachable':
      return unreachable(server, evidence);
    case 'tool_name_collision':
      return {
        code: 'tool_name_collision',
        summary: `Two of ${server.possessive} tools have names that clash once Chickpea formats them.`,
        evidence,
        nextStep: 'Tell the person two of the server\'s tools collide after name sanitization; only the server can fix it.',
      };
    case 'discovery_failed':
      return discoveryFailed(server, evidence);
    case 'not_mcp':
      return notMcp(server, evidence);
    case 'unclassified':
      return {
        code: 'inconclusive',
        summary: `Chickpea couldn't connect to ${server.object}.`,
        evidence,
        nextStep: 'The connection failed for a reason Chickpea could not classify. Check the server URL, transport and auth against the service\'s docs.',
      };
  }
}

/** What an answer's reason headers say, as the reason may use them. A typed key's check gives `oauth` alone. */
interface AnswerWords {
  oauth: boolean;
  /** The WWW-Authenticate header, read for the scope a 403 names. */
  challenge?: string;
  retryAfter?: string;
}

function mcpStatusReason(
  server: Names,
  evidence: ConnectionReasonEvidence,
  words: AnswerWords,
  sentCredential: boolean,
  stage: 'connect' | 'list' | undefined,
): ConnectionReason {
  const status = evidence.status!;
  if (status === 401) {
    if (words.oauth) return needsSignIn(server, evidence, sentCredential);
    return keyRejected(server, evidence, sentCredential ? 'key' : 'none');
  }
  if (status === 403) return notPermitted(server, withScope(evidence, words.challenge));
  if (status === 404) {
    return {
      code: 'path_not_found',
      summary: `${server.subject} has no MCP server at this address.`,
      evidence,
      nextStep: `${server.subject} answered 404. Find the server's MCP URL in the service's docs and correct the connection; the key was not checked.`,
    };
  }
  if (status === 429) return rateLimited(server, evidence, words.retryAfter);
  if (status >= 500) return serverError(server, evidence);
  if (status === 405 || status === 406 || status === 415) return notMcp(server, evidence);
  if (stage === 'list') return discoveryFailed(server, evidence);
  return {
    code: 'inconclusive',
    summary: `Chickpea couldn't connect to ${server.object}.`,
    evidence,
    nextStep: `${server.subject} answered ${status} while connecting. Check the server URL, transport and auth against the service's docs.`,
  };
}

interface Names {
  /** Starts a sentence. */
  subject: string;
  object: string;
  possessive: string;
}

function names(host: string | undefined, noun: 'service' | 'server'): Names {
  if (host) return { subject: host, object: host, possessive: `${host}'s` };
  return { subject: `The ${noun}`, object: `the ${noun}`, possessive: `the ${noun}'s` };
}

function needsSignIn(server: Names, evidence: ConnectionReasonEvidence, sentCredential: boolean): ConnectionReason {
  return {
    code: 'needs_sign_in',
    summary: sentCredential
      ? `${server.subject} asked for a sign-in and didn't accept this key.`
      : `${server.subject} asks for a sign-in.`,
    evidence,
    nextStep: `${server.subject} answered 401 with an OAuth sign-in challenge, so a key won't connect it. Change this MCP connection to sign in with OAuth and send the person the new setup link. Ask for a new key only if the service's docs say it also accepts keys or personal tokens.`,
  };
}

function keyRejected(names: Names, evidence: ConnectionReasonEvidence, sent: 'key' | 'none'): ConnectionReason {
  const status = evidence.status === undefined ? '' : ` answered ${evidence.status}`;
  if (sent === 'none') {
    return {
      code: 'key_rejected',
      summary: `${names.subject} needs a key.`,
      evidence,
      nextStep: `${names.subject}${status || ' refused the connection'} without a sign-in challenge, so it needs a key or token. Set the connection up with a key, then send the person the setup link.`,
    };
  }
  return {
    code: 'key_rejected',
    summary: `${names.subject} rejected this key.`,
    evidence,
    nextStep: `${names.subject}${status || ' refused the key'}. Check the auth header and value prefix against the service's docs; if they match, ask the person whether the key is for the right account and environment, and for a working key if not.`,
  };
}

function notPermitted(names: Names, evidence: ConnectionReasonEvidence): ConnectionReason {
  const { scope } = evidence;
  return {
    code: 'not_permitted',
    summary: scope
      ? `${names.subject} refused this key's request because the key is missing a permission: ${scope}.`
      : `${names.subject} refused this key's request. The key may be missing a permission.`,
    evidence,
    nextStep: scope
      ? `${names.subject} answered 403 naming the missing scope ${scope}. Tell the person to add it to the key or create a key that has it.`
      : `${names.subject} answered 403. Tell the person which permission or role the key needs, from the service's answer or its docs. Some services answer 403 to an invalid key too.`,
  };
}

function rateLimited(
  names: Names,
  evidence: ConnectionReasonEvidence,
  retryAfter: string | undefined,
  now = Date.now(),
): ConnectionReason {
  const seconds = retryAfterSeconds(retryAfter, now);
  const wait = retryWait(seconds);
  return {
    code: 'rate_limited',
    summary: `${names.subject} is limiting requests right now, so Chickpea couldn't finish its check.`,
    evidence: { ...evidence, ...(seconds === undefined ? {} : { retryAfterSeconds: seconds }) },
    nextStep: `${names.subject} answered 429. Wait ${wait}, then try again. Change nothing: a rate limit says nothing about the key.`,
  };
}

function serverError(names: Names, evidence: ConnectionReasonEvidence): ConnectionReason {
  return {
    code: 'server_error',
    summary: `${names.subject} had an error on its side, so Chickpea couldn't finish its check.`,
    evidence,
    nextStep: `${names.subject} answered ${evidence.status}. Try once more in a few minutes and change nothing: a server error says nothing about the key or the connection.`,
  };
}

function unreachable(names: Names, evidence: ConnectionReasonEvidence): ConnectionReason {
  return {
    code: 'unreachable',
    summary: `Chickpea couldn't reach ${names.object}.`,
    evidence,
    nextStep: `No answer from ${names.object}: a network error or a timeout. Check the host against the service's docs and whether the service is public, since Chickpea reaches only the public internet. Try once more if it may have been brief.`,
  };
}

function blockedUrl(names: Names, evidence: ConnectionReasonEvidence, redirected: boolean): ConnectionReason {
  return redirected
    ? {
        code: 'blocked_url',
        summary: `${names.subject} sent Chickpea to a different address, which Chickpea doesn't follow.`,
        evidence,
        nextStep: `${names.subject} redirected to another origin, which Chickpea refuses. Use the address it redirects to, from the service's docs, as the server URL.`,
      }
    : {
        code: 'blocked_url',
        summary: 'This is a private or internal address. Chickpea connects only to services on the public internet.',
        evidence,
        nextStep: 'Stop: Chickpea cannot reach private or internal addresses. Explain the limit, and use the service\'s public HTTPS address if it has one.',
      };
}

function notMcp(names: Names, evidence: ConnectionReasonEvidence): ConnectionReason {
  return {
    code: 'not_mcp',
    summary: `${names.subject} answered, but not as an MCP server.`,
    evidence,
    nextStep: `${names.subject} answered${evidence.status === undefined ? '' : ` ${evidence.status}`} but did not speak MCP at this URL over this transport. Check the service's docs for its MCP URL and transport, or connect it as an API instead.`,
  };
}

/** A server that speaks only a newer MCP version, such as 2026-07-28. */
function protocolTooNew(names: Names, evidence: ConnectionReasonEvidence): ConnectionReason {
  return {
    code: 'mcp_protocol_too_new',
    summary: `${names.subject} speaks only a newer MCP version that Chickpea can't use yet.`,
    evidence,
    nextStep: `${names.subject} refused the MCP version Chickpea speaks because it speaks only a newer one. Tell the person Chickpea can't connect to this server yet. If the service's docs list an older MCP endpoint, suggest that one instead. A different key or sign-in won't help.`,
  };
}

function discoveryFailed(names: Names, evidence: ConnectionReasonEvidence): ConnectionReason {
  return {
    code: 'discovery_failed',
    summary: `Chickpea connected to ${names.object}, but couldn't read its list of tools.`,
    evidence,
    nextStep: 'The server connected, but its tool list failed or held a tool Chickpea could not read. Try once more; if it fails again, tell the person the server\'s tool list is broken and only its maintainer can fix it.',
  };
}

/**
 * A listing whose every tool was left out because it held the key the check
 * sent, most often a key that is a common word the tools use too. Nothing of
 * the listing is in it.
 */
export function mcpListingUncheckedReason(host: string | undefined): ConnectionReason {
  return {
    code: 'discovery_failed',
    summary: `Chickpea connected to ${names(host, 'server').object}, but couldn't check its list of tools.`,
    evidence: host ? { host } : {},
    nextStep: 'The server connected and listed tools, but every one repeated the key Chickpea sent, so none could be kept. Tell the person the connection has no tools yet, and that a longer key from the service, or a server that does not send the key back, will fix it.',
  };
}

/**
 * The HTTP status of the SSE transport's failed POST, which its error names
 * only in the opening of its message. A JSON-RPC error's message is the
 * server's own, so it gives none.
 */
function postedStatus(error: unknown): number | undefined {
  if (!(error instanceof Error) || error.name === 'McpError') return undefined;
  const posted = /^Error POSTing to endpoint \(HTTP (\d{3})\):/.exec(error.message)?.[1];
  return posted === undefined ? undefined : Number(posted);
}

/** A 2xx that was HTML or JSON outside JSON-RPC, while connecting. */
function answeredButNotMcp(error: unknown): boolean {
  const { name, code, message } = (error ?? {}) as { name?: unknown; code?: unknown; message?: unknown };
  if (code === -1 && typeof message === 'string' && message.includes('Unexpected content type')) return true;
  return name === 'ZodError' || name === 'SyntaxError';
}

function errorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current instanceof Error; depth += 1) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(' ');
}

function withScope(evidence: ConnectionReasonEvidence, header: string | undefined): ConnectionReasonEvidence {
  const scopes = insufficientScopeChallenge(header)?.scopes ?? [];
  return scopes.length === 0 ? evidence : { ...evidence, scope: scopes.join(' ') };
}

/**
 * Scopes Chickpea shows a person and may ask a service for: one to five
 * RFC 6749 §3.3 scope tokens, at most 120 characters joined.
 */
export function showableScopes(scopes: readonly string[]): boolean {
  return scopes.length > 0 && scopes.length <= MAX_SCOPES && scopes.every(isScopeToken) &&
    scopes.join(' ').length <= MAX_SCOPE_CHARS;
}

/** One RFC 6749 §3.3 scope token, at most 64 characters. */
export function isScopeToken(scope: string): boolean {
  return SCOPE_TOKEN.test(scope);
}

/**
 * What a 403's Bearer challenge says is missing, when it is RFC 6750's
 * `insufficient_scope`: the scopes it names, or none when it names none
 * Chickpea can show. Undefined for any other answer.
 */
export function insufficientScopeChallenge(header: string | undefined): { scopes: string[] } | undefined {
  const challenge = bearerChallenge(header);
  if (challenge?.get('error')?.toLowerCase() !== 'insufficient_scope') return undefined;
  const scopes = (challenge.get('scope') ?? '').split(' ').filter(Boolean);
  return { scopes: showableScopes(scopes) ? scopes : [] };
}

/**
 * A check's reason for a connection that signs in with OAuth. A 403 there
 * means the sign-in lacks a permission, and signing in again can add a scope
 * the server named, so its words and next step are the sign-in's, not a key's.
 */
export function signInCheckReason(reason: ConnectionReason): ConnectionReason {
  if (reason.code !== 'not_permitted') return reason;
  const server = names(reason.evidence.host, 'server');
  const { scope } = reason.evidence;
  return {
    ...reason,
    summary: scope
      ? `${server.subject} refused this request because the sign-in is missing a permission: ${scope}.`
      : `${server.subject} refused this request. The sign-in may be missing a permission.`,
    nextStep: scope
      ? `${server.subject} answered 403 naming the missing scope ${scope}. Signing in again can add it: send the person a link that signs in again and also asks for ${scope}, beside the scopes the connection already has.`
      : `${server.subject} answered 403 without naming a scope. Tell the person which permission the sign-in needs, from the service's docs; a link that signs in again can add it once you know its scope name.`,
  };
}

/** A Bearer challenge that points to OAuth: protected-resource metadata, or a known OAuth realm. */
export function oauthChallenge(header: string | undefined): boolean {
  const challenge = bearerChallenge(header);
  if (!challenge) return false;
  const realm = challenge.get('realm');
  return challenge.has('resource_metadata') || (realm !== undefined && KNOWN_OAUTH_REALMS.has(realm.toLowerCase()));
}

/** A scheme, or one `name=value` parameter of the challenge before it. */
const CHALLENGE_ITEM = /[\s,]*([!#$%&'*+.^_`|~0-9A-Za-z-]+)(?:[ \t]*=[ \t]*(?:"((?:[^"\\]|\\.)*)"|([^\s,]*)))?/y;

/** The Bearer challenge's parameters from a WWW-Authenticate header (RFC 9110 §11.6.1), names lower-cased. */
export function bearerChallenge(header: string | undefined): Map<string, string> | undefined {
  if (!header) return undefined;
  let current: Map<string, string> | undefined;
  let bearer: Map<string, string> | undefined;
  CHALLENGE_ITEM.lastIndex = 0;
  for (let match = CHALLENGE_ITEM.exec(header); match; match = CHALLENGE_ITEM.exec(header)) {
    const [, name, quoted, bare] = match;
    if (quoted === undefined && bare === undefined) {
      current = new Map();
      if (name!.toLowerCase() === 'bearer') bearer ??= current;
    } else {
      current?.set(name!.toLowerCase(), quoted?.replace(/\\(.)/g, '$1') ?? bare!);
    }
  }
  return bearer;
}

/** Retry-After as delay-seconds or an HTTP date, bounded to a day. */
export function retryAfterSeconds(value: string | undefined, now: number): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  // Date.parse reads "5.5" and "-5" as dates, so only a value with a month or zone name is one.
  const seconds = /^\d{1,10}$/.test(trimmed)
    ? Number(trimmed)
    : /[A-Za-z]/.test(trimmed) ? Math.ceil((Date.parse(trimmed) - now) / 1_000) : Number.NaN;
  if (!Number.isFinite(seconds)) return undefined;
  return Math.min(Math.max(seconds, 0), MAX_RETRY_AFTER_SECONDS);
}

/** How long a rate limit asks to wait, in words: a minute when it doesn't say. */
export function retryWait(seconds: number | undefined): string {
  if (seconds === undefined) return 'a minute';
  if (seconds < 90) return seconds <= 1 ? 'a second' : `about ${seconds} seconds`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `about ${minutes} minutes`;
  return `about ${Math.round(minutes / 60)} hours`;
}

/** What a custom sign-in's token request found, as config/api-oauth-custom.ts reports it, without importing it. */
export interface CustomTokenFailureFound {
  failure: 'client_rejected' | 'grant_refused' | 'request_refused' | 'redirected' | 'unsupported_token' | 'unavailable' | 'not_usable' |
    'sign_in_expired' | 'not_renewable';
  evidence: { host?: string; status?: number; error?: string; retryAfterSeconds?: number };
}

/**
 * Why a custom sign-in's token request failed, for the setup page, a check
 * and the Agent. Never the service's own words: only an OAuth error code,
 * which is a registered name. `signsIn`: the connection signs a person in
 * (authorization code), so what it lacks is a sign-in, not an app secret.
 */
export function customTokenFailureReason(
  { failure, evidence }: CustomTokenFailureFound,
  label: string,
  signsIn = false,
): ConnectionReason {
  const { host, status, error } = evidence;
  const kept: ConnectionReasonEvidence = {
    ...(host ? { host } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(evidence.retryAfterSeconds !== undefined ? { retryAfterSeconds: evidence.retryAfterSeconds } : {}),
  };
  switch (failure) {
    case 'client_rejected':
      return {
        code: 'key_rejected',
        summary: `The service refused ${label}'s OAuth app.`,
        evidence: kept,
        nextStep: `The token endpoint answered ${error ?? `HTTP ${status ?? 401} without saying why`}: the client ID or secret is most likely wrong. Ask the person to check both where they registered the app and enter them again on the setup page; never ask for the secret in chat.`,
      };
    case 'grant_refused':
      return {
        code: 'not_permitted',
        summary: `The service refused ${label}'s OAuth app: the app isn't allowed to get a token with its client ID and secret.`,
        evidence: kept,
        nextStep: signsIn
          ? 'The token endpoint answered unauthorized_client. Tell the person to allow the authorization code grant and refresh tokens for the app where they registered it, then sign in again from the setup page.'
          : 'The token endpoint answered unauthorized_client. Tell the person to allow the client credentials grant (some services call it machine-to-machine) for the app where they registered it, then enter it again on the setup page.',
      };
    case 'request_refused':
      return {
        code: 'inconclusive',
        summary: `${host ?? 'The service'} refused ${label}'s token request.`,
        evidence: kept,
        nextStep: `The token endpoint answered ${error ?? `HTTP ${status ?? 'error'}`}. Check the scopes, audience and resource the connection asks for against the service's docs, and fix them with update_connection.`,
      };
    case 'redirected':
      return {
        code: 'inconclusive',
        summary: `${label}'s token URL answered with a redirect, which Chickpea doesn't follow, so no token came back.`,
        evidence: kept,
        nextStep: 'Find the exact token URL in the service\'s docs and set it with update_connection.',
      };
    case 'unsupported_token':
      return {
        code: 'inconclusive',
        summary: `The service gave ${label} a token that isn't a Bearer token, the only kind Chickpea sends.`,
        evidence: kept,
        nextStep: 'Tell the person Chickpea can\'t use this service\'s tokens yet.',
      };
    case 'unavailable':
      if (status === 429 || (status !== undefined && status >= 500)) {
        return { ...apiAnswerReason({ status, ...(host ? { host } : {}) }), evidence: kept };
      }
      return error === 'invalid_metadata'
        ? {
          code: 'inconclusive',
          summary: `Chickpea couldn't read where ${label} gets its token from its authorization server's details.`,
          evidence: kept,
          nextStep: 'Check the issuer the connection names against the service\'s docs, or name its token URL instead with update_connection.',
        }
        : apiUnreachableReason(host);
    case 'not_usable':
      return signsIn
        ? {
          code: 'needs_sign_in',
          summary: `${label} has no sign-in Chickpea can use right now.`,
          evidence: kept,
          nextStep: 'Send the person a link to sign in again: reconnect_service, or request_setup in Slack.',
        }
        : {
          code: 'needs_sign_in',
          summary: `${label} has no OAuth app Chickpea can use right now.`,
          evidence: kept,
          nextStep: 'Send the person a link to enter the app\'s client ID and secret again: reconnect_service, or request_setup in Slack.',
        };
    case 'sign_in_expired':
      return {
        code: 'needs_sign_in',
        summary: `The sign-in to ${label} expired and couldn't be renewed.`,
        evidence: kept,
        nextStep: 'The token endpoint refused the sign-in\'s refresh token (invalid_grant). Send the person a link to sign in again: reconnect_service, or request_setup in Slack.',
      };
    case 'not_renewable':
      return {
        code: 'needs_sign_in',
        summary: `${label}'s sign-in ended, and the service gave Chickpea no way to renew it. Sign in again; to stay signed in, the app usually needs offline access.`,
        evidence: kept,
        nextStep: 'The service gave no refresh token, so the sign-in lasts only as long as its first token. Suggest adding the scope the service\'s docs name for refresh tokens (often offline_access) with update_connection, then send the person a link to sign in again.',
      };
  }
}

/** What the setup page and get_setup_status say of a sign-in the service gave no way to renew (D2 B8). */
export function signInLastsText(label: string, seconds: number): string {
  return `Signed in. ${label}'s sign-in lasts about ${durationText(seconds)}, because the service gave Chickpea no way to renew it. To stay signed in, the app usually needs offline access (often the offline_access scope).`;
}

function durationText(seconds: number): string {
  if (seconds < 90) return `${seconds} seconds`;
  if (seconds < 3_600) return `${Math.round(seconds / 60)} minutes`;
  const hours = Math.round(seconds / 3_600);
  if (hours < 48) return hours === 1 ? '1 hour' : `${hours} hours`;
  return `${Math.round(hours / 24)} days`;
}
