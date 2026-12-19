import assert from 'node:assert/strict';
import { encryptedSettingsStore } from './helpers/connection-secrets.ts';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import {
  buildMcpRequestHeaders,
  deleteMcpSecrets,
  describeMcpSecretSources,
  finishMcpSecretCleanup,
  mcpBearerEnvVar,
  mcpBearerSettingKey,
  mcpCredentialBindingEnvVar,
  mcpHeaderEnvVar,
  mcpHeaderSettingKey,
  mcpSecretCleanupMarkerKey,
  resolveMcpHeaders,
  resolveMcpSecrets,
  saveMcpSecrets,
  stageMcpSecretCleanup,
} from '../src/config/mcp-secrets.ts';
import type { SettingsStore } from '../src/config/settings-store.ts';
import { withEnv } from './helpers/env.ts';

function newStore() {
  return encryptedSettingsStore();
}

function testRef(agentId: string, connectionId: string) {
  const digest = createHash('sha256').update(`${agentId}\0${connectionId}`).digest('hex');
  return {
    agentId,
    connectionId,
    credentialRef: `connection_${digest.slice(0, 32)}`,
    credentialBinding: `test:${digest}`,
  };
}

const TEST_REF = testRef('agent_test', 'test-srv');

test('setting keys and collision-safe environment names include both scopes', () => {
  assert.equal(
    mcpBearerSettingKey(testRef('agent_support', 'linear-mcp')),
    `mcp.agent_support.credential.${testRef('agent_support', 'linear-mcp').credentialRef}.bearer`,
  );
  assert.equal(
    mcpHeaderSettingKey(testRef('agent_support', 'linear-mcp'), 'X-Api-Key'),
    `mcp.agent_support.credential.${testRef('agent_support', 'linear-mcp').credentialRef}.header.x-api-key`,
  );
  assert.equal(
    mcpHeaderSettingKey(testRef('agent_support', 'linear-mcp'), 'x-api-key'),
    mcpHeaderSettingKey(testRef('agent_support', 'linear-mcp'), 'X-Api-Key'),
    'HTTP header casing must not fork credential storage',
  );

  assert.equal(
    mcpBearerEnvVar(testRef('agent_support', 'linear-mcp')),
    'MCP_AGENT_AGENT_5FSUPPORT_CONNECTION_LINEAR_2DMCP_BEARER',
  );
  assert.equal(
    mcpHeaderEnvVar(testRef('agent_support', 'linear-mcp'), 'X-Api-Key'),
    'MCP_AGENT_AGENT_5FSUPPORT_CONNECTION_LINEAR_2DMCP_HEADER_X_2DAPI_2DKEY',
  );
  assert.notEqual(
    mcpBearerEnvVar(testRef('agent-a', 'linear')),
    mcpBearerEnvVar(testRef('agent_a', 'linear')),
    'valid ids that differ by hyphen/underscore must not share an env override',
  );
});

test('same connection id stays isolated across agents, including deletion', async () => {
  const store = newStore();
  try {
    await saveMcpSecrets(
      testRef('agent_alpha', 'linear'),
      { bearerToken: 'alpha-token', headers: { 'X-Api-Key': 'alpha-key' } },
      undefined,
      store,
      'system',
    );
    await saveMcpSecrets(
      testRef('agent_beta', 'linear'),
      { bearerToken: 'beta-token', headers: { 'X-Api-Key': 'beta-key' } },
      undefined,
      store,
      'system',
    );

    assert.deepEqual(
      await resolveMcpSecrets(
        testRef('agent_alpha', 'linear'),
        ['X-Api-Key'],
        undefined,
        store,
      ),
      { bearer: 'alpha-token', headers: { 'X-Api-Key': 'alpha-key' } },
    );
    assert.deepEqual(
      await resolveMcpSecrets(
        testRef('agent_beta', 'linear'),
        ['X-Api-Key'],
        undefined,
        store,
      ),
      { bearer: 'beta-token', headers: { 'X-Api-Key': 'beta-key' } },
    );

    await deleteMcpSecrets(
      testRef('agent_alpha', 'linear'),
      ['X-Api-Key'],
      undefined,
      store,
      'system',
    );

    assert.deepEqual(
      await resolveMcpSecrets(
      testRef('agent_alpha', 'linear'),
        ['X-Api-Key'],
        undefined,
        store,
      ),
      { headers: {} },
    );
    assert.deepEqual(
      await resolveMcpSecrets(
      testRef('agent_beta', 'linear'),
        ['X-Api-Key'],
        undefined,
        store,
      ),
      { bearer: 'beta-token', headers: { 'X-Api-Key': 'beta-key' } },
    );
  } finally {
    store.close();
  }
});

