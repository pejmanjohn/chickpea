import type { JsonValue } from '@flue/runtime';

import { redactCredentialLikeContent } from '../security/content-validation.ts';

/** The shortest credential value redaction removes: shorter ones are too likely to be ordinary text. */
export const MIN_REDACTED_SECRET_LENGTH = 8;

/** A secret as a service may echo it: raw, percent- or form-encoded (either hex case), or in a JSON string. */
export function secretForms(secret: string): string[] {
  const percent = encodeURIComponent(secret);
  const form = new URLSearchParams({ v: secret }).toString().slice(2);
  const json = JSON.stringify(secret).slice(1, -1);
  return [...new Set([secret, percent, form, lowerHex(percent), lowerHex(form), json, json.replaceAll('/', '\\/')])];
}

function lowerHex(text: string): string {
  return text.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase());
}

/** Remove the turn's credential values, then anything credential-shaped. */
export function redactConnectionText(text: string, secrets: readonly string[]): string {
  let redacted = text;
  for (const secret of secrets) {
    if (secret.length >= MIN_REDACTED_SECRET_LENGTH) redacted = redacted.split(secret).join('[credential redacted]');
  }
  return redactCredentialLikeContent(redacted);
}

const TEXT_CONTENT_TYPE = /^text\/|json|xml|csv|javascript|x-www-form-urlencoded/i;

export interface ConnectionResponse {
  /** What the tool's result carries. */
  shown: Record<string, JsonValue>;
  /**
   * Asked for with `whole`: all of a text response that `shown` cut and that
   * is at most `whole.maxChars` long, redacted. JSON is indented, so it reads
   * line by line.
   */
  whole?: { text: string; json: boolean };
}

/**
 * The part of a connection's response the model reads back: parsed JSON when
 * it is JSON and fits, otherwise text. Text over `maxChars` is cut there, and
 * `responseChars` says how long it was. Cut JSON is returned as text, never
 * as a partial parse.
 */
export function readConnectionResponse(
  body: Uint8Array,
  contentType: string | undefined,
  secrets: readonly string[],
  options: {
    maxChars: number;
    summarizeBinary?: boolean;
    clean?: ((text: string) => string) | undefined;
    whole?: { maxChars: number };
  },
): ConnectionResponse {
  if (body.byteLength === 0) return { shown: {} };
  if (options.summarizeBinary && contentType && !TEXT_CONTENT_TYPE.test(contentType)) {
    return { shown: { binary: true, byteLength: body.byteLength, contentType } };
  }
  const redact = (text: string) => redactConnectionText(options.clean ? options.clean(text) : text, secrets);
  const text = redact(new TextDecoder().decode(body));
  const json = /json/i.test(contentType ?? '');
  if (text.length <= options.maxChars) {
    const parsed = json ? parseRedactedJson(text, redact) : undefined;
    return { shown: { response: parsed ? parsed.value : text } };
  }
  const shown = { response: text.slice(0, options.maxChars), responseTruncated: true, responseChars: text.length };
  if (!options.whole || text.length > options.whole.maxChars) return { shown };
  // Nesting too deep for redaction leaves the text as it came; anything redaction walked prints.
  const parsed = json ? parseRedactedJson(text, redact) : undefined;
  return { shown, whole: parsed ? { text: JSON.stringify(parsed.value, null, 2), json: true } : { text, json: false } };
}

/** The parse decodes JSON escapes, so each string is redacted again. */
function parseRedactedJson(text: string, redact: (text: string) => string): { value: JsonValue } | undefined {
  try {
    return { value: redactJson(JSON.parse(text) as JsonValue, redact) };
  } catch {
    return undefined;
  }
}

function redactJson(value: JsonValue, redact: (text: string) => string): JsonValue {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactJson(item, redact));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redactJson(item, redact)]));
}

/** A refusal the model can act on; `sent: false` means nothing left Chickpea. */
export function connectionRefusal<Reason extends string>(
  reason: Reason,
  message: string,
  extra: Record<string, JsonValue> = {},
): { output: JsonValue } {
  return { output: { ok: false, sent: false, reason, message, ...extra } as JsonValue };
}

/**
 * Map a scoped-fetch failure to a static category. Never the upstream error
 * text: it can echo the URL or headers.
 */
export function connectionFetchFailureReason(
  error: unknown,
): 'method_not_allowed' | 'url_not_allowed' | 'failed' {
  const name = error instanceof Error ? error.name : '';
  if (name === 'MethodNotAllowedError') return 'method_not_allowed';
  // A resolver outage is transient, not a scope restriction the model must
  // never retry.
  if (name === 'NetworkAccessDeniedError' && /DNS resolution failed/i.test((error as Error).message)) {
    return 'failed';
  }
  if (
    name === 'BlockedUrlError' ||
    name === 'NetworkAccessDeniedError' ||
    name === 'RedirectNotAllowedError' ||
    name === 'TooManyRedirectsError'
  ) {
    return 'url_not_allowed';
  }
  return 'failed';
}
