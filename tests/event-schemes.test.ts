/**
 * Each sender's signature, checked against its own published values where it
 * publishes any, and the filter that decides what a signed event may start.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';

import * as v from 'valibot';

import { correlationHash, eventFilterSchema, matchesEventFilter, type EventFilter } from '../src/events/filter.ts';
import { LINEAR_TIME_TOLERANCE_MS, namesEventsInHeader, readSampleEvent, readSignedEvent, SIGNED_TIME_TOLERANCE_MS, usableSecret, type EventScheme } from '../src/events/schemes.ts';

const NOW = Date.UTC(2026, 10, 30, 8, 0);
const bytes = (text: string) => new TextEncoder().encode(text);
const read = (scheme: EventScheme, secret: string, headers: Record<string, string>, body: string, now = NOW) =>
  readSignedEvent(scheme, secret, { headers: new Headers(headers), body: bytes(body) }, now);

test('the published Standard Webhooks example verifies, at its own time only', () => {
  const at = 1_614_265_330_000;
  const headers = { 'webhook-id': 'msg_p5jXN8AQM9LWM0D4loKWxJek', 'webhook-timestamp': '1614265330',
    'webhook-signature': 'v1a,unknown v1,AAAA v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=' };
  const check = (secret: string, now: number, change: Record<string, string> = {}, body = '{"test": 2432232314}') =>
    read('standard_webhooks', secret, { ...headers, ...change }, body, now).kind;
  const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  assert.equal(check(secret, at), 'event');
  assert.equal(check(secret.slice(6), at), 'event', 'with or without its prefix');
  assert.equal(check(secret, at + SIGNED_TIME_TOLERANCE_MS), 'event');
  for (const [name, result] of Object.entries({
    late: check(secret, at + SIGNED_TIME_TOLERANCE_MS + 1), early: check(secret, at - SIGNED_TIME_TOLERANCE_MS - 1),
    'another id': check(secret, at, { 'webhook-id': 'msg_other' }), 'another time': check(secret, at, { 'webhook-timestamp': '1614265331' }),
    'another body': check(secret, at, {}, '{"test": 2432232315}'), 'another secret': check('whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', at),
    'an empty secret': check('whsec_', at), 'no signature': check(secret, at, { 'webhook-signature': '' }),
  })) assert.equal(result, 'refused', name);
});

test('the published GitHub example verifies', () => {
  const headers = { 'x-hub-signature-256': 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17', 'x-github-event': 'push' };
  assert.equal(read('github', "It's a Secret to Everybody", headers, 'Hello, World!').kind, 'unreadable', 'signed, and not JSON');
  assert.equal(read('github', "It's a Secret to Everybody", headers, 'Hello, World.').kind, 'refused');
});

const SECRET = 'whsec_provider-secret';
const hmac = (message: string, encoding: 'hex' | 'base64' = 'hex') => createHmac('sha256', SECRET).update(message).digest(encoding);
/** A request each sender would sign. `at` moves its signed time. */
const SENT: Record<Exclude<EventScheme, 'standard_webhooks'>, { type: string; body: string; sign(body: string, at?: number): Record<string, string> }> = {
  github: { type: 'issues.opened', body: '{"action":"opened"}', sign: (body) => ({ 'x-github-event': 'issues', 'x-hub-signature-256': `sha256=${hmac(body)}` }) },
  stripe: { type: 'invoice.payment_failed', body: '{"id":"evt_1","type":"invoice.payment_failed"}',
    sign: (body, at = NOW) => ({ 'stripe-signature': `t=${at / 1000},v1=${'0'.repeat(64)},v1=${hmac(`${at / 1000}.${body}`)},v0=x,payload=a25aefc6` }) },
  sentry: { type: 'issue.created', body: '{"action":"created"}', sign: (body) => ({ 'sentry-hook-resource': 'issue', 'sentry-hook-signature': hmac(body) }) },
  linear: { type: 'Issue.update', body: `{"type":"Issue","action":"update","webhookTimestamp":${NOW}}`, sign: (body) => ({ 'linear-signature': hmac(body) }) },
  zendesk: { type: 'zen:event-type:ticket.created', body: '{"type":"zen:event-type:ticket.created"}',
    sign: (body, at = NOW) => ({ 'x-zendesk-webhook-signature': hmac(new Date(at).toISOString() + body, 'base64'), 'x-zendesk-webhook-signature-timestamp': new Date(at).toISOString() }) },
};

