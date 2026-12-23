/**
 * How each sender signs a webhook, as its own documentation says
 * (docs/design/event-triggers.md). One row per sender: where its signatures
 * are, what it signed, and what names the event.
 *
 * Nothing here is trusted until `readSignedEvent` returns an event. Whoever
 * holds one signed request can change any header its sender did not sign, so
 * the body is read by its own bytes and never by a header. Two things still
 * rest on unsigned headers, because their senders sign nothing better:
 * GitHub's and Sentry's event types, and Linear's and Zendesk's delivery IDs.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { eventTypeLabel } from '../routines/event-payload.ts';
import { isRecord } from '../security/content-validation.ts';

export const EVENT_SCHEMES = ['standard_webhooks', 'github', 'stripe', 'sentry', 'linear', 'zendesk'] as const;
export type EventScheme = typeof EVENT_SCHEMES[number];

/** A signed time further from now than this is a replay, or a clock that is wrong. */
export const SIGNED_TIME_TOLERANCE_MS = 5 * 60_000;
/**
 * Linear tries again a minute, then an hour, then six hours later, and does
 * not say whether it signs a new time. Its key leaves the time out and is kept
 * for days, so a repeat is known either way and the longer wait lets no replay in.
 */
export const LINEAR_TIME_TOLERANCE_MS = 8 * 60 * 60_000;

export interface SignedRequest {
  headers: Pick<Headers, 'get'>;
  body: Uint8Array;
}

export interface SignedEvent {
  type: string;
  /** What makes a repeat a repeat: the sender's signed ID, or a hash of what it signed. */
  dedupeKey: string;
  payload: unknown;
}

/** `ping`: the sender's own test of the address, which starts nothing. `unreadable`: signed, but not JSON. */
export type SignedEventResult = { kind: 'event'; event: SignedEvent } | { kind: 'ping' } | { kind: 'unreadable' } | { kind: 'refused' };

interface Claim {
  signatures: string[];
  /** What was signed before the body. */
  prefix?: string;
  /** Missing where the sender signs no time in its headers. */
  signedAt?: number;
}

interface Scheme {
  /** Whose presence is worth a look in the store. */
  header: string;
  encoding: 'hex' | 'base64';
  /** Undefined for a secret its sender could not have issued. */
  key(secret: string): Uint8Array | undefined;
  claim(headers: Pick<Headers, 'get'>): Claim | undefined;
  type(headers: Pick<Headers, 'get'>, payload: Record<string, unknown>): unknown;
  /** The sender's own ID for the event, where it is signed. */
  id?(headers: Pick<Headers, 'get'>, payload: Record<string, unknown>): unknown;
  /** The time inside a signed body, where the headers carry none. */
  bodyTime?(payload: Record<string, unknown>): unknown;
  timeTolerance?: number;
  /** The sender's test of the address, or news of its own app. Told from the signed body. */
  ping?(payload: Record<string, unknown>): boolean;
  /** Whether it may send its JSON in a form's `payload` field. */
  form?: true;
}

const utf8 = (text: string) => text ? Buffer.from(text, 'utf8') : undefined;
const canonical = (text: string, encoding: 'hex' | 'base64') => encoding === 'hex' ? text.toLowerCase() : text;
const seconds = (value: string | null | undefined) => value && /^\d{1,12}$/.test(value) ? Number(value) * 1_000 : undefined;
const withAction = (resource: unknown, action: unknown) => typeof action === 'string' ? `${String(resource)}.${action}` : resource;

