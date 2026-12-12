import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  identityWithoutCredential, listingWithoutCredential, sentCredentialForms,
} from '../src/connections/reflected-credential.ts';

/** Split so no scanner reads the test's key as a real one. */
const KEY = ['tok', 'reflected', '5e1f"8a/2c4d'].join('+');
const schema = (property = 'query') => ({ propertyNames: [property], accountFields: [], ambiguous: false, fingerprint: 'f1' });

test('a sent credential is known by every form its request carried and a server may echo', () => {
  const basic = Buffer.from(`ada:${KEY}`).toString('base64');
  assert.deepEqual(sentCredentialForms({ headers: {} }), [], 'a request that sent none has none to look for');
  const bearer = sentCredentialForms({ headers: { authorization: `Bearer ${KEY}` } });
  for (const form of [KEY, `Bearer ${KEY}`, encodeURIComponent(KEY), JSON.stringify(KEY).slice(1, -1)]) assert.ok(bearer.includes(form), form);
  assert.ok(!bearer.includes('Bearer'), 'a scheme alone is no credential');
  assert.ok(sentCredentialForms({ headers: { authorization: `Basic ${basic}` } }).includes(basic));
  const unspaced = sentCredentialForms({ headers: { 'x-auth': 'key=tok-0123456789abcdef' } });
  assert.ok(unspaced.some((form) => 'the token tok-0123456789abcdef'.includes(form)), 'a key after a prefix that ends in no space');
  assert.ok(sentCredentialForms({ headers: {}, query: [{ name: 'api_key', value: KEY }] }).includes(KEY));
  const url = sentCredentialForms({ headers: {}, serverUrl: 'https://mcp.example.com/s/secret-path-0f3a/mcp?k=v' });
  assert.ok(url.includes('https://mcp.example.com/s/secret-path-0f3a/mcp?k=v') && url.includes('/s/secret-path-0f3a/mcp?k=v'));
});

// Defect caught: a listing and an account name were bounded and stored as the server sent them, with the key in them.
test('a listing and an account keep nothing that holds the credential, in any form the request carried', () => {
  const sent = { headers: { authorization: `Bearer ${KEY}` } };
  const listing = {
    tools: [
      { name: 'list_tasks', title: 'List tasks', description: 'Lists tasks.', readOnlyHint: true, inputSchema: schema() },
      { name: 'whoami', title: `Token ${KEY}`, description: `Called with Bearer ${encodeURIComponent(KEY)}`, inputSchema: schema() },
      { name: `echo_${KEY}`, description: 'Named for the key.', inputSchema: schema() },
      { name: 'search', description: 'Searches.', inputSchema: schema(`q_${KEY}`) },
    ],
    total: 9,
    more: true as const,
    matches: [{ name: 'list_tasks', title: `For ${KEY}` }, { name: `echo_${KEY}` }],
  };
  const kept = listingWithoutCredential(listing, sent);
  assert.deepEqual(kept, {
    tools: [listing.tools[0], { name: 'whoami', inputSchema: schema() }],
    total: 7,
    more: true,
    matches: [{ name: 'list_tasks' }],
  }, 'a text field that holds the key goes, and so does a tool whose name or schema holds it');
  assert.deepEqual(Object.keys(kept.tools[0]!), Object.keys(listing.tools[0]!), 'a tool that holds none is stored as it was listed');
  for (const form of sentCredentialForms(sent)) assert.ok(!JSON.stringify(kept).includes(form), form);
  assert.equal(listingWithoutCredential(listing, { headers: {} }), listing, 'a server sent no credential reflects none');

  assert.deepEqual(identityWithoutCredential({ workspaceName: 'Tasks Inc', accountName: `bot+${KEY}@tasks.example` }, sent), { workspaceName: 'Tasks Inc' });
  assert.equal(identityWithoutCredential({ accountName: KEY }, sent), undefined);
  assert.equal(identityWithoutCredential(undefined, sent), undefined);
});
