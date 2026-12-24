/**
 * How each sender signs a webhook, as its own documentation says
 * (docs/design/event-triggers.md). One row per sender: where its signatures
 * are, what it signed, and what names the event.
 *
 * Nothing here is trusted until `readSignedEvent` returns an event. Whoever
 * holds one signed request can change any header its sender did not sign, so
 * the body is read by its own bytes and never by a header. Two things still
 * rest on unsigned headers, because their senders sign nothing better:
 * GitHub's and Sentry's event types, and Zendesk's delivery IDs.
 *
 * Datadog, Amplitude, Salesforce and HubSpot's workflows sign nothing. They
 * repeat a password that Chickpea made, so whoever has it may say anything.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { eventTypeLabel } from '../routines/event-payload.ts';
import { isRecord } from '../security/content-validation.ts';

export const EVENT_SCHEMES = ['standard_webhooks', 'github', 'stripe', 'sentry', 'linear', 'zendesk',
  'jira', 'pagerduty', 'posthog', 'granola', 'attio', 'customer_io', 'klaviyo', 'datadog', 'amplitude', 'salesforce', 'hubspot', 'notion'] as const;
export type EventScheme = typeof EVENT_SCHEMES[number];

/** Where a sender that cannot sign puts its password. Cloudflare's logs hide a header whose name says "secret". */
export const PASSWORD_HEADER = 'x-chickpea-secret';

/** A signed time further from now than this is a replay, or a clock that is wrong. */
export const SIGNED_TIME_TOLERANCE_MS = 5 * 60_000;
/**
 * Linear tries again a minute, then an hour, then six hours later, and does
 * not say whether it signs a new time. Its key leaves the time out and is kept
 * for days, so a repeat is known either way and the longer wait lets no replay in.
 */
export const LINEAR_TIME_TOLERANCE_MS = 8 * 60 * 60_000;
/**
 * Customer.io and Klaviyo try again for days, an hour or more apart, and do not
 * say whether they sign a new time either. They do sign each event's ID, which
 * is kept for longer than this. An event is worth no run after a day.
 */
export const RESENT_TIME_TOLERANCE_MS = 24 * 60 * 60_000;
/**
 * Jira and PagerDuty sign no time for the request, but say when the event
 * happened. One older than this is a copy: its key goes a day later.
 */
export const EVENT_AGE_LIMIT_MS = 6 * 24 * 60 * 60_000;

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
export type SignedEventResult = { kind: 'events'; events: SignedEvent[] } | { kind: 'ping' } | { kind: 'unreadable' } | { kind: 'refused' };

interface Claim {
  signatures: string[];
  /** What was signed before the body, and after it. */
  prefix?: string;
  suffix?: string;
  /** Missing where the sender signs no time in its headers. */
  signedAt?: number;
  /** What a sender that signs nothing sent in place of a signature. */
  password?: string;
}

interface Scheme {
  /** Whose presence is worth a look in the store. */
  header: string;
  encoding: 'hex' | 'base64';
  /** Undefined for a secret its sender could not have issued. */
  key(secret: string): Uint8Array | undefined;
  claim(headers: Pick<Headers, 'get'>): Claim | undefined;
  /** Where one request can carry several events: the list in its body. The rest of this then reads one of them. */
  events?(payload: Record<string, unknown>): unknown;
  type(headers: Pick<Headers, 'get'>, event: Record<string, unknown>): unknown;
  /** The sender's own ID for the event, where it is signed. */
  id?(headers: Pick<Headers, 'get'>, event: Record<string, unknown>): unknown;
  /** The time inside a signed body, where the headers carry none. */
  bodyTime?(payload: Record<string, unknown>): unknown;
  timeTolerance?: number;
  /** When the event happened, where its body says so and nothing else is signed that would age. */
  happenedAt?(payload: Record<string, unknown>): unknown;
  /** The sender's test of the address, or news of its own app. Told from the signed body. */
  ping?(payload: Record<string, unknown>): boolean;
  /** Whether it may send its JSON in a form's `payload` field. */
  form?: true;
}