const SCHEMES: Record<EventScheme, Scheme> = {
  standard_webhooks: {
    header: 'webhook-signature',
    encoding: 'base64',
    key(secret) {
      const text = secret.replace(/^whsec_/, '');
      const key = Buffer.from(text, 'base64');
      return key.toString('base64') === text && key.byteLength >= 24 && key.byteLength <= 64 ? key : undefined;
    },
    claim(headers) {
      const [id, time, signature] = ['webhook-id', 'webhook-timestamp', 'webhook-signature'].map((name) => headers.get(name));
      const signedAt = seconds(time);
      if (!id || id.length > 256 || signedAt === undefined || !signature) return undefined;
      return {
        signatures: signature.split(' ').flatMap((entry) => entry.startsWith('v1,') ? [entry.slice(3)] : []),
        prefix: `${id}.${time}.`, signedAt,
      };
    },
    type: (_headers, payload) => payload.type,
    id: (headers) => headers.get('webhook-id'),
  },
  github: {
    header: 'x-hub-signature-256',
    encoding: 'hex',
    key: utf8,
    claim(headers) {
      const signature = headers.get('x-hub-signature-256');
      return signature?.startsWith('sha256=') ? { signatures: [signature.slice(7)] } : undefined;
    },
    type: (headers, payload) => withAction(headers.get('x-github-event'), payload.action),
    ping: (payload) => typeof payload.zen === 'string' && 'hook_id' in payload,
    form: true,
  },
  stripe: {
    header: 'stripe-signature',
    encoding: 'hex',
    // The whole secret is the key, `whsec_` included.
    key: utf8,
    claim(headers) {
      const entries = (headers.get('stripe-signature') ?? '').split(',').map((entry) => {
        const at = entry.indexOf('=');
        return [entry.slice(0, at), entry.slice(at + 1)] as const;
      });
      const time = entries.find(([name]) => name === 't')?.[1];
      const signedAt = seconds(time);
      // One signature per secret while a secret is being replaced. Other entries are not signed.
      return signedAt === undefined ? undefined
        : { signatures: entries.flatMap(([name, value]) => name === 'v1' && value ? [value] : []), prefix: `${time}.`, signedAt };
    },
    type: (_headers, payload) => payload.type,
    id: (_headers, payload) => payload.id,
  },
  sentry: {
    header: 'sentry-hook-signature',
    encoding: 'hex',
    key: utf8,
    claim(headers) {
      const signature = headers.get('sentry-hook-signature');
      return signature ? { signatures: [signature] } : undefined;
    },
    type: (headers, payload) => withAction(headers.get('sentry-hook-resource'), payload.action),
    // It carries a code that grants access to the sender's own app.
    ping: (payload) => isRecord(payload.data) && isRecord(payload.data.installation),
  },
  linear: {
    header: 'linear-signature',
    encoding: 'hex',
    key: utf8,
    claim(headers) {
      const signature = headers.get('linear-signature');
      return signature ? { signatures: [signature] } : undefined;
    },
    type: (_headers, payload) => withAction(payload.type, payload.action),
    bodyTime: (payload) => payload.webhookTimestamp,
    timeTolerance: LINEAR_TIME_TOLERANCE_MS,
    id: (_headers, { webhookTimestamp: _sentAt, ...event }) => createHash('sha256').update(JSON.stringify(event)).digest('hex'),
  },
  zendesk: {
    header: 'x-zendesk-webhook-signature',
    encoding: 'base64',
    key: utf8,
    claim(headers) {
      const [signature, time] = ['x-zendesk-webhook-signature', 'x-zendesk-webhook-signature-timestamp'].map((name) => headers.get(name));
      const signedAt = time ? Date.parse(time) : Number.NaN;
      return signature && time && Number.isFinite(signedAt) ? { signatures: [signature], prefix: time, signedAt } : undefined;
    },
    type: (_headers, payload) => payload.type,
    // An admin writes the body and the signed time counts seconds, so two updates can sign the same thing. The
    // unsigned ID tells them apart. Changing it replays a request for the five minutes its signed time lasts.
    id: (headers) => headers.get('x-zendesk-webhook-invocation-id')?.slice(0, 200),
  },
};

/** Whether any sender's signature is here. Asked first, so a request with none costs the store nothing. */
export function carriesSignature(headers: Pick<Headers, 'get'>): boolean {
  return Object.values(SCHEMES).some(({ header }) => Boolean(headers.get(header)));
}

/** Whether `secret` is one this sender could sign with. */
export function usableSecret(scheme: EventScheme, secret: string): boolean {
  return SCHEMES[scheme].key(secret) !== undefined;
}

