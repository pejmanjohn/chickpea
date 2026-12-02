import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FIVE_ZERO_TOOLS } from '../src/management/mcp-v5/tools.ts';

const frozenAgent = (next: Record<string, unknown>) => {
  const frozen = FIVE_ZERO_TOOLS.get_agent.frozen;
  if (typeof frozen !== 'object' || !frozen.output) throw new Error('get_agent has a frozen output');
  return frozen.output.from(next);
};

const customApi = {
  hosts: ['files.example.com', 'upload.files.example.com'],
  pathPrefixes: ['/2.0/', '/api/2.0/'],
  methods: ['GET'],
  headerName: 'Authorization',
  headerValuePrefix: 'Bearer ',
};

function agentWith(custom: Record<string, unknown>, kind = 'custom_api') {
  return { agentId: 'agent_files', connections: [{ connectionId: 'files', name: 'Files', kind, status: 'ready', custom }] };
}

function frozenCustom(custom: Record<string, unknown>, kind?: string): Record<string, unknown> | undefined {
  const [connection] = (frozenAgent(agentWith(custom, kind)).connections as Array<{ custom?: Record<string, unknown> }>);
  return connection?.custom;
}

// "One Agent as it is now": the frozen surface leaves out what it would misstate, rather than describe it wrongly.
test('frozen get_agent omits the fields a key shape next names would make untrue', () => {
  assert.deepEqual(frozenCustom(customApi), { hosts: customApi.hosts, pathPrefixes: customApi.pathPrefixes, methods: ['GET'], headerName: 'Authorization' },
    'a legacy custom API reads as it always did');
  assert.deepEqual(frozenCustom({ ...customApi, hostPaths: [{ host: 'files.example.com', pathPrefixes: ['/2.0/'] }] }),
    { methods: ['GET'], headerName: 'Authorization' }, 'hosts and pathPrefixes would claim every host takes every prefix');
  assert.deepEqual(frozenCustom({ ...customApi, keyQueryParam: 'key' }),
    { hosts: customApi.hosts, pathPrefixes: customApi.pathPrefixes, methods: ['GET'] }, 'the key is not in a header');
  assert.deepEqual(frozenCustom({ ...customApi, keyParts: [{ label: 'API key', header: 'DD-API-KEY' }, { label: 'App key', header: 'DD-APPLICATION-KEY' }] }),
    { hosts: customApi.hosts, pathPrefixes: customApi.pathPrefixes, methods: ['GET'] }, 'not one header key');
  assert.deepEqual(frozenCustom({ ...customApi, keyFormat: 'basic' }),
    { hosts: customApi.hosts, pathPrefixes: customApi.pathPrefixes, methods: ['GET'], headerName: 'Authorization' }, 'Basic is one header key');
  assert.deepEqual(frozenCustom({ url: 'https://automations.example.com/', allowedTools: ['run'], headerName: 'Authorization', keyFormat: 'server_url' }, 'custom_mcp'),
    { url: 'https://automations.example.com/', allowedTools: ['run'] });
});

test('frozen get_agent leaves out a custom sign-in\'s server and the header its token goes in', () => {
  const signIn = {
    ...customApi,
    oauthGrant: 'client_credentials',
    oauthTokenUrl: 'https://auth.example.com/oauth/token',
    oauthAudience: 'https://files.example.com',
    oauthClientId: 'files-app',
  };
  assert.deepEqual(frozenCustom(signIn), { hosts: customApi.hosts, pathPrefixes: customApi.pathPrefixes, methods: ['GET'] });
  assert.deepEqual(frozenCustom({ ...customApi, oauthGrant: 'authorization_code', oauthIssuer: 'https://auth.example.com/', oauthResource: 'https://files.example.com/' }),
    { hosts: customApi.hosts, pathPrefixes: customApi.pathPrefixes, methods: ['GET'] });
});