test('resolveMcpSecrets reads stored bearer and header values', async () => {
  const store = newStore();
  try {
    await saveMcpSecrets(
      TEST_REF,
      { bearerToken: 'stored-bearer', headers: { 'X-Api-Key': 'stored-header' } },
      undefined,
      store,
      'system',
    );

    const resolved = await resolveMcpSecrets(TEST_REF, ['X-Api-Key'], undefined, store);
    assert.equal(resolved.bearer, 'stored-bearer');
    assert.deepEqual(resolved.headers, { 'X-Api-Key': 'stored-header' });
  } finally {
    store.close();
  }
});

test('header-only resolution does not read an unused bearer setting', async () => {
  const reads: string[] = [];
  const values = new Map([
    [mcpBearerSettingKey(TEST_REF), 'unused-bearer'],
    [mcpHeaderSettingKey(TEST_REF, 'X-Api-Key'), 'header-value'],
  ]);
  const store = {
    async getSetting(key: string) {
      reads.push(key);
      return values.get(key);
    },
  } as SettingsStore;

  assert.deepEqual(
    await resolveMcpHeaders(TEST_REF, ['X-Api-Key'], undefined, store),
    { 'X-Api-Key': 'header-value' },
  );
  assert.deepEqual(reads, [mcpHeaderSettingKey(TEST_REF, 'X-Api-Key')]);
});

test('env bearer wins over stored bearer', async () => {
  const store = newStore();
  try {
    await saveMcpSecrets(TEST_REF, { bearerToken: 'stored-bearer' }, undefined, store, 'system');

    await withEnv({
      MCP_AGENT_AGENT_5FTEST_CONNECTION_TEST_2DSRV_BEARER: 'env-bearer',
      [mcpCredentialBindingEnvVar(TEST_REF)]: TEST_REF.credentialBinding,
    }, async () => {
      const resolved = await resolveMcpSecrets(TEST_REF, [], undefined, store);
      assert.equal(resolved.bearer, 'env-bearer');

      const sources = await describeMcpSecretSources(TEST_REF, [], undefined, store);
      assert.equal(sources.bearer, 'env');
    });
  } finally {
    store.close();
  }
});

test('env header wins over stored header', async () => {
  const store = newStore();
  try {
    await saveMcpSecrets(TEST_REF, { headers: { 'X-Api-Key': 'stored-header' } }, undefined, store, 'system');

    await withEnv({
      MCP_AGENT_AGENT_5FTEST_CONNECTION_TEST_2DSRV_HEADER_X_2DAPI_2DKEY: 'env-header',
      [mcpCredentialBindingEnvVar(TEST_REF)]: TEST_REF.credentialBinding,
    }, async () => {
      const resolved = await resolveMcpSecrets(TEST_REF, ['X-Api-Key'], undefined, store);
      assert.equal(resolved.headers['X-Api-Key'], 'env-header');

      const sources = await describeMcpSecretSources(TEST_REF, ['X-Api-Key'], undefined, store);
      assert.equal(sources.headers['X-Api-Key'], 'env');
    });
  } finally {
    store.close();
  }
});

test('an unbound or differently bound environment secret is ignored', async () => {
  const store = newStore();
  try {
    await saveMcpSecrets(TEST_REF, { bearerToken: 'stored-bearer' }, undefined, store, 'system');
    const envVar = mcpBearerEnvVar(TEST_REF);
    const bindingVar = mcpCredentialBindingEnvVar(TEST_REF);

    await withEnv({ [envVar]: 'unbound-environment-bearer' }, async () => {
      assert.equal((await resolveMcpSecrets(TEST_REF, [], undefined, store)).bearer, 'stored-bearer');
    });
    await withEnv({
      [envVar]: 'wrongly-bound-environment-bearer',
      [bindingVar]: 'v1:another-policy',
    }, async () => {
      assert.equal((await resolveMcpSecrets(TEST_REF, [], undefined, store)).bearer, 'stored-bearer');
    });
  } finally {
    store.close();
  }
});

test('missing secrets resolve to undefined and report missing', async () => {
  const store = newStore();
  try {
    const absentRef = testRef('agent_test', 'absent-srv');
    const resolved = await resolveMcpSecrets(absentRef, ['X-Api-Key'], undefined, store);
    assert.equal(resolved.bearer, undefined);
    assert.deepEqual(resolved.headers, {});

    const sources = await describeMcpSecretSources(absentRef, ['X-Api-Key'], undefined, store);
    assert.equal(sources.bearer, 'missing');
    assert.equal(sources.headers['X-Api-Key'], 'missing');
  } finally {
    store.close();
  }
});

