import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  knownMcpAppName,
  knownMcpCardClient,
  returnAppForClientId,
  returnAppForRegisteredName,
  returnAppName,
} from '../src/auth/mcp-client-name.ts';

const CURSOR = 'https://cursor.com/oauth/mcp-client.json';
const GROK = 'https://grok.com/oauth/mcp-client.json';
const ANTIGRAVITY = 'https://antigravity.google/oauth/client-metadata.json';

// Defect caught: Cursor's client ID still named "Cursor", or a new client ID that names no app, draws cards by ID, or
// takes over the consent page's App row from the name its document gives.
test('Grok Build, Grok and Antigravity are named by client ID, never on consent and never as card hosts', () => {
  for (const [clientId, app] of [[CURSOR, 'Grok Build'], [GROK, 'Grok'], [ANTIGRAVITY, 'Antigravity']] as const) {
    assert.equal(returnAppForClientId(clientId), app, clientId);
    assert.equal(returnAppName(clientId, 'Something Else'), app, `${clientId}: the client ID wins over a registered name`);
    assert.equal(knownMcpAppName(clientId), undefined, `${clientId}: consent shows the document's own name`);
    assert.equal(knownMcpCardClient(clientId), false, `${clientId}: cards come from what the client declares`);
  }
});

test('the registered names Grok Build and Antigravity send are named in Chickpea\'s words', () => {
  for (const [registered, app] of [
    ['Cursor', 'Grok Build'],
    ['Grok Build', 'Grok Build'],
    ['grok build (chickpea)', 'Grok Build'],
    ['Google Antigravity', 'Antigravity'],
    ['Google Antigravity Remote', 'Antigravity'],
    ['Antigravity', 'Antigravity'],
    ['Antigravity (chickpea)', 'Antigravity'],
  ] as const) {
    assert.equal(returnAppForRegisteredName(registered), app, registered);
    assert.equal(returnAppName('client_registered_dynamically', registered), app, registered);
  }
  for (const stranger of ['Grok', 'Grok Builder', 'Antigravity Pro']) {
    assert.equal(returnAppForRegisteredName(stranger), undefined, stranger);
  }
});