/** No text that is a link or says anything, because whoever knows the address can post one for its owner to see. */
const OFFERED_SECRET = /^[A-Za-z0-9_-]{16,200}$/;

const utf8 = (text: string) => text ? Buffer.from(text, 'utf8') : undefined;
const canonical = (text: string, encoding: 'hex' | 'base64') => encoding === 'hex' ? text.toLowerCase() : text;
const seconds = (value: string | null | undefined) => value && /^\d{1,12}$/.test(value) ? Number(value) * 1_000 : undefined;
const withAction = (resource: unknown, action: unknown) => typeof action === 'string' ? `${String(resource)}.${action}` : resource;
const within = (value: unknown): Record<string, unknown> => isRecord(value) ? value : {};

/** A sender that signs its body and nothing else, in hex. */
const signsBody = (header: string, lead = ''): Pick<Scheme, 'header' | 'encoding' | 'key' | 'claim'> => ({
  header,
  encoding: 'hex',
  key: utf8,
  claim(headers) {
    const signature = headers.get(header);
    return signature?.startsWith(lead) ? { signatures: [signature.slice(lead.length)] } : undefined;
  },
});

/** A sender that repeats its password in a header, as it is. */
const sendsPassword = (header: string): Pick<Scheme, 'header' | 'encoding' | 'key' | 'claim'> => ({
  header,
  encoding: 'hex',
  key: utf8,
  claim(headers) {
    const password = headers.get(header);
    return password ? { signatures: [], password } : undefined;
  },
});

/** https://www.standardwebhooks.com. Each sender that follows it names its events in its own way. */
const STANDARD_WEBHOOKS: Pick<Scheme, 'header' | 'encoding' | 'key' | 'claim' | 'id'> = {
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
  id: (headers) => headers.get('webhook-id'),
};