test('saveMcpSecrets then describe reports stored sources', async () => {
  const store = newStore();
  try {
    await saveMcpSecrets(
      TEST_REF,
      { bearerToken: 'stored-bearer', headers: { 'X-Api-Key': 'stored-header' } },
      undefined,
      store,
      'system',
    );

    const sources = await describeMcpSecretSources(TEST_REF, ['X-Api-Key'], undefined, store);
    assert.equal(sources.bearer, 'stored');
    assert.equal(sources.headers['X-Api-Key'], 'stored');
  } finally {
    store.close();
  }
});

test('saveMcpSecrets skips undefined fields and does not clobber existing values', async () => {
  const store = newStore();
  try {
    await saveMcpSecrets(
      TEST_REF,
      { bearerToken: 'stored-bearer', headers: { 'X-Api-Key': 'stored-header' } },
      undefined,
      store,
      'system',
    );
    // A save that omits the bearer must leave the stored bearer untouched.
    await saveMcpSecrets(TEST_REF, { headers: { 'X-Other': 'other-val' } }, undefined, store, 'system');

    const resolved = await resolveMcpSecrets(TEST_REF, ['X-Api-Key', 'X-Other'], undefined, store);
    assert.equal(resolved.bearer, 'stored-bearer');
    assert.equal(resolved.headers['X-Api-Key'], 'stored-header');
    assert.equal(resolved.headers['X-Other'], 'other-val');
  } finally {
    store.close();
  }
});

test('deleteMcpSecrets removes the bearer and all header keys', async () => {
  const store = newStore();
  try {
    await saveMcpSecrets(
      TEST_REF,
      { bearerToken: 'stored-bearer', headers: { 'X-Api-Key': 'a', 'X-Other': 'b' } },
      undefined,
      store,
      'system',
    );

    await deleteMcpSecrets(TEST_REF, ['X-Api-Key', 'X-Other'], undefined, store, 'system');

    assert.equal(await store.getSetting(mcpBearerSettingKey(TEST_REF)), undefined);
    assert.equal(await store.getSetting(mcpHeaderSettingKey(TEST_REF, 'X-Api-Key')), undefined);
    assert.equal(await store.getSetting(mcpHeaderSettingKey(TEST_REF, 'X-Other')), undefined);

    const sources = await describeMcpSecretSources(
      TEST_REF,
      ['X-Api-Key', 'X-Other'],
      undefined,
      store,
    );
    assert.equal(sources.bearer, 'missing');
    assert.equal(sources.headers['X-Api-Key'], 'missing');
    assert.equal(sources.headers['X-Other'], 'missing');
  } finally {
    store.close();
  }
});

test('staged profile-secret cleanup survives a partial failure and completes on retry', async () => {
  const persisted = newStore();
  const bearerKey = mcpBearerSettingKey(TEST_REF);
  const headerKey = mcpHeaderSettingKey(TEST_REF, 'X-Api-Key');
  let failHeaderDelete = true;
  const flakyStore: SettingsStore = {
    getSetting: (key) => persisted.getSetting(key),
    getSettings: (keys) => persisted.getSettings(keys),
    setSetting: (key, value) => persisted.setSetting(key, value),
    applySettingsPatch: (patch) => persisted.applySettingsPatch(patch),
    mergeSettingStringSet: (key, values) => persisted.mergeSettingStringSet(key, values),
    deleteSetting: async (key) => {
      if (failHeaderDelete && key === headerKey) {
        throw new Error('settings deletion unavailable');
      }
      await persisted.deleteSetting(key);
    },
  };

  try {
    await persisted.setSetting(bearerKey, 'tok');
    await persisted.setSetting(headerKey, 'val');
    await stageMcpSecretCleanup(TEST_REF.agentId, [bearerKey, headerKey], flakyStore);

    await assert.rejects(
      () => finishMcpSecretCleanup(TEST_REF.agentId, flakyStore),
      /settings deletion unavailable/,
    );
    assert.equal(await persisted.getSetting(bearerKey), undefined);
    assert.equal(await persisted.getSetting(headerKey), 'val');
    assert.equal(
      await persisted.getSetting(mcpSecretCleanupMarkerKey(TEST_REF.agentId)),
      JSON.stringify([bearerKey, headerKey]),
    );

    failHeaderDelete = false;
    assert.equal(await finishMcpSecretCleanup(TEST_REF.agentId, flakyStore), true);
    assert.equal(await persisted.getSetting(headerKey), undefined);
    assert.equal(await persisted.getSetting(mcpSecretCleanupMarkerKey(TEST_REF.agentId)), undefined);
    assert.equal(await finishMcpSecretCleanup(TEST_REF.agentId, flakyStore), false);
  } finally {
    persisted.close();
  }
});