/** The event in a request its sender signed with `secret`, or why there is none. */
export function readSignedEvent(scheme: EventScheme, secret: string, request: SignedRequest, now: number): SignedEventResult {
  const rules = SCHEMES[scheme];
  const claim = rules.claim(request.headers);
  const key = rules.key(secret);
  const tolerance = rules.timeTolerance ?? SIGNED_TIME_TOLERANCE_MS;
  if (!claim || !key || !signedBy(rules, key, claim, request.body)) return { kind: 'refused' };
  if (claim.signedAt !== undefined && !recent(claim.signedAt, now, tolerance)) return { kind: 'refused' };

  const payload = readBody(request.body, rules.form === true);
  const fields = isRecord(payload) ? payload : {};
  if (rules.bodyTime && !recent(rules.bodyTime(fields), now, tolerance)) return { kind: 'refused' };
  const told = whatItTells(rules, request.headers, payload);
  if (told.kind !== 'event') return told;
  const id = rules.id?.(request.headers, fields);
  return { kind: 'event', event: {
    type: told.type,
    dedupeKey: typeof id === 'string' && id
      ? `id:${id}`
      : `body:${createHash('sha256').update(claim.prefix ?? '').update('\0').update(request.body).digest('hex')}`,
    payload,
  } };
}

type Told = { kind: 'event'; type: string; payload: unknown } | { kind: 'ping' } | { kind: 'unreadable' };

/**
 * What a sample would be read as, had its sender signed and sent it just now.
 * It is only ever told back to whoever typed it. `name` is what GitHub and
 * Sentry send in a header. A time in the body may be old, as in any event
 * copied from a log. `untimed`: it has none, so no signature would save it.
 */
export function readSampleEvent(scheme: EventScheme, name: string | undefined, body: string): Told | { kind: 'untimed' } {
  const rules = SCHEMES[scheme];
  const payload = readBody(new TextEncoder().encode(body), rules.form === true);
  if (payload !== undefined && rules.bodyTime && !Number.isFinite(rules.bodyTime(isRecord(payload) ? payload : {}))) return { kind: 'untimed' };
  return whatItTells(rules, { get: () => name ?? null }, payload);
}

/** Whether this sender names its events in a header, so a body alone does not say what happened. */
export const namesEventsInHeader = (scheme: EventScheme): boolean => scheme === 'github' || scheme === 'sentry';

function whatItTells(rules: Scheme, headers: Pick<Headers, 'get'>, payload: unknown): Told {
  if (payload === undefined) return { kind: 'unreadable' };
  const fields = isRecord(payload) ? payload : {};
  if (rules.ping?.(fields)) return { kind: 'ping' };
  return { kind: 'event', type: eventTypeLabel(rules.type(headers, fields)), payload };
}

function signedBy(rules: Scheme, key: Uint8Array, claim: Claim, body: Uint8Array): boolean {
  const expected = createHmac('sha256', key).update(claim.prefix ?? '').update(body).digest();
  let matched = false;
  for (const signature of claim.signatures) {
    const given = Buffer.from(signature, rules.encoding);
    // Node skips what is not hex or base64, so what it read must be what was sent.
    if (given.byteLength !== expected.byteLength || given.toString(rules.encoding) !== canonical(signature, rules.encoding)) continue;
    // Every signature is compared, so the time taken says nothing about which one matched.
    if (timingSafeEqual(given, expected)) matched = true;
  }
  return matched;
}

const recent = (at: unknown, now: number, tolerance: number) =>
  typeof at === 'number' && Number.isFinite(at) && Math.abs(now - at) <= tolerance;

/** The same bytes always read as the same event: JSON if they are JSON, and only then a form. */
function readBody(body: Uint8Array, form: boolean): unknown {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(body); } catch { return undefined; }
  return parseJson(text) ?? (form ? parseJson(new URLSearchParams(text).get('payload') ?? '') : undefined);
}

function parseJson(text: string): unknown {
  try {
    // JSON `null` is no event either.
    return JSON.parse(text) as unknown ?? undefined;
  } catch {
    return undefined;
  }
}
