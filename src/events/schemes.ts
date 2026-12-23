/**
 * How each sender signs a webhook, as its own documentation says
 * (docs/design/event-triggers.md). One row per sender: where its signatures
 * are, what it signed, and what names the event.
 *
 * Nothing here is trusted until `readSignedEvent` returns an event. Headers a
 * sender does not sign may choose which events a trigger takes, and nothing
 * more: whoever holds one signed request could change them.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { eventTypeLabel } from '../routines/event-payload.ts';
import { isRecord } from '../security/content-validation.ts';

export const EVENT_SCHEMES = ['standard_webhooks', 'github', 'stripe', 'sentry', 'linear', 'zendesk'] as const;
export type EventScheme = typeof EVENT_SCHEMES[number];

/** A signed time further from now than this is a replay, or a clock that is wrong. */
export const SIGNED_TIME_TOLERANCE_MS = 5 * 60_000;

export interface SignedRequest {
  headers: Pick<Headers, 'get'>;
  body: Uint8Array;
}

export interface SignedEvent {
  type: string;
  /** From what the sender signed, so no one can make a repeat look new. */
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
  encoding: 'hex' | 'base64';
  key(secret: string): Uint8Array;
  claim(headers: Pick<Headers, 'get'>): Claim | undefined;
  type(headers: Pick<Headers, 'get'>, payload: Record<string, unknown>): unknown;
  /** The sender's own ID for the event, where it is signed. */
  id?(headers: Pick<Headers, 'get'>, payload: Record<string, unknown>): unknown;
  /** The time inside a signed body, where the headers carry none. */
  bodyTime?(payload: Record<string, unknown>): unknown;
  ping?: RegExp;
}

const utf8 = (text: string) => Buffer.from(text, 'utf8');
const seconds = (value: string | null | undefined) => value && /^\d{1,12}$/.test(value) ? Number(value) * 1_000 : undefined;
const withAction = (resource: unknown, action: unknown) => typeof action === 'string' ? `${String(resource)}.${action}` : resource;

const SCHEMES: Record<EventScheme, Scheme> = {
  standard_webhooks: {
    encoding: 'base64',
    key: (secret) => Buffer.from(secret.replace(/^whsec_/, ''), 'base64'),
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
    encoding: 'hex',
    key: utf8,
    claim(headers) {
      const signature = headers.get('x-hub-signature-256');
      return signature?.startsWith('sha256=') ? { signatures: [signature.slice(7)] } : undefined;
    },
    type: (headers, payload) => withAction(headers.get('x-github-event'), payload.action),
    ping: /^ping$/,
  },
  stripe: {
    encoding: 'hex',
    // The whole secret is the key, `whsec_` included.
    key: utf8,
    claim(headers) {
      const entries = (headers.get('stripe-signature') ?? '').split(',').map((entry) => entry.split('=', 2) as [string, string?]);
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
    encoding: 'hex',
    key: utf8,
    claim(headers) {
      const signature = headers.get('sentry-hook-signature');
      return signature ? { signatures: [signature] } : undefined;
    },
    type: (headers, payload) => withAction(headers.get('sentry-hook-resource'), payload.action),
    ping: /^installation(?:\.|$)/,
  },
  linear: {
    encoding: 'hex',
    key: utf8,
    claim(headers) {
      const signature = headers.get('linear-signature');
      return signature ? { signatures: [signature] } : undefined;
    },
    type: (_headers, payload) => withAction(payload.type, payload.action),
    bodyTime: (payload) => payload.webhookTimestamp,
  },
  zendesk: {
    encoding: 'base64',
    key: utf8,
    claim(headers) {
      const [signature, time] = ['x-zendesk-webhook-signature', 'x-zendesk-webhook-signature-timestamp'].map((name) => headers.get(name));
      const signedAt = time ? Date.parse(time) : Number.NaN;
      // An admin writes a Zendesk body, so two updates can send the same one. The signed time tells them apart.
      return signature && time && Number.isFinite(signedAt) ? { signatures: [signature], prefix: time, signedAt } : undefined;
    },
    type: (_headers, payload) => payload.type,
  },
};

const MAX_SIGNATURES = 8;

/** The event in a request its sender signed with `secret`, or why there is none. */
export function readSignedEvent(scheme: EventScheme, secret: string, request: SignedRequest, now: number): SignedEventResult {
  const rules = SCHEMES[scheme];
  const claim = rules.claim(request.headers);
  const key = rules.key(secret);
  if (!claim || key.byteLength === 0 || !signedBy(rules, key, claim, request.body)) return { kind: 'refused' };
  if (claim.signedAt !== undefined && !recent(claim.signedAt, now)) return { kind: 'refused' };

  const payload = readBody(request);
  const fields = isRecord(payload) ? payload : {};
  if (rules.bodyTime && !recent(rules.bodyTime(fields), now)) return { kind: 'refused' };
  const type = rules.type(request.headers, fields);
  if (rules.ping?.test(String(type))) return { kind: 'ping' };
  if (payload === undefined) return { kind: 'unreadable' };
  const id = rules.id?.(request.headers, fields);
  return { kind: 'event', event: {
    type: eventTypeLabel(type),
    dedupeKey: typeof id === 'string' && id
      ? `id:${id}`
      : `body:${createHash('sha256').update(claim.prefix ?? '').update('\0').update(request.body).digest('hex')}`,
    payload,
  } };
}

function signedBy(rules: Scheme, key: Uint8Array, claim: Claim, body: Uint8Array): boolean {
  const expected = createHmac('sha256', key).update(claim.prefix ?? '').update(body).digest();
  let matched = false;
  for (const signature of claim.signatures.slice(0, MAX_SIGNATURES)) {
    const given = Buffer.from(signature, rules.encoding);
    // Every signature is compared, so the time taken says nothing about which one matched.
    if (given.byteLength === expected.byteLength && timingSafeEqual(given, expected)) matched = true;
  }
  return matched;
}

const recent = (at: unknown, now: number) =>
  typeof at === 'number' && Number.isFinite(at) && Math.abs(now - at) <= SIGNED_TIME_TOLERANCE_MS;

/** JSON, or the JSON in the `payload` field GitHub sends for a form. */
function readBody({ headers, body }: SignedRequest): unknown {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    return JSON.parse(headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')
      ? new URLSearchParams(text).get('payload') ?? '' : text) as unknown;
  } catch {
    return undefined;
  }
}
