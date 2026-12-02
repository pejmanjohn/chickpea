/**
 * Whether a URL, or one of its path segments or query parameters, looks like
 * it carries a key or token. inspect_connection refuses such a URL. A server
 * URL that holds its secret cleans such a part out of what comes back, and
 * every other part that isn't a plain name too (connections/server-url.ts).
 */
import { hasCredentialLikeContent } from '../security/content-validation.ts';

/** Query parameter names that carry a credential, such as api_key, apiKey, token or sig. */
const KEY_LIKE_PARAMETER =
  /(?:^|[^a-z])(?:api[-_]?key|key|token|access[-_]?token|secret|password|passwd|pwd|auth|authorization|sig|signature|credentials?|code)s?(?:$|[^a-z])/i;

export function credentialLikeUrl(raw: string): boolean {
  if (hasCredentialLikeContent(raw)) return true;
  const url = new URL(raw);
  for (const [name, value] of url.searchParams) {
    if (keyLikeParameter(name)) return true;
    if (opaqueSegment(value)) return true;
  }
  return url.pathname.split('/').some((segment) => opaqueSegment(segment));
}

/** A query parameter name that carries a credential. authToken reads as auth_Token, so a camelCase name meets the same rule. */
export function keyLikeParameter(name: string): boolean {
  return KEY_LIKE_PARAMETER.test(name.replace(/([a-z0-9])([A-Z])/g, '$1_$2'));
}

/** A path segment or query value that looks like a key or token. */
export function credentialLikeSegment(raw: string): boolean {
  return hasCredentialLikeContent(raw) || opaqueSegment(raw);
}

/**
 * Long enough and random enough to be a token: one long run; a number or hex
 * string of 16 or more, as random bytes print, which no word, date or version
 * reaches; or a mixed letter-and-digit run in a long segment. An ID people
 * read mixes in letters past f, so a 17-character one such as appAbC123dEf456Gh
 * passes, while a UUID, which vendors' MCP URLs carry as their access, doesn't.
 */
function opaqueSegment(raw: string): boolean {
  let segment: string;
  try {
    segment = decodeURIComponent(raw);
  } catch {
    segment = raw;
  }
  const runs = segment.split(/[^A-Za-z0-9]+/);
  if (runs.some((run) => run.length >= 32 || (run.length >= 16 && /\d/.test(run) && /^[0-9A-Fa-f]+$/.test(run)))) return true;
  return segment.length >= 20 && runs.some((run) => run.length >= 8 && /\d/.test(run) && /[A-Za-z]/.test(run));
}