test('staging cleanup unions prior inventory instead of orphaning older keys', async () => {
  const store = newStore();
  const oldKey = 'mcp.agent_test.old-srv.bearer';
  const currentKey = mcpBearerSettingKey(TEST_REF);
  try {
    await store.setSetting(oldKey, 'old');
    await store.setSetting(currentKey, 'current');
    await stageMcpSecretCleanup(TEST_REF.agentId, [oldKey], store);
    await stageMcpSecretCleanup(TEST_REF.agentId, [currentKey], store);

    assert.equal(
      await store.getSetting(mcpSecretCleanupMarkerKey(TEST_REF.agentId)),
      JSON.stringify([oldKey, currentKey]),
    );
    assert.equal(await finishMcpSecretCleanup(TEST_REF.agentId, store), true);
    assert.equal(await store.getSetting(oldKey), undefined);
    assert.equal(await store.getSetting(currentKey), undefined);
  } finally {
    store.close();
  }
});

test('cleanup markers cannot delete settings outside their agent scope', async () => {
  const store = newStore();
  try {
    const markerKey = mcpSecretCleanupMarkerKey(TEST_REF.agentId);
    await store.setSetting('slack.botToken', 'keep-me');
    await store.setSetting(markerKey, JSON.stringify(['slack.botToken']));

    await assert.rejects(
      () => finishMcpSecretCleanup(TEST_REF.agentId, store),
      /Invalid MCP secret-cleanup key/,
    );
    assert.equal(await store.getSetting('slack.botToken'), 'keep-me');
    assert.equal(await store.getSetting(markerKey), JSON.stringify(['slack.botToken']));
  } finally {
    store.close();
  }
});

test('an old Agent cleanup scope cannot absorb a replacement Agent secret', async () => {
  const store = newStore();
  const oldScope = `v1:${'a'.repeat(43)}`;
  const oldRef = testRef(TEST_REF.agentId, 'old-server');
  const replacementRef = testRef(TEST_REF.agentId, 'replacement-server');
  const oldKey = mcpBearerSettingKey(oldRef);
  const replacementKey = mcpBearerSettingKey(replacementRef);
  try {
    await store.setSetting(oldKey, 'old-secret');
    await stageMcpSecretCleanup(TEST_REF.agentId, [oldKey], store, oldScope);
    await store.setSetting(replacementKey, 'replacement-secret');
    await stageMcpSecretCleanup(TEST_REF.agentId, [replacementKey], store);

    assert.equal(await finishMcpSecretCleanup(TEST_REF.agentId, store, oldScope), true);
    assert.equal(await store.getSetting(oldKey), undefined);
    assert.equal(await store.getSetting(replacementKey), 'replacement-secret');
    assert.equal(
      await store.getSetting(mcpSecretCleanupMarkerKey(TEST_REF.agentId)),
      JSON.stringify([replacementKey]),
    );
  } finally {
    store.close();
  }
});

test('buildMcpRequestHeaders: bearer mode emits Authorization plus custom headers', () => {
  const headers = buildMcpRequestHeaders('bearer', {
    bearer: 'abc123',
    headers: { 'X-Api-Key': 'k1' },
  });
  assert.equal(headers.Authorization, 'Bearer abc123');
  assert.equal(headers['X-Api-Key'], 'k1');
});

test('buildMcpRequestHeaders: none mode omits Authorization even when a bearer is present', () => {
  const headers = buildMcpRequestHeaders('none', {
    bearer: 'abc123',
    headers: { 'X-Api-Key': 'k1' },
  });
  assert.equal(headers.Authorization, undefined);
  assert.equal(headers['X-Api-Key'], 'k1');
});

test('buildMcpRequestHeaders: bearer wins over a user-supplied Authorization header', () => {
  const headers = buildMcpRequestHeaders('bearer', {
    bearer: 'real-bearer',
    headers: { Authorization: 'Bearer user-supplied' },
  });
  assert.equal(headers.Authorization, 'Bearer real-bearer');
});

test('buildMcpRequestHeaders: bearer removes every case variant of Authorization', () => {
  const headers = buildMcpRequestHeaders('oauth', {
    bearer: 'oauth-secret',
    headers: {
      authorization: 'legacy-lower',
      AUTHORIZATION: 'legacy-upper',
      'X-Tenant': 'tenant-1',
    },
  });

  assert.deepEqual(headers, {
    'X-Tenant': 'tenant-1',
    Authorization: 'Bearer oauth-secret',
  });
  assert.equal(new Headers(headers).get('authorization'), 'Bearer oauth-secret');
});

test('buildMcpRequestHeaders: bearer mode with no resolved bearer emits no Authorization', () => {
  const headers = buildMcpRequestHeaders('bearer', { headers: { 'X-Api-Key': 'k1' } });
  assert.equal(headers.Authorization, undefined);
  assert.equal(headers['X-Api-Key'], 'k1');
});