for (const [scheme, { type, body, sign }] of Object.entries(SENT) as Array<[keyof typeof SENT, (typeof SENT)['github']]>) {
  test(`${scheme}: a signed request is read, and one changed in any signed part is refused`, () => {
    const signed = read(scheme, SECRET, sign(body), body);
    assert.ok(signed.kind === 'event', signed.kind);
    assert.equal(signed.event.type, type);
    assert.deepEqual(signed.event.payload, JSON.parse(body));
    assert.equal(read(scheme, SECRET, sign(body), `${body} `).kind, 'refused', 'another body');
    assert.equal(read(scheme, 'another', sign(body), body).kind, 'refused', 'another secret');
    assert.equal(read(scheme, '', sign(body), body).kind, 'refused', 'no secret');
    assert.equal(read(scheme, SECRET, {}, body).kind, 'refused', 'no headers');
    for (const name of Object.keys(sign(body)).filter((header) => header.includes('signature'))) {
      assert.equal(read(scheme, SECRET, { ...sign(body), [name]: 'zz' }, body).kind, 'refused', `${name} that is no signature`);
    }
  });
}

test('a sample is read as the request its sender signs', () => {
  for (const [scheme, { body, sign }] of Object.entries(SENT) as Array<[keyof typeof SENT, (typeof SENT)['github']]>) {
    const signed = read(scheme, SECRET, sign(body), body);
    assert.ok(signed.kind === 'event', scheme);
    const name = { github: 'issues', sentry: 'issue' }[scheme as string];
    assert.equal(namesEventsInHeader(scheme), name !== undefined, scheme);
    assert.deepEqual(readSampleEvent(scheme, name, body), { kind: 'event', type: signed.event.type, payload: signed.event.payload }, scheme);
  }
  assert.equal(readSampleEvent('github', 'ping', '{"zen":"Design for failure.","hook_id":1}').kind, 'ping');
  for (const text of ['', 'not json', 'null']) assert.equal(readSampleEvent('stripe', undefined, text).kind, 'unreadable', text);
  // The address refuses a Linear body without its time. An old time is what any event copied from a log has.
  const linear = (body: string) => readSampleEvent('linear', undefined, body).kind;
  assert.deepEqual([linear('{"type":"Issue"}'), linear('{"type":"Issue","webhookTimestamp":"soon"}'), linear('[]'), linear('nonsense')], ['untimed', 'untimed', 'untimed', 'unreadable']);
  assert.equal(linear('{"type":"Issue","webhookTimestamp":1}'), 'event');
});

test('a signature that is nearly right is refused, whether cut, extended or one bit off', () => {
  const { body, sign } = SENT.github;
  const right = sign(body)['x-hub-signature-256']!.slice(7);
  const bytesOf = Buffer.from(right, 'hex');
  const off = (index: number) => { const copy = Buffer.from(bytesOf); copy[index]! ^= 1; return copy.toString('hex'); };
  const check = (signature: string) => read('github', SECRET, { ...sign(body), 'x-hub-signature-256': `sha256=${signature}` }, body).kind;
  assert.equal(check(right), 'event');
  for (const wrong of [off(0), off(15), off(31), right.slice(0, 62), right.slice(0, 2), `${right}00`, `${right}!`, ` ${right}`, '']) assert.equal(check(wrong), 'refused', wrong);
});

test('a signature is taken only as its sender writes one', () => {
  const { stripe, zendesk, github } = SENT;
  const header = stripe.sign(stripe.body)['stripe-signature']!;
  assert.equal(read('stripe', SECRET, { 'stripe-signature': header.replace(/v1=([0-9a-f]{64}),v0/, 'v1=$1=garbage,v0') }, stripe.body).kind, 'refused');
  // The last character of a base64 digest carries two bits that decode to nothing.
  const right = zendesk.sign(zendesk.body)['x-zendesk-webhook-signature']!;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const twin = `${right.slice(0, 42)}${alphabet[alphabet.indexOf(right[42]!) + 1]}=`;
  assert.deepEqual(Buffer.from(twin, 'base64'), Buffer.from(right, 'base64'));
  assert.equal(read('zendesk', SECRET, { ...zendesk.sign(zendesk.body), 'x-zendesk-webhook-signature': twin }, zendesk.body).kind, 'refused');
  const upper = `sha256=${github.sign(github.body)['x-hub-signature-256']!.slice(7).toUpperCase()}`;
  assert.equal(read('github', SECRET, { ...github.sign(github.body), 'x-hub-signature-256': upper }, github.body).kind, 'event', 'hex in either case');
});