const SCHEMES: Record<EventScheme, Scheme> = {
  standard_webhooks: { ...STANDARD_WEBHOOKS, type: (_headers, payload) => payload.type },
  github: {
    ...signsBody('x-hub-signature-256', 'sha256='),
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
    ...signsBody('sentry-hook-signature'),
    type: (headers, payload) => withAction(headers.get('sentry-hook-resource'), payload.action),
    // It carries a code that grants access to the sender's own app.
    ping: (payload) => isRecord(payload.data) && isRecord(payload.data.installation),
  },
  linear: {
    ...signsBody('linear-signature'),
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
  // Its body holds the time to the millisecond, so no two events have the same one.
  jira: { ...signsBody('x-hub-signature', 'sha256='), type: (_headers, payload) => payload.webhookEvent, happenedAt: (payload) => payload.timestamp },
  pagerduty: {
    header: 'x-pagerduty-signature',
    encoding: 'hex',
    key: utf8,
    claim(headers) {
      // One signature per secret while a secret is being replaced.
      const signatures = (headers.get('x-pagerduty-signature') ?? '').split(',').map((entry) => entry.trim());
      return { signatures: signatures.flatMap((entry) => entry.startsWith('v1=') ? [entry.slice(3)] : []) };
    },
    type: (_headers, payload) => within(payload.event).event_type,
    id: (_headers, payload) => within(payload.event).id,
    ping: (payload) => within(payload.event).event_type === 'pagey.ping',
    happenedAt: (payload) => Date.parse(String(within(payload.event).occurred_at)),
  },
  // As its webhook sends an event unless somebody rewrites the body there. Its own events are named `$like_this`.
  posthog: { ...STANDARD_WEBHOOKS, type: (_headers, payload) => { const { event } = within(payload.event); return typeof event === 'string' ? event.replace(/^\$/, '') : event; } },
  granola: { ...STANDARD_WEBHOOKS, type: (_headers, payload) => payload.event_type },
  attio: {
    ...signsBody('attio-signature'),
    // It signs neither an ID nor a time, only which record it is about. Something is created once, so its body tells
    // a repeat. The same field can change twice, and nothing signed tells that from a copy, so changes are not taken.
    events: ({ events }) => Array.isArray(events) ? events.filter((event) => String(within(event).event_type).endsWith('.created')) : events,
    type: (_headers, event) => event.event_type,
  },
  customer_io: {
    header: 'x-cio-signature',
    encoding: 'hex',
    key: utf8,
    claim(headers) {
      const [signature, time] = ['x-cio-signature', 'x-cio-timestamp'].map((name) => headers.get(name));
      const signedAt = seconds(time);
      return signature && signedAt !== undefined ? { signatures: [signature], prefix: `v0:${time}:`, signedAt } : undefined;
    },
    timeTolerance: RESENT_TIME_TOLERANCE_MS,
    // Spelled as its own settings spell them, such as `email_bounced`.
    type: (_headers, { object_type: object, metric }) =>
      typeof metric !== 'string' || metric.startsWith('cio_') ? metric : `${String(object)}_${metric}`,
    id: (_headers, payload) => payload.event_id,
  },
  klaviyo: {
    header: 'klaviyo-signature',
    encoding: 'hex',
    key: utf8,
    claim(headers) {
      const [signature, time] = ['klaviyo-signature', 'klaviyo-timestamp'].map((name) => headers.get(name));
      // Nothing is signed between the body and the time, so the time is taken in its one spelling.
      if (!signature || !time || !/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(time)) return undefined;
      const signedAt = Date.parse(time);
      return Number.isFinite(signedAt) ? { signatures: [signature], suffix: time, signedAt } : undefined;
    },
    timeTolerance: RESENT_TIME_TOLERANCE_MS,
    events: (payload) => payload.data,
    type: (_headers, event) => event.topic,
    id: (_headers, event) => event.external_id,
  },
  // Its body is the one that Admin gives to paste there. A name that Datadog did not fill in still starts with `$`.
  datadog: {
    ...sendsPassword(PASSWORD_HEADER),
    type: (_headers, { transition, event_type: type }) => typeof transition === 'string' && /^[A-Za-z]/.test(transition)
      ? `monitor.${transition.toLowerCase().replace(/[ -]/g, '_')}` : type,
    id: (_headers, { id, transition }) => typeof id === 'string' && /^\w/.test(id) ? `${id}:${String(transition)}` : undefined,
  },
  amplitude: { ...sendsPassword(PASSWORD_HEADER), type: (_headers, payload) => payload.event_type, id: (_headers, payload) => payload.uuid ?? payload.$insert_id },
  // The run of the flow that sent it, where its owner filled that in. One run may be about several records.
  salesforce: { ...sendsPassword(PASSWORD_HEADER), type: (_headers, payload) => payload.type,
    id: (_headers, { event_id: run, type, id }) => typeof run === 'string' && run ? `${run}:${String(type)}:${String(id)}` : undefined },
  // Its own page shows this header and no other. A workflow has no ID for its runs to send, so the body tells a repeat:
  // Admin has its owner put in it when the record last changed.
  hubspot: { ...sendsPassword('authorization'), type: (_headers, payload) => payload.event },
  // It tries for a day, and signs which try this is. The ID stays the same.
  notion: {
    ...signsBody('x-notion-signature', 'sha256='),
    key: (secret) => OFFERED_SECRET.test(secret) ? utf8(secret) : undefined,
    type: (_headers, payload) => payload.type,
    id: (_headers, payload) => payload.id,
    happenedAt: (payload) => Date.parse(String(payload.timestamp)),
  },
};

/** Whether any sender's signature is here. Asked first: a request with none costs the store nothing, unless it offers a secret. */
export function carriesSignature(headers: Pick<Headers, 'get'>): boolean {
  return Object.values(SCHEMES).some(({ header }) => Boolean(headers.get(header)));
}

/** Whether `secret` is one this sender could sign with. */
export function usableSecret(scheme: EventScheme, secret: string): boolean {
  return SCHEMES[scheme].key(secret) !== undefined;
}

/** Whether this sender makes its own secret and posts it to the address once, before it signs anything with it. */
export const offersSecret = (scheme: EventScheme): boolean => scheme === 'notion';

/**
 * The secret in such a post. It is known by its body alone, which holds nothing else: nobody says whether Notion
 * signs it, and whatever signed it proves nothing yet. No event is only that.
 */
export function offeredSecret(body: Uint8Array): string | undefined {
  const payload = within(readBody(body, false));
  const { verification_token: offer, ...more } = payload;
  return Object.keys(more).length === 0 && typeof offer === 'string' && OFFERED_SECRET.test(offer) ? offer : undefined;
}

/** The events in a request its sender signed with `secret`, or why there are none. */
export function readSignedEvent(scheme: EventScheme, secret: string, request: SignedRequest, now: number): SignedEventResult {
  const rules = SCHEMES[scheme];
  const claim = rules.claim(request.headers);
  const key = rules.key(secret);
  const tolerance = rules.timeTolerance ?? SIGNED_TIME_TOLERANCE_MS;
  if (!claim || !key || !signedBy(rules, key, claim, request.body)) return { kind: 'refused' };
  if (claim.signedAt !== undefined && !recent(claim.signedAt, now, tolerance)) return { kind: 'refused' };

  const payload = readBody(request.body, rules.form === true);
  if (rules.bodyTime && !recent(rules.bodyTime(within(payload)), now, tolerance)) return { kind: 'refused' };
  const happenedAt = rules.happenedAt?.(within(payload));
  if (typeof happenedAt === 'number' && now - happenedAt > EVENT_AGE_LIMIT_MS) return { kind: 'refused' };
  const told = whatItTells(rules, request.headers, payload);
  if (told.kind !== 'events') return told;
  const signed = createHash('sha256').update(claim.prefix ?? '').update('\0').update(request.body).digest('hex');
  return { kind: 'events', events: told.events.map(({ type, payload: event }, at) => {
    const id = rules.id?.(request.headers, within(event));
    return { type, dedupeKey: typeof id === 'string' && id ? `id:${id}` : `body:${signed}${at ? `:${at}` : ''}`, payload: event };
  }) };
}

interface ToldEvent { type: string; payload: unknown }
type Told = { kind: 'events'; events: ToldEvent[] } | { kind: 'ping' } | { kind: 'unreadable' };

/**
 * What a sample would be read as, had its sender signed and sent it just now.
 * It is only ever told back to whoever typed it. `name` is what GitHub and
 * Sentry send in a header. A time in the body may be old, as in any event
 * copied from a log. `untimed`: it has none, so no signature would save it.
 * Of several events in one body, it is the first. `empty`: there are none in it.
 */
export function readSampleEvent(scheme: EventScheme, name: string | undefined, body: string):
{ kind: 'event' } & ToldEvent | Exclude<Told, { kind: 'events' }> | { kind: 'untimed' } | { kind: 'empty' } {
  const rules = SCHEMES[scheme];
  const payload = readBody(new TextEncoder().encode(body), rules.form === true);
  if (payload !== undefined && rules.bodyTime && !Number.isFinite(rules.bodyTime(within(payload)))) return { kind: 'untimed' };
  const told = whatItTells(rules, { get: () => name ?? null }, payload);
  if (told.kind !== 'events') return told;
  const [first] = told.events;
  return first ? { kind: 'event', ...first } : { kind: 'empty' };
}

/** Whether this sender names its events in a header, so a body alone does not say what happened. */
export const namesEventsInHeader = (scheme: EventScheme): boolean => scheme === 'github' || scheme === 'sentry';

function whatItTells(rules: Scheme, headers: Pick<Headers, 'get'>, payload: unknown): Told {
  if (payload === undefined) return { kind: 'unreadable' };
  if (rules.ping?.(within(payload))) return { kind: 'ping' };
  const listed = rules.events?.(within(payload));
  return { kind: 'events', events: (Array.isArray(listed) ? listed as unknown[] : [payload])
    .map((event) => ({ type: eventTypeLabel(rules.type(headers, within(event))), payload: event })) };
}

function signedBy(rules: Scheme, key: Uint8Array, claim: Claim, body: Uint8Array): boolean {
  // Compared by their hashes, which are as long as each other whatever was sent.
  if (claim.password !== undefined) return timingSafeEqual(sha256(claim.password), sha256(key));
  const expected = createHmac('sha256', key).update(claim.prefix ?? '').update(body).update(claim.suffix ?? '').digest();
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

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest();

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