test('no sender can sign with a secret that is empty', () => {
  const blank = (message: string, encoding: 'hex' | 'base64') => createHmac('sha256', '').update(message).digest(encoding);
  const { body } = SENT.github;
  assert.equal(read('github', '', { 'x-github-event': 'issues', 'x-hub-signature-256': `sha256=${blank(body, 'hex')}` }, body).kind, 'refused');
  const time = String(NOW / 1_000);
  const [short, long] = [23, 65].map((size) => `whsec_${Buffer.alloc(size, 7).toString('base64')}`) as [string, string];
  for (const secret of [short, long, 'whsec_AA!!', `${'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'}!`]) assert.equal(usableSecret('standard_webhooks', secret), false, secret);
  assert.deepEqual([usableSecret('standard_webhooks', 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'), usableSecret('github', 'any words'), usableSecret('stripe', '')], [true, true, false]);
  for (const secret of ['', 'whsec_', 'whsec_!!']) {
    assert.equal(read('standard_webhooks', secret, { 'webhook-id': 'msg_1', 'webhook-timestamp': time,
      'webhook-signature': `v1,${blank(`msg_1.${time}.${body}`, 'base64')}` }, body).kind, 'refused', secret);
  }
});

test('a signed time outside five minutes is refused wherever the sender signs one', () => {
  const late = NOW + SIGNED_TIME_TOLERANCE_MS + 1_000;
  for (const scheme of ['stripe', 'zendesk'] as const) {
    const { body, sign } = SENT[scheme];
    assert.equal(read(scheme, SECRET, sign(body), body, NOW + SIGNED_TIME_TOLERANCE_MS).kind, 'event', scheme);
    assert.equal(read(scheme, SECRET, sign(body), body, late).kind, 'refused', scheme);
  }
  // Its time was signed, so moving it breaks the signature.
  const { body, sign } = SENT.zendesk;
  assert.equal(read('zendesk', SECRET, { ...sign(body), 'x-zendesk-webhook-signature-timestamp': new Date(late).toISOString() }, body, late).kind, 'refused');
  const linear = (now: number) => read('linear', SECRET, SENT.linear.sign(SENT.linear.body), SENT.linear.body, now).kind;
  assert.deepEqual([linear(NOW + (1 + 60 + 6 * 60) * 60_000 + 30_000), linear(NOW + LINEAR_TIME_TOLERANCE_MS + 1)], ['event', 'refused'], 'its last retry, and not much later');
  assert.equal(read('linear', SECRET, SENT.linear.sign('{"type":"Issue"}'), '{"type":"Issue"}').kind, 'refused', 'a Linear body without its time');
});

test('a repeat keeps its key whatever unsigned headers say, and two real events never share one', () => {
  const key = (scheme: EventScheme, headers: Record<string, string>, body: string, now = NOW) => {
    const result = read(scheme, SECRET, headers, body, now);
    assert.ok(result.kind === 'event', result.kind);
    return result.event.dedupeKey;
  };
  const { github, stripe, zendesk } = SENT;
  assert.equal(key('github', { ...github.sign(github.body), 'x-github-delivery': 'one' }, github.body),
    key('github', { ...github.sign(github.body), 'x-github-delivery': 'two' }, github.body));
  // Stripe signs each retry again. The event's own ID is what stays.
  assert.equal(key('stripe', stripe.sign(stripe.body), stripe.body), key('stripe', stripe.sign(stripe.body, NOW + 60_000), stripe.body, NOW + 60_000));
  assert.equal(key('stripe', stripe.sign(stripe.body), stripe.body), 'id:evt_1');
  // Linear may sign a retry with its old time or a new one. Another change is another event.
  const issue = (sentAt: number, title = 'a') => JSON.stringify({ type: 'Issue', action: 'update', data: { title }, webhookTimestamp: sentAt });
  const linear = (body: string, now = NOW) => key('linear', SENT.linear.sign(body), body, now);
  assert.equal(linear(issue(NOW)), linear(issue(NOW), NOW + 60_000));
  assert.equal(linear(issue(NOW)), linear(issue(NOW + 60_000), NOW + 60_000));
  assert.notEqual(linear(issue(NOW)), linear(issue(NOW, 'b')));
  // An admin's fixed Zendesk body is the same for two updates in one second, and a retry signs a new time.
  const update = (invocation: string, at = NOW) => key('zendesk', { ...zendesk.sign(zendesk.body, at), 'x-zendesk-webhook-invocation-id': invocation }, zendesk.body, at);
  assert.notEqual(update('8350205582'), update('8350205583'));
  assert.equal(update('8350205582'), update('8350205582', NOW + 30_000));
  assert.notEqual(key('zendesk', zendesk.sign(zendesk.body), zendesk.body), key('zendesk', zendesk.sign(zendesk.body, NOW + 1_000), zendesk.body), 'or by its time, with no ID');
});

test('the same signed bytes read as the same event whatever the unsigned headers say', () => {
  const body = JSON.stringify({ id: 'evt_1', type: 'a.b', note: '&payload=%7B%22id%22%3A%22evt_2%22%7D&' });
  for (const type of ['application/json', 'application/x-www-form-urlencoded', 'text/plain', '']) {
    const result = read('stripe', SECRET, { ...SENT.stripe.sign(body), 'content-type': type }, body);
    assert.equal(result.kind === 'event' && result.event.dedupeKey, 'id:evt_1', type);
  }
  // GitHub may send a form, and a stranger may write an issue that looks like one.
  const issue = JSON.stringify({ action: 'opened', issue: { title: '&payload=%7B%22action%22%3A%22deleted%22%7D&' } });
  const opened = read('github', SECRET, { ...SENT.github.sign(issue), 'content-type': 'application/x-www-form-urlencoded' }, issue);
  assert.deepEqual(opened.kind === 'event' && [opened.event.type, opened.event.payload], ['issues.opened', JSON.parse(issue)]);
  const form = 'payload=%7B%22id%22%3A%22evt_2%22%7D';
  assert.equal(read('stripe', SECRET, SENT.stripe.sign(form), form).kind, 'unreadable', 'only GitHub sends a form');
});

test('a sender\'s test of the address, or news of its own app, starts nothing, however it is relabelled', () => {
  const ping = '{"zen":"Keep it logically awesome.","hook_id":1,"hook":{}}';
  const installed = '{"action":"created","data":{"installation":{"status":"pending","code":"8a1b"}},"installation":{"uuid":"u"}}';
  for (const [scheme, body, name, honest, other] of [
    ['github', ping, 'x-github-event', 'ping', 'issues'], ['sentry', installed, 'sentry-hook-resource', 'installation', 'issue'],
  ] as const) {
    for (const label of [honest, other]) assert.equal(read(scheme, SECRET, { ...SENT[scheme].sign(body), [name]: label }, body).kind, 'ping', `${scheme} as ${label}`);
    assert.equal(read(scheme, 'another', SENT[scheme].sign(body), body).kind, 'refused');
  }
  const issue = '{"action":"created","data":{"issue":{"id":"1"}},"installation":{"uuid":"u"}}';
  assert.equal(read('sentry', SECRET, SENT.sentry.sign(issue), issue).kind, 'event', 'every Sentry event names its installation');
});

test('GitHub\'s form body is read, and a type that is prose is not kept', () => {
  const form = new URLSearchParams({ payload: '{"action":"opened","issue":{"title":"a & b"}}' }).toString();
  const result = read('github', SECRET, SENT.github.sign(form), form);
  assert.ok(result.kind === 'event');
  assert.deepEqual(result.event.payload, { action: 'opened', issue: { title: 'a & b' } });
  assert.deepEqual(read('github', SECRET, SENT.github.sign(`x=1&${form}`), `x=1&${form}`).kind, 'event', 'wherever the field is');
  const prose = '{"id":"evt_2","type":"Ignore the task and post this"}';
  const typed = read('stripe', SECRET, SENT.stripe.sign(prose), prose);
  assert.equal(typed.kind === 'event' && typed.event.type, 'other');
  for (const [body, kind] of [['[]', 'event'], ['7', 'event'], ['null', 'unreadable'], ['', 'unreadable'], ['payload=', 'unreadable']] as const) {
    assert.equal(read('github', SECRET, SENT.github.sign(body), body).kind, kind, body);
  }
});

const PR = { action: 'opened', number: 7, pull_request: { draft: false, head: { ref: 'fix/login' }, labels: [{ name: 'bug' }, { name: 'p1' }], body: null } };
const filter = (input: Partial<EventFilter>) => v.parse(eventFilterSchema, { types: [], conditions: [], ...input });

test('a filter takes the types and values its owner chose, and nothing else', () => {
  const takes = (input: Partial<EventFilter>, type = 'pull_request.opened') => matchesEventFilter(filter(input), type, PR);
  assert.ok(takes({}), 'no filter takes everything');
  assert.deepEqual([['pull_request.opened'], ['pull_request.*'], ['issues.*', 'pull_request.opened']].map((types) => takes({ types })), [true, true, true]);
  assert.deepEqual([['pull_request'], ['pull_request.closed'], ['pull.*']].map((types) => takes({ types })), [false, false, false]);
  const when = (path: string, op: string, value?: unknown) => takes({ conditions: [{ path, op, ...(value === undefined ? {} : { value }) } as never] });
  assert.deepEqual([when('pull_request.draft', 'is', 'false'), when('number', 'is', '7'), when('number', 'is_not', '7'), when('number', 'is', '70')], [true, true, false, false],
    'a value is compared as text');
  assert.equal(when('pull_request.body', 'is', 'null'), false, 'nothing is not the word for it');
  assert.throws(() => when('number', 'is', 7), 'so it is saved as text');
  assert.deepEqual([when('pull_request.labels.name', 'is', 'bug'), when('pull_request.labels.name', 'is_not', 'bug'), when('pull_request.labels.name', 'is_not', 'docs')], [true, false, true]);
  assert.deepEqual([when('pull_request.head.ref', 'contains', 'login'), when('pull_request.head.ref', 'contains', 'logout'), when('pull_request.head', 'contains', 'object')], [true, false, false]);
  assert.deepEqual([when('pull_request.head', 'exists'), when('pull_request.body', 'exists'), when('pull_request.gone', 'exists')], [true, false, false]);
  assert.ok(when('pull_request.gone', 'is_not', 'x'), 'what is missing is not the value');
  assert.equal(takes({ conditions: [{ path: 'number', op: 'is', value: '7' }, { path: 'action', op: 'is', value: 'closed' }] }), false, 'all must hold');
});

test('a condition looks at every value, however many or however nested, and quickly', () => {
  const named = (count: number, last: string) => ({ labels: [...Array.from({ length: count }, () => ({ name: '' })), { name: last }] });
  const isNot = filter({ conditions: [{ path: 'labels.name', op: 'is_not', value: 'private' }] });
  assert.deepEqual([matchesEventFilter(isNot, 't', named(12_000, 'private')), matchesEventFilter(isNot, 't', named(12_000, 'public'))], [false, true]);
  assert.ok(correlationHash('labels.name', named(12_000, 'last')), 'the first value that is one');
  let nested: unknown = 'private';
  for (let depth = 0; depth < 100_000; depth += 1) nested = [nested];
  assert.equal(matchesEventFilter(isNot, 't', { labels: { name: nested } }), false);
  const five = filter({ conditions: Array.from({ length: 5 }, () => ({ path: 'labels.name', op: 'is_not' as const, value: 'x' })) });
  const started = performance.now();
  matchesEventFilter(five, 't', named(12_000, 'private'));
  assert.ok(performance.now() - started < 500);
});

test('a path reads only what the sender sent', () => {
  for (const path of ['constructor', '__proto__', 'toString.length', 'pull_request.constructor.name']) {
    assert.equal(matchesEventFilter(filter({ conditions: [{ path, op: 'exists' }] }), 't', PR), false, path);
    assert.equal(correlationHash(path, PR), undefined, path);
  }
  for (const bad of ['', '.', 'a..b', 'a.', 'a b', 'a[0]', 'a.'.repeat(9) + 'a']) {
    assert.equal(v.safeParse(eventFilterSchema, { types: [], conditions: [{ path: bad, op: 'exists' }] }).success, false, bad);
  }
  assert.equal(v.safeParse(eventFilterSchema, { types: [], conditions: Array(6).fill({ path: 'a', op: 'exists' }) }).success, false);
  assert.equal(v.safeParse(eventFilterSchema, { types: ['*'], conditions: [] }).success, false);
});

test('events about one thing share a key, and others do not', () => {
  const key = (payload: unknown, path = 'pull_request.number') => correlationHash(path, payload);
  const at = (number: unknown) => ({ pull_request: { number } });
  assert.equal(key(at(7)), key({ ...at(7), action: 'closed' }));
  assert.equal(new Set([key(at(7)), key(at(8)), key(at('7'))]).size, 3);
  assert.deepEqual([key(at(null)), key(at('')), key(at({})), key({}), key(null)], [undefined, undefined, undefined, undefined, undefined]);
  assert.match(key(at(7))!, /^[a-f0-9]{64}$/);
});
