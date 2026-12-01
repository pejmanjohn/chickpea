import assert from 'node:assert/strict';
import { encryptedSettingsStore } from './helpers/connection-secrets.ts';
import { test } from 'node:test';

import type { OAuthClientMetadata } from '@modelcontextprotocol/sdk/shared/auth.js';

import { applicationIdentity } from '../src/release/identity.ts';
import {
  cancelMcpOAuthAuthorization,
  completeMcpOAuthAuthorization,
  createMcpOAuthClientMetadata,
  createMcpOAuthClientMetadataDocument,
  invalidateConfiguredMcpOAuthAuthorization,
  McpOAuthError,
  mcpOAuthSettingKeys,
  readMcpOAuthSetupContinuation,
  resolveMcpOAuthAccessToken,
  UNAUTHORIZED_REFRESH_MIN_AGE_MS,
  startMcpOAuthAuthorization,
} from '../src/config/mcp-oauth.ts';
import {
  configuredMcpOAuthClientDescriptor,
  META_ADS_MCP_SERVER_URL,
  META_ADS_OAUTH_DEFAULT_SCOPE,
  META_ADS_OAUTH_MANAGEMENT_SCOPE,
  META_ADS_OAUTH_ISSUER,
  removeConfiguredMcpOAuthClient,
  saveConfiguredMcpOAuthClient,
} from '../src/config/mcp-oauth-clients.ts';
import {
  SqliteSettingsStore,
  type SettingsPatch,
  type SettingsStore,
} from '../src/config/settings-store.ts';
import type { OAuthRefreshTelemetryEvent } from '../src/config/oauth-refresh-telemetry.ts';

const REF = { agentId: 'agent_test', connectionId: 'notion-mcp' };
const BOUND_REF = {
  ...REF,
  credentialRef: 'connection_11111111111111111111111111111111',
};
const SERVER_URL = 'https://mcp.example.test/mcp';
const CALLBACK_URL = 'https://chickpea.example.test/oauth/callback';
const SETUP_CALLBACK_URL =
  'https://chickpea.example.test/setup/setup_test/oauth/mcp/callback';
const METADATA_URL =
  'https://chickpea.example.test/.well-known/oauth-client-metadata.json';

interface FakeOAuthServerOptions {
  authorizationEndpoint?: string;
  authorizationServerUrl?: string;
  callbackUrl?: string;
  clientSecret?: string;
  clientSecretExpiresAt?: number;
  cimd?: boolean;
  codeChallengeMethods?: string[];
  exchangeError?: string;
  initialExpiresIn?: number;
  initialScope?: string;
  omitInitialScope?: boolean;
  issuer?: string;
  expectedClientId?: string;
  onExchange?: () => void | Promise<void>;
  onRefresh?: () => void | Promise<void>;
  omitInitialRefreshToken?: boolean;
  omitRefreshTokenOnRefresh?: boolean;
  registrationAuthMethod?: 'client_secret_basic' | 'client_secret_post' | 'none';
  registrationDelayMs?: number;
  requireUserAgent?: string;
  refreshError?: string;
  serverUrl?: string;
  tokenAuthMethods?: Array<'client_secret_basic' | 'client_secret_post' | 'none'>;
  tokenEndpoint?: string;
}

function fakeOAuthServer(options: FakeOAuthServerOptions = {}) {
  const serverUrl = options.serverUrl ?? SERVER_URL;
  const parsedServerUrl = new URL(serverUrl);
  const authorizationServerUrl = options.authorizationServerUrl ?? 'https://auth.example.test';
  const parsedAuthorizationServerUrl = new URL(authorizationServerUrl);
  const authorizationMetadataUrl =
    `${parsedAuthorizationServerUrl.origin}/.well-known/oauth-authorization-server` +
    `${parsedAuthorizationServerUrl.pathname === '/' ? '' : parsedAuthorizationServerUrl.pathname}`;
  const authorizationEndpoint = options.authorizationEndpoint ?? new URL(
    `${parsedAuthorizationServerUrl.pathname.replace(/\/$/, '')}/authorize`,
    parsedAuthorizationServerUrl.origin,
  ).href;
  const tokenEndpoint = options.tokenEndpoint ?? new URL(
    `${parsedAuthorizationServerUrl.pathname.replace(/\/$/, '')}/token`,
    parsedAuthorizationServerUrl.origin,
  ).href;
  const registrationEndpoint = new URL(
    `${parsedAuthorizationServerUrl.pathname.replace(/\/$/, '')}/register`,
    parsedAuthorizationServerUrl.origin,
  ).href;
  const protectedResourceMetadataUrl =
    `${parsedServerUrl.origin}/.well-known/oauth-protected-resource${parsedServerUrl.pathname}`;
  const unsupportedBrowserUrl = new URL('/unsupportedbrowser', authorizationServerUrl).href;
  const calls: Array<{ url: string; body?: URLSearchParams; userAgent?: string }> = [];
  let registrations = 0;
  let exchanges = 0;
  let refreshes = 0;

  const fetchFn: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = request.url;
    const rawBody =
      request.method === 'GET' || request.method === 'HEAD'
        ? ''
        : await request.clone().text();
    const body =
      request.headers.get('content-type')?.includes('application/x-www-form-urlencoded')
        ? new URLSearchParams(rawBody)
        : undefined;
    const userAgent = request.headers.get('user-agent') ?? undefined;
    calls.push({ url, ...(body ? { body } : {}), ...(userAgent ? { userAgent } : {}) });

    if (
      url ===
      protectedResourceMetadataUrl
    ) {
      return Response.json({
        resource: serverUrl,
        authorization_servers: [authorizationServerUrl],
        scopes_supported: serverUrl === META_ADS_MCP_SERVER_URL
          ? ['ads_management', 'ads_read', 'ads_mcp_management']
          : ['read', 'write'],
      });
    }
    if (
      url ===
      authorizationMetadataUrl
    ) {
      if (options.requireUserAgent && userAgent !== options.requireUserAgent) {
        return new Response(null, {
          status: 302,
          headers: { Location: unsupportedBrowserUrl },
        });
      }
      return Response.json({
        issuer: options.issuer ?? authorizationServerUrl,
        authorization_endpoint: authorizationEndpoint,
        token_endpoint: tokenEndpoint,
        registration_endpoint: registrationEndpoint,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: options.codeChallengeMethods ?? ['S256'],
        token_endpoint_auth_methods_supported: options.tokenAuthMethods ?? ['none'],
        client_id_metadata_document_supported: options.cimd ?? false,
      });
    }
    if (url === unsupportedBrowserUrl) {
      return new Response('<!doctype html><title>Unsupported browser</title>', {
        headers: { 'Content-Type': 'text/html' },
      });
    }
    if (url === registrationEndpoint) {
      registrations += 1;
      await new Promise((resolve) =>
        setTimeout(resolve, options.registrationDelayMs ?? 10),
      );
      const metadata = JSON.parse(rawBody) as OAuthClientMetadata;
      assert.deepEqual(metadata.redirect_uris, [options.callbackUrl ?? CALLBACK_URL]);
      return Response.json({
        ...metadata,
        client_id: 'registered-client',
        ...(options.clientSecret
          ? { client_secret: options.clientSecret }
          : {}),
        ...(options.clientSecretExpiresAt !== undefined
          ? { client_secret_expires_at: options.clientSecretExpiresAt }
          : {}),
        ...(options.registrationAuthMethod
          ? { token_endpoint_auth_method: options.registrationAuthMethod }
          : {}),
      });
    }
    if (url === tokenEndpoint) {
      if (options.requireUserAgent) {
        assert.equal(userAgent, options.requireUserAgent);
      }
      if (options.expectedClientId) {
        assert.equal(body?.get('client_id'), options.expectedClientId);
        assert.equal(body?.get('client_secret'), null);
        assert.equal(request.headers.get('authorization'), null);
      }
      if (options.clientSecret) {
        assert.equal(body?.get('client_id'), 'registered-client');
        assert.equal(body?.get('client_secret'), options.clientSecret);
        assert.equal(request.headers.get('authorization'), null);
      }
      const grantType = body?.get('grant_type');
      if (grantType === 'authorization_code') {
        exchanges += 1;
        await options.onExchange?.();
        assert.equal(body?.get('code'), 'provider-code');
        assert.equal(body?.get('redirect_uri'), options.callbackUrl ?? CALLBACK_URL);
        assert.ok(body?.get('code_verifier'));
        assert.equal(body?.get('resource'), serverUrl);
        if (options.exchangeError) {
          return Response.json(
            { error: options.exchangeError, error_description: 'exchange rejected' },
            { status: 400 },
          );
        }
        return Response.json({
          access_token: 'access-initial',
          token_type: 'Bearer',
          ...(options.omitInitialRefreshToken
            ? {}
            : { refresh_token: 'refresh-initial' }),
          expires_in: options.initialExpiresIn ?? 3600,
          ...(options.omitInitialScope ? {} : { scope: options.initialScope ?? 'read' }),
        });
      }
      if (grantType === 'refresh_token') {
        refreshes += 1;
        await options.onRefresh?.();
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (options.refreshError) {
          return Response.json(
            {
              error: options.refreshError,
              error_description: 'refresh rejected',
            },
            { status: 400 },
          );
        }
        assert.equal(body?.get('refresh_token'), 'refresh-initial');
        assert.equal(body?.get('resource'), serverUrl);
        return Response.json({
          access_token: 'access-refreshed',
          token_type: 'Bearer',
          ...(options.omitRefreshTokenOnRefresh
            ? {}
            : { refresh_token: 'refresh-rotated' }),
          expires_in: 3600,
        });
      }
    }
    throw new Error(`Unexpected OAuth request: ${url}`);
  };

  return {
    fetchFn,
    calls,
    counts: {
      get registrations() {
        return registrations;
      },
      get exchanges() {
        return exchanges;
      },
      get refreshes() {
        return refreshes;
      },
    },
  };
}

test('client metadata is a public-client CIMD document without secrets', () => {
  const metadata = createMcpOAuthClientMetadata(CALLBACK_URL);

  assert.deepEqual(metadata, {
    redirect_uris: [CALLBACK_URL],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    client_name: 'Chickpea',
  });
  assert.equal(JSON.stringify(metadata).includes('secret'), false);
});

test('credential-bound OAuth state round-trips through continuation and callback completion', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer();
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    randomId: () => 'bound-state',
    validateConnection: () => true,
  };
  try {
    const started = await startMcpOAuthAuthorization({
      ref: BOUND_REF,
      serverUrl: SERVER_URL,
      callbackUrl: CALLBACK_URL,
      setupOperationId: 'setup_bound',
    }, dependencies);
    assert.deepEqual(
      await readMcpOAuthSetupContinuation(started.state, dependencies),
      { callbackUrl: CALLBACK_URL, setupOperationId: 'setup_bound' },
    );
    const completed = await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    assert.deepEqual(completed.ref, BOUND_REF);
    assert.equal(
      await resolveMcpOAuthAccessToken(
        { ref: BOUND_REF, serverUrl: SERVER_URL },
        dependencies,
      ),
      'access-initial',
    );
    assert.equal(await settings.getSetting(mcpOAuthSettingKeys(REF)[2]), undefined);
  } finally {
    settings.close();
  }
});

test('CIMD document binds client_id to its exact HTTPS document URL', () => {
  const document = createMcpOAuthClientMetadataDocument(METADATA_URL);

  assert.equal(document.client_id, METADATA_URL);
  assert.deepEqual(document.redirect_uris, [CALLBACK_URL]);
  assert.equal(JSON.stringify(document).includes('secret'), false);
  assert.throws(
    () =>
      createMcpOAuthClientMetadataDocument(
        'https://chickpea.example.test/not-the-well-known-path',
      ),
    (error: unknown) =>
      error instanceof McpOAuthError &&
      error.code === 'oauth_discovery_failed',
  );
});

test('Meta requires local configuration before any provider discovery', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({
    serverUrl: META_ADS_MCP_SERVER_URL,
    authorizationServerUrl: META_ADS_OAUTH_ISSUER,
  });
  try {
    await assert.rejects(
      startMcpOAuthAuthorization({
        ref: REF,
        serverUrl: META_ADS_MCP_SERVER_URL,
        callbackUrl: CALLBACK_URL,
      }, { settings, fetchFn: oauth.fetchFn }),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'oauth_configuration_required',
    );
    assert.deepEqual(oauth.calls, []);
  } finally {
    settings.close();
  }
});

test('Meta origin variants cannot bypass configured-client mode through DCR', async () => {
  const settings = encryptedSettingsStore();
  let providerCalls = 0;
  const dependencies = {
    settings,
    fetchFn: async () => {
      providerCalls += 1;
      throw new Error('provider must not be reached');
    },
  };
  try {
    for (const serverUrl of [
      `${META_ADS_MCP_SERVER_URL}/`,
      `${META_ADS_MCP_SERVER_URL}?mode=other`,
      'https://mcp.facebook.com/other',
    ]) {
      await assert.rejects(
        startMcpOAuthAuthorization({ ref: REF, serverUrl, callbackUrl: CALLBACK_URL }, dependencies),
        (error: unknown) =>
          error instanceof McpOAuthError && error.code === 'oauth_discovery_failed',
      );
    }
    assert.equal(providerCalls, 0);
  } finally {
    settings.close();
  }
});

test('Meta defaults existing scope-less starts to read-only MCP access with its public PKCE client', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({
    serverUrl: META_ADS_MCP_SERVER_URL,
    authorizationServerUrl: META_ADS_OAUTH_ISSUER,
    authorizationEndpoint: 'https://www.facebook.com/v26.0/dialog/oauth',
    tokenEndpoint: 'https://graph.facebook.com/v26.0/oauth/access_token',
    expectedClientId: '1234567890',
    initialScope: META_ADS_OAUTH_DEFAULT_SCOPE,
  });
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    randomId: (() => {
      let nonce = 0;
      return () => `meta-state-${++nonce}`;
    })(),
    validateConnection: () => true,
  };
  try {
    const configuration = await saveConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      { clientId: '1234567890' },
      settings,
      { randomId: () => '11111111-1111-4111-8111-111111111111' },
    );
    const first = await startMcpOAuthAuthorization({
      ref: REF,
      serverUrl: META_ADS_MCP_SERVER_URL,
      callbackUrl: CALLBACK_URL,
    }, dependencies);
    const current = await startMcpOAuthAuthorization({
      ref: REF,
      serverUrl: META_ADS_MCP_SERVER_URL,
      callbackUrl: CALLBACK_URL,
      setupOperationId: 'setup_current',
    }, dependencies);

    assert.equal(oauth.counts.registrations, 0);
    assert.equal(first.authorizationUrl.searchParams.get('scope'), META_ADS_OAUTH_DEFAULT_SCOPE);
    assert.equal(current.authorizationUrl.searchParams.get('scope'), META_ADS_OAUTH_DEFAULT_SCOPE);
    assert.equal(current.authorizationUrl.searchParams.get('client_id'), '1234567890');
    assert.equal(current.authorizationUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(current.authorizationUrl.searchParams.get('code_challenge'));
    await assert.rejects(
      readMcpOAuthSetupContinuation(first.state, dependencies),
      (error: unknown) => error instanceof McpOAuthError && error.code === 'invalid_state',
    );
    const continuation = { callbackUrl: CALLBACK_URL, setupOperationId: 'setup_current' };
    assert.deepEqual(await readMcpOAuthSetupContinuation(current.state, dependencies), continuation);
    assert.deepEqual(await readMcpOAuthSetupContinuation(current.state, dependencies), continuation);

    const pending = JSON.parse(
      (await settings.getSetting(mcpOAuthSettingKeys(REF)[1]))!,
    ) as Record<string, unknown>;
    const client = JSON.parse(
      (await settings.getSetting(mcpOAuthSettingKeys(REF)[0]))!,
    ) as Record<string, unknown>;
    assert.equal(pending.configurationGeneration, configuration.generation);
    assert.equal(client.configurationGeneration, configuration.generation);
    assert.equal(client.scope, META_ADS_OAUTH_DEFAULT_SCOPE);
    assert.equal(JSON.stringify(client).includes('client_secret'), false);

    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: current.state },
      dependencies,
    );
    assert.equal(
      await resolveMcpOAuthAccessToken(
        { ref: REF, serverUrl: META_ADS_MCP_SERVER_URL },
        dependencies,
      ),
      'access-initial',
    );
    const token = JSON.parse(
      (await settings.getSetting(mcpOAuthSettingKeys(REF)[2]))!,
    ) as Record<string, unknown>;
    assert.equal(token.configurationGeneration, configuration.generation);
  } finally {
    settings.close();
  }
});

test('Meta rejects insufficient editing grants and unreviewed scope combinations', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({
    serverUrl: META_ADS_MCP_SERVER_URL,
    authorizationServerUrl: META_ADS_OAUTH_ISSUER,
    expectedClientId: '1234567890',
    initialScope: 'ads_mcp_management ads_read',
  });
  try {
    await saveConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      { clientId: '1234567890' },
      settings,
      { randomId: () => '11111111-1111-4111-8111-111111111111' },
    );
    const started = await startMcpOAuthAuthorization({
      ref: REF,
      serverUrl: META_ADS_MCP_SERVER_URL,
      callbackUrl: CALLBACK_URL,
      scope: META_ADS_OAUTH_MANAGEMENT_SCOPE,
    }, {
      settings,
      fetchFn: oauth.fetchFn,
      randomId: () => 'meta-state',
      validateConnection: () => true,
    });

    assert.equal(started.authorizationUrl.searchParams.get('scope'), META_ADS_OAUTH_MANAGEMENT_SCOPE);
    const client = JSON.parse(
      (await settings.getSetting(mcpOAuthSettingKeys(REF)[0]))!,
    ) as Record<string, unknown>;
    assert.equal(client.scope, META_ADS_OAUTH_MANAGEMENT_SCOPE);
    await assert.rejects(
      completeMcpOAuthAuthorization(
        { code: 'provider-code', state: started.state },
        { settings, fetchFn: oauth.fetchFn, validateConnection: () => true },
      ),
      (error: unknown) => error instanceof McpOAuthError && error.code === 'oauth_unavailable',
    );
    await assert.rejects(
      startMcpOAuthAuthorization({
        ref: REF,
        serverUrl: META_ADS_MCP_SERVER_URL,
        callbackUrl: CALLBACK_URL,
        scope: 'ads_mcp_management ads_read ads_management',
      }, {
        settings,
        fetchFn: async () => { throw new Error('invalid scope must fail before discovery'); },
        randomId: () => 'invalid-scope-state',
        validateConnection: () => true,
      }),
      (error: unknown) => error instanceof McpOAuthError && error.code === 'oauth_unavailable',
    );
  } finally {
    settings.close();
  }
});

test('Meta accepts an omitted token scope as the exact requested editing grant', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({
    serverUrl: META_ADS_MCP_SERVER_URL,
    authorizationServerUrl: META_ADS_OAUTH_ISSUER,
    expectedClientId: '1234567890',
    omitInitialScope: true,
  });
  try {
    await saveConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      { clientId: '1234567890' },
      settings,
      { randomId: () => '11111111-1111-4111-8111-111111111111' },
    );
    const started = await startMcpOAuthAuthorization({
      ref: REF,
      serverUrl: META_ADS_MCP_SERVER_URL,
      callbackUrl: CALLBACK_URL,
      scope: META_ADS_OAUTH_MANAGEMENT_SCOPE,
    }, {
      settings,
      fetchFn: oauth.fetchFn,
      randomId: () => 'editing-scope-state',
      validateConnection: () => true,
    });
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      { settings, fetchFn: oauth.fetchFn, validateConnection: () => true },
    );
    assert.match((await settings.getSetting(mcpOAuthSettingKeys(REF)[2])) ?? '', /access-initial/);
  } finally {
    settings.close();
  }
});

test('OAuth identifies Chickpea during metadata discovery, exchange, and refresh', async () => {
  const settings = encryptedSettingsStore();
  const expectedUserAgent = `Chickpea/${applicationIdentity.version}`;
  let now = 1_000_000;
  const oauth = fakeOAuthServer({
    serverUrl: META_ADS_MCP_SERVER_URL,
    authorizationServerUrl: META_ADS_OAUTH_ISSUER,
    authorizationEndpoint: 'https://www.facebook.com/v26.0/dialog/oauth',
    tokenEndpoint: 'https://graph.facebook.com/v26.0/oauth/access_token',
    expectedClientId: '1234567890',
    initialExpiresIn: 1,
    requireUserAgent: expectedUserAgent,
  });
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => now,
    randomId: () => 'meta-state',
    validateConnection: () => true,
  };
  try {
    await saveConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      { clientId: '1234567890' },
      settings,
      { randomId: () => '11111111-1111-4111-8111-111111111111' },
    );
    const started = await startMcpOAuthAuthorization({
      ref: REF,
      serverUrl: META_ADS_MCP_SERVER_URL,
      callbackUrl: CALLBACK_URL,
    }, dependencies);
    assert.equal(started.authorizationUrl.origin, 'https://www.facebook.com');
    assert.equal(started.authorizationUrl.pathname, '/v26.0/dialog/oauth');
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    now += 2_000;
    assert.equal(
      await resolveMcpOAuthAccessToken(
        { ref: REF, serverUrl: META_ADS_MCP_SERVER_URL },
        dependencies,
      ),
      'access-refreshed',
    );
    assert.deepEqual(
      oauth.calls.map(({ url, userAgent }) => ({ url, userAgent })),
      [
        {
          url: 'https://mcp.facebook.com/.well-known/oauth-protected-resource/ads',
          userAgent: expectedUserAgent,
        },
        {
          url: 'https://www.facebook.com/.well-known/oauth-authorization-server/ads',
          userAgent: expectedUserAgent,
        },
        { url: 'https://graph.facebook.com/v26.0/oauth/access_token', userAgent: expectedUserAgent },
        { url: 'https://graph.facebook.com/v26.0/oauth/access_token', userAgent: expectedUserAgent },
      ],
    );
  } finally {
    settings.close();
  }
});

test('Meta rejects an authorization server outside its reviewed descriptor', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({ serverUrl: META_ADS_MCP_SERVER_URL });
  try {
    await saveConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      { clientId: '1234567890' },
      settings,
      { randomId: () => '11111111-1111-4111-8111-111111111111' },
    );
    await assert.rejects(
      startMcpOAuthAuthorization({
        ref: REF,
        serverUrl: META_ADS_MCP_SERVER_URL,
        callbackUrl: CALLBACK_URL,
      }, { settings, fetchFn: oauth.fetchFn, validateConnection: () => true }),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'oauth_discovery_failed',
    );
    assert.equal(oauth.calls.length, 1);
    assert.equal(oauth.counts.registrations, 0);
  } finally {
    settings.close();
  }
});

test('expired setup continuation is rejected without consuming newer state', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer();
  let now = 1_000_000;
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => now,
    randomId: () => 'continuation-state',
  };
  try {
    const started = await startMcpOAuthAuthorization({
      ref: REF,
      serverUrl: SERVER_URL,
      callbackUrl: CALLBACK_URL,
      setupOperationId: 'setup_expiring',
    }, dependencies);
    now += 20 * 60_000;
    await assert.rejects(
      readMcpOAuthSetupContinuation(started.state, dependencies),
      (error: unknown) => error instanceof McpOAuthError && error.code === 'invalid_state',
    );
    assert.ok(await settings.getSetting(mcpOAuthSettingKeys(REF)[1]));
  } finally {
    settings.close();
  }
});

test('Meta callback rejects removal and same-ID re-add before exchange', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({
    serverUrl: META_ADS_MCP_SERVER_URL,
    authorizationServerUrl: META_ADS_OAUTH_ISSUER,
    expectedClientId: '1234567890',
  });
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    randomId: () => 'meta-state',
    validateConnection: () => true,
  };
  try {
    await saveConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      { clientId: '1234567890' },
      settings,
      { randomId: () => '11111111-1111-4111-8111-111111111111' },
    );
    const started = await startMcpOAuthAuthorization({
      ref: REF,
      serverUrl: META_ADS_MCP_SERVER_URL,
      callbackUrl: CALLBACK_URL,
    }, dependencies);
    await removeConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      settings,
      { randomId: () => '22222222-2222-4222-8222-222222222222' },
    );
    await saveConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      { clientId: '1234567890' },
      settings,
      { randomId: () => '33333333-3333-4333-8333-333333333333' },
    );

    await assert.rejects(
      completeMcpOAuthAuthorization(
        { code: 'provider-code', state: started.state },
        dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'reauthorization_required',
    );
    assert.equal(oauth.counts.exchanges, 0);
    assert.equal(await settings.getSetting(mcpOAuthSettingKeys(REF)[2]), undefined);
  } finally {
    settings.close();
  }
});

test('Meta start removes its configured client record when configuration changes before pending publish', async () => {
  const backing = encryptedSettingsStore();
  const configurationKey = configuredMcpOAuthClientDescriptor(
    META_ADS_MCP_SERVER_URL,
  )!.settingKey;
  let configurationReads = 0;
  const settings: SettingsStore = {
    getSetting: async (key) => {
      if (key === configurationKey && ++configurationReads === 4) {
        await saveConfiguredMcpOAuthClient(
          META_ADS_MCP_SERVER_URL,
          { clientId: '9876543210' },
          backing,
          { randomId: () => '22222222-2222-4222-8222-222222222222' },
        );
      }
      return backing.getSetting(key);
    },
    getSettings: (keys) => backing.getSettings(keys),
    setSetting: (key, value) => backing.setSetting(key, value),
    deleteSetting: (key) => backing.deleteSetting(key),
    mergeSettingStringSet: (key, values) => backing.mergeSettingStringSet(key, values),
    applySettingsPatch: (patch) => backing.applySettingsPatch(patch),
  };
  const oauth = fakeOAuthServer({
    serverUrl: META_ADS_MCP_SERVER_URL,
    authorizationServerUrl: META_ADS_OAUTH_ISSUER,
    expectedClientId: '1234567890',
  });
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    randomId: () => 'meta-state',
    validateConnection: () => true,
  };
  try {
    await saveConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      { clientId: '1234567890' },
      settings,
      { randomId: () => '11111111-1111-4111-8111-111111111111' },
    );

    await assert.rejects(
      startMcpOAuthAuthorization({
        ref: REF,
        serverUrl: META_ADS_MCP_SERVER_URL,
        callbackUrl: CALLBACK_URL,
      }, dependencies),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'reauthorization_required',
    );
    assert.equal(await settings.getSetting(mcpOAuthSettingKeys(REF)[0]), undefined);
    assert.equal(await settings.getSetting(mcpOAuthSettingKeys(REF)[1]), undefined);
  } finally {
    backing.close();
  }
});

test('Meta callback cannot persist tokens when configuration changes during exchange', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({
    serverUrl: META_ADS_MCP_SERVER_URL,
    authorizationServerUrl: META_ADS_OAUTH_ISSUER,
    expectedClientId: '1234567890',
    onExchange: () => saveConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      { clientId: '9876543210' },
      settings,
      { randomId: () => '22222222-2222-4222-8222-222222222222' },
    ).then(() => undefined),
  });
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    randomId: () => 'meta-state',
    validateConnection: () => true,
  };
  try {
    await saveConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      { clientId: '1234567890' },
      settings,
      { randomId: () => '11111111-1111-4111-8111-111111111111' },
    );
    const started = await startMcpOAuthAuthorization({
      ref: REF,
      serverUrl: META_ADS_MCP_SERVER_URL,
      callbackUrl: CALLBACK_URL,
    }, dependencies);

    await assert.rejects(
      completeMcpOAuthAuthorization(
        { code: 'provider-code', state: started.state },
        dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'reauthorization_required',
    );
    assert.equal(oauth.counts.exchanges, 1);
    assert.equal(await settings.getSetting(mcpOAuthSettingKeys(REF)[2]), undefined);
  } finally {
    settings.close();
  }
});

test('Meta refresh cannot persist or return a token after client replacement', async () => {
  const settings = encryptedSettingsStore();
  let now = 1_000_000;
  const oauth = fakeOAuthServer({
    serverUrl: META_ADS_MCP_SERVER_URL,
    authorizationServerUrl: META_ADS_OAUTH_ISSUER,
    expectedClientId: '1234567890',
    initialExpiresIn: 1,
    onRefresh: () => saveConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      { clientId: '9876543210' },
      settings,
      { randomId: () => '22222222-2222-4222-8222-222222222222' },
    ).then(() => undefined),
  });
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => now,
    randomId: () => 'meta-state',
    validateConnection: () => true,
  };
  try {
    await saveConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      { clientId: '1234567890' },
      settings,
      { randomId: () => '11111111-1111-4111-8111-111111111111' },
    );
    const started = await startMcpOAuthAuthorization({
      ref: REF,
      serverUrl: META_ADS_MCP_SERVER_URL,
      callbackUrl: CALLBACK_URL,
    }, dependencies);
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    now += 2_000;

    await assert.rejects(
      resolveMcpOAuthAccessToken(
        { ref: REF, serverUrl: META_ADS_MCP_SERVER_URL },
        dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'reauthorization_required',
    );
    assert.equal(oauth.counts.refreshes, 1);
    assert.equal(await settings.getSetting(mcpOAuthSettingKeys(REF)[2]), undefined);
  } finally {
    settings.close();
  }
});

test('Meta fast token resolution clears credentials after configuration removal', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({
    serverUrl: META_ADS_MCP_SERVER_URL,
    authorizationServerUrl: META_ADS_OAUTH_ISSUER,
    expectedClientId: '1234567890',
  });
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    randomId: () => 'meta-state',
    validateConnection: () => true,
  };
  try {
    await saveConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      { clientId: '1234567890' },
      settings,
      { randomId: () => '11111111-1111-4111-8111-111111111111' },
    );
    const started = await startMcpOAuthAuthorization({
      ref: REF,
      serverUrl: META_ADS_MCP_SERVER_URL,
      callbackUrl: CALLBACK_URL,
    }, dependencies);
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    await removeConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      settings,
      { randomId: () => '22222222-2222-4222-8222-222222222222' },
    );

    await assert.rejects(
      resolveMcpOAuthAccessToken(
        { ref: REF, serverUrl: META_ADS_MCP_SERVER_URL },
        dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'oauth_configuration_required',
    );
    assert.equal(await settings.getSetting(mcpOAuthSettingKeys(REF)[2]), undefined);
  } finally {
    settings.close();
  }
});

test('stale Meta refresh preserves credentials published by a replacement callback', async () => {
  const settings = encryptedSettingsStore();
  let now = 1_000_000;
  const tokenKey = mcpOAuthSettingKeys(REF)[2];
  const replacementGeneration = '22222222-2222-4222-8222-222222222222';
  const oauth = fakeOAuthServer({
    serverUrl: META_ADS_MCP_SERVER_URL,
    authorizationServerUrl: META_ADS_OAUTH_ISSUER,
    expectedClientId: '1234567890',
    initialExpiresIn: 1,
    onRefresh: async () => {
      await removeConfiguredMcpOAuthClient(
        META_ADS_MCP_SERVER_URL,
        settings,
        { randomId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      );
      await saveConfiguredMcpOAuthClient(
        META_ADS_MCP_SERVER_URL,
        { clientId: '1234567890' },
        settings,
        { randomId: () => replacementGeneration },
      );
      const winner = JSON.parse((await settings.getSetting(tokenKey))!) as {
        configurationGeneration: string;
        tokens: Record<string, unknown>;
        obtainedAt: number;
      };
      winner.configurationGeneration = replacementGeneration;
      winner.tokens = {
        access_token: 'access-from-replacement-callback',
        refresh_token: 'refresh-from-replacement-callback',
        token_type: 'Bearer',
        expires_in: 3600,
      };
      winner.obtainedAt = now;
      await settings.setSetting(tokenKey, JSON.stringify(winner));
    },
  });
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => now,
    randomId: () => 'meta-state',
    validateConnection: () => true,
  };
  try {
    await saveConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      { clientId: '1234567890' },
      settings,
      { randomId: () => '11111111-1111-4111-8111-111111111111' },
    );
    const started = await startMcpOAuthAuthorization({
      ref: REF,
      serverUrl: META_ADS_MCP_SERVER_URL,
      callbackUrl: CALLBACK_URL,
    }, dependencies);
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    now += 2_000;

    await assert.rejects(
      resolveMcpOAuthAccessToken(
        { ref: REF, serverUrl: META_ADS_MCP_SERVER_URL },
        dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'reauthorization_required',
    );
    assert.match(
      (await settings.getSetting(tokenKey)) ?? '',
      /access-from-replacement-callback/,
    );
    assert.equal(
      await resolveMcpOAuthAccessToken(
        { ref: REF, serverUrl: META_ADS_MCP_SERVER_URL },
        dependencies,
      ),
      'access-from-replacement-callback',
    );
  } finally {
    settings.close();
  }
});

test('configured-client eager cleanup preserves a concurrent newer reconnect', async () => {
  const settings = encryptedSettingsStore();
  const keys = mcpOAuthSettingKeys(REF);
  const oldGeneration = '11111111-1111-4111-8111-111111111111';
  const newGeneration = '22222222-2222-4222-8222-222222222222';
  try {
    const common = {
      authorizationServerUrl: META_ADS_OAUTH_ISSUER,
      callbackUrl: CALLBACK_URL,
      clientInformation: { client_id: '9876543210' },
      configurationGeneration: newGeneration,
    };
    const pending = {
      ...common,
      state: 'state',
      expiresAt: Date.now() + 60_000,
      serverUrl: META_ADS_MCP_SERVER_URL,
      metadata: {
        issuer: META_ADS_OAUTH_ISSUER,
        authorization_endpoint: `${META_ADS_OAUTH_ISSUER}/authorize`,
        token_endpoint: `${META_ADS_OAUTH_ISSUER}/token`,
        response_types_supported: ['code'],
      },
      resource: META_ADS_MCP_SERVER_URL,
      codeVerifier: 'verifier',
    };
    const token = {
      ...common,
      serverUrl: META_ADS_MCP_SERVER_URL,
      metadata: pending.metadata,
      resource: META_ADS_MCP_SERVER_URL,
      tokens: { access_token: 'new-token', token_type: 'Bearer' },
      obtainedAt: Date.now(),
    };
    await settings.setSetting(keys[0], JSON.stringify(common));
    await settings.setSetting(keys[1], JSON.stringify(pending));
    await settings.setSetting(keys[2], JSON.stringify(token));

    await invalidateConfiguredMcpOAuthAuthorization(REF, settings, oldGeneration);
    assert.deepEqual(await settings.getSettings(keys.slice(0, 3)), [
      JSON.stringify(common),
      JSON.stringify(pending),
      JSON.stringify(token),
    ]);

    await invalidateConfiguredMcpOAuthAuthorization(REF, settings, newGeneration);
    assert.deepEqual(await settings.getSettings(keys.slice(0, 3)), [
      undefined,
      undefined,
      undefined,
    ]);
  } finally {
    settings.close();
  }
});

test('DCR is registered once, pending state is single-use, and callback stores tokens', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer();
  let nonce = 0;
  let validationChecks = 0;
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    randomId: () => `nonce-${++nonce}`,
    validateConnection: () => {
      validationChecks += 1;
      return true;
    },
  };

  try {
    const [first, second] = await Promise.all([
      startMcpOAuthAuthorization(
        {
          ref: REF,
          serverUrl: SERVER_URL,
          callbackUrl: CALLBACK_URL,
          scope: 'read write',
          returnAgentId: 'agent_return',
        },
        dependencies,
      ),
      startMcpOAuthAuthorization(
        {
          ref: REF,
          serverUrl: SERVER_URL,
          callbackUrl: CALLBACK_URL,
          scope: 'read write',
          returnAgentId: 'agent_return',
        },
        dependencies,
      ),
    ]);

    assert.equal(oauth.counts.registrations, 1);
    assert.equal(first.authorizationUrl.searchParams.get('client_id'), 'registered-client');
    assert.equal(second.authorizationUrl.searchParams.get('client_id'), 'registered-client');
    assert.equal(second.authorizationUrl.searchParams.get('resource'), SERVER_URL);
    assert.equal(first.authorizationUrl.searchParams.get('scope'), 'read write');
    assert.equal(second.authorizationUrl.searchParams.get('scope'), 'read write');
    assert.equal(second.authorizationUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.notEqual(first.state, second.state);

    const pendingRaw = await settings.getSetting(mcpOAuthSettingKeys(REF)[1]);
    const currentState = (JSON.parse(pendingRaw!) as { state: string }).state;
    const supersededState =
      currentState === first.state ? second.state : first.state;
    await assert.rejects(
      completeMcpOAuthAuthorization(
        { code: 'provider-code', state: supersededState },
        dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'invalid_state',
    );

    const result = await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: currentState },
      dependencies,
    );
    assert.deepEqual(result, { ref: REF, returnAgentId: 'agent_return' });
    assert.equal(oauth.counts.exchanges, 1);

    await assert.rejects(
      completeMcpOAuthAuthorization(
        { code: 'provider-code', state: currentState },
        dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'invalid_state',
    );

    validationChecks = 0;
    assert.equal(
      await resolveMcpOAuthAccessToken(
        { ref: REF, serverUrl: SERVER_URL },
        dependencies,
      ),
      'access-initial',
    );
    assert.equal(validationChecks, 1);
    const rawSettings = await settings.getSettings(mcpOAuthSettingKeys(REF));
    assert.equal(rawSettings.some((value) => value?.includes('access-initial')), true);
    assert.equal(rawSettings.some((value) => value?.includes('refresh-initial')), true);
  } finally {
    settings.close();
  }
});

test('MCP callback rejects stale initiating authority before provider exchange', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer();
  let authorityActive = true;
  const authority = {
    organizationId: 'org_test',
    workspaceId: 'T_TEST',
    membershipId: 'membership_editor',
    agentId: REF.agentId,
    ownerKind: 'legacy_agent',
  } as const;
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    randomId: () => 'nonce',
    validateConnection: () => true,
    validateAuthorization: () => authorityActive,
  };
  try {
    const started = await startMcpOAuthAuthorization(
      {
        ref: REF,
        serverUrl: SERVER_URL,
        callbackUrl: CALLBACK_URL,
        authorizationAuthority: authority,
      } as Parameters<typeof startMcpOAuthAuthorization>[0],
      dependencies,
    );
    assert.deepEqual(
      (JSON.parse((await settings.getSetting(mcpOAuthSettingKeys(REF)[1]))!) as {
        authorizationAuthority?: unknown;
      }).authorizationAuthority,
      authority,
    );
    authorityActive = false;

    await assert.rejects(
      completeMcpOAuthAuthorization(
        { code: 'provider-code', state: started.state },
        dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'authorization_expired',
    );
    assert.equal(oauth.counts.exchanges, 0);
    assert.equal(await settings.getSetting(mcpOAuthSettingKeys(REF)[2]), undefined);
  } finally {
    settings.close();
  }
});

test('MCP callback fails closed for pending state minted before authority binding', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer();
  try {
    const started = await startMcpOAuthAuthorization({
      ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL,
    }, {
      settings, fetchFn: oauth.fetchFn, randomId: () => 'legacy-nonce',
      validateConnection: () => true,
    });

    await assert.rejects(
      completeMcpOAuthAuthorization(
        { code: 'provider-code', state: started.state },
        {
          settings, fetchFn: oauth.fetchFn, validateConnection: () => true,
          validateAuthorization: () => true,
        },
      ),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'authorization_expired',
    );
    assert.equal(oauth.counts.exchanges, 0);
  } finally {
    settings.close();
  }
});

test('MCP callback rechecks authority after exchange before storing minted tokens', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer();
  let authorityActive = true;
  const authority = {
    organizationId: 'org_test', workspaceId: 'T_TEST', membershipId: 'membership_editor',
    agentId: REF.agentId, ownerKind: 'legacy_agent',
  } as const;
  const fetchFn: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    const response = await oauth.fetchFn(input, init);
    if (url === 'https://auth.example.test/token') authorityActive = false;
    return response;
  };
  const dependencies = {
    settings, fetchFn, randomId: () => 'nonce', validateConnection: () => true,
    validateAuthorization: () => authorityActive,
  };
  try {
    const started = await startMcpOAuthAuthorization({
      ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL,
      authorizationAuthority: authority,
    }, dependencies);

    await assert.rejects(
      completeMcpOAuthAuthorization(
        { code: 'provider-code', state: started.state }, dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'authorization_expired',
    );
    assert.equal(oauth.counts.exchanges, 1);
    assert.equal(await settings.getSetting(mcpOAuthSettingKeys(REF)[2]), undefined);
  } finally {
    settings.close();
  }
});

test('Sentry organization/project OAuth keeps the exact scoped resource URL', async () => {
  const settings = encryptedSettingsStore();
  const serverUrl = 'https://mcp.sentry.dev/mcp/acme/web-app';
  const oauth = fakeOAuthServer({ serverUrl });
  try {
    const started = await startMcpOAuthAuthorization({
      ref: { agentId: 'agent_test', connectionId: 'sentry' },
      serverUrl,
      callbackUrl: CALLBACK_URL,
    }, {
      settings,
      fetchFn: oauth.fetchFn,
      randomId: () => 'sentry-scope-state',
      validateConnection: () => true,
    });

    assert.equal(started.authorizationUrl.searchParams.get('resource'), serverUrl);
    assert.equal(
      oauth.calls[0]?.url,
      'https://mcp.sentry.dev/.well-known/oauth-protected-resource/mcp/acme/web-app',
    );
    const pending = JSON.parse(
      (await settings.getSetting(mcpOAuthSettingKeys({
        agentId: 'agent_test', connectionId: 'sentry',
      })[1]))!,
    ) as { resource: string };
    assert.equal(pending.resource, serverUrl);
  } finally {
    settings.close();
  }
});

test('failed MCP exchange retains the initiating Agent callback context', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({ exchangeError: 'invalid_grant' });
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    randomId: () => 'nonce',
  };
  try {
    const started = await startMcpOAuthAuthorization(
      {
        ref: REF,
        serverUrl: SERVER_URL,
        callbackUrl: CALLBACK_URL,
        returnAgentId: 'agent_return',
      },
      dependencies,
    );

    await assert.rejects(
      completeMcpOAuthAuthorization(
        { code: 'provider-code', state: started.state },
        dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError &&
        error.code === 'oauth_unavailable' &&
        error.callbackContext?.ref.agentId === REF.agentId &&
        error.callbackContext.returnAgentId === 'agent_return',
    );
  } finally {
    settings.close();
  }
});

test('MCP OAuth cancellation validates the exact actor and account attempt before recovery', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer();
  const firstAttemptId = '11111111-1111-4111-8111-111111111111';
  const secondAttemptId = '22222222-2222-4222-8222-222222222222';
  const authority = {
    organizationId: 'org_test', workspaceId: 'T_TEST', membershipId: 'membership_owner',
    agentId: REF.agentId, ownerKind: 'team' as const,
  };
  let currentRevision = 4;
  let currentAttemptId = firstAttemptId;
  let actorCurrent = true;
  const cancelled: Array<{
    revision: number | undefined;
    attemptId: string | undefined;
  }> = [];
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    validateAuthorization: () => actorCurrent,
    validateConnection: (
      _ref: typeof REF,
      _serverUrl: string,
      revision?: number,
      attemptId?: string,
    ) => {
      if (revision !== currentRevision || attemptId !== currentAttemptId) {
        throw new McpOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
      }
      return true;
    },
    onAuthorizationCancelled: (
      _ref: typeof REF,
      _serverUrl: string,
      revision?: number,
      attemptId?: string,
    ) => { cancelled.push({ revision, attemptId }); },
  };
  try {
    const first = await startMcpOAuthAuthorization({
      ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL,
      returnAgentId: 'agent_return', accountRevision: currentRevision,
      oauthAttemptId: currentAttemptId, authorizationAuthority: authority,
    }, dependencies);
    const result = await cancelMcpOAuthAuthorization(first.state, dependencies);
    assert.equal(result.accountRevision, 4);
    assert.equal(result.oauthAttemptId, firstAttemptId);
    assert.equal(result.authorizationAuthority?.membershipId, 'membership_owner');
    assert.deepEqual(cancelled, [{ revision: 4, attemptId: firstAttemptId }]);

    currentRevision = 5;
    currentAttemptId = secondAttemptId;
    const staleAttempt = await startMcpOAuthAuthorization({
      ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL,
      accountRevision: currentRevision, oauthAttemptId: currentAttemptId,
      authorizationAuthority: authority,
    }, dependencies);
    currentRevision = 6;
    await assert.rejects(
      cancelMcpOAuthAuthorization(staleAttempt.state, dependencies),
      (error: unknown) => error instanceof McpOAuthError &&
        error.code === 'oauth_attempt_superseded',
    );
    assert.equal(cancelled.length, 1);

    currentRevision = 7;
    currentAttemptId = firstAttemptId;
    const staleActor = await startMcpOAuthAuthorization({
      ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL,
      accountRevision: currentRevision, oauthAttemptId: currentAttemptId,
      authorizationAuthority: authority,
    }, dependencies);
    actorCurrent = false;
    await assert.rejects(
      cancelMcpOAuthAuthorization(staleActor.state, dependencies),
      (error: unknown) => error instanceof McpOAuthError &&
        error.code === 'authorization_expired',
    );
    assert.equal(cancelled.length, 1);
  } finally {
    settings.close();
  }
});

test('a superseded Agent-owned MCP OAuth attempt cannot exchange or replace newer state', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer();
  let currentRevision = 1;
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    randomId: () => 'nonce',
    validateConnection: (
      _ref: typeof REF,
      _serverUrl: string,
      accountRevision?: number,
    ) => {
      if (accountRevision !== currentRevision) {
        throw new McpOAuthError('oauth_attempt_superseded', 'OAuth attempt was superseded');
      }
      return true;
    },
  };
  try {
    const started = await startMcpOAuthAuthorization(
      {
        ref: REF,
        serverUrl: SERVER_URL,
        callbackUrl: CALLBACK_URL,
        accountRevision: 1,
      },
      dependencies,
    );
    currentRevision = 2;

    await assert.rejects(
      completeMcpOAuthAuthorization(
        { code: 'provider-code', state: started.state },
        dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'oauth_attempt_superseded',
    );
    assert.equal(oauth.counts.exchanges, 0);
    assert.equal(await settings.getSetting(mcpOAuthSettingKeys(REF)[2]), undefined);
  } finally {
    settings.close();
  }
});

test('an older MCP OAuth start cannot replace a newer pending authorization', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer();
  const olderAttemptId = '11111111-1111-4111-8111-111111111111';
  const newerAttemptId = '22222222-2222-4222-8222-222222222222';
  try {
    await startMcpOAuthAuthorization({
      ref: REF,
      serverUrl: SERVER_URL,
      callbackUrl: CALLBACK_URL,
      accountRevision: 2,
      oauthAttemptId: newerAttemptId,
    }, {
      settings,
      fetchFn: oauth.fetchFn,
      randomId: () => 'newer-nonce',
      validateConnection: () => true,
    });
    const pendingKey = mcpOAuthSettingKeys(REF)[1];
    const newerPending = await settings.getSetting(pendingKey);

    await assert.rejects(
      startMcpOAuthAuthorization({
        ref: REF,
        serverUrl: SERVER_URL,
        callbackUrl: CALLBACK_URL,
        accountRevision: 1,
        oauthAttemptId: olderAttemptId,
      }, {
        settings,
        fetchFn: oauth.fetchFn,
        randomId: () => 'older-nonce',
        validateConnection: () => true,
      }),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'oauth_attempt_superseded',
    );
    assert.equal(await settings.getSetting(pendingKey), newerPending);
  } finally {
    settings.close();
  }
});

test('a slower Agent-owned MCP OAuth callback cannot overwrite newer credentials', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer();
  const olderAttemptId = '11111111-1111-4111-8111-111111111111';
  const newerAttemptId = '22222222-2222-4222-8222-222222222222';
  try {
    const older = await startMcpOAuthAuthorization({
      ref: REF,
      serverUrl: SERVER_URL,
      callbackUrl: CALLBACK_URL,
      accountRevision: 1,
      oauthAttemptId: olderAttemptId,
    }, {
      settings,
      fetchFn: oauth.fetchFn,
      randomId: () => 'older-nonce',
      validateConnection: () => true,
    });
    const keys = mcpOAuthSettingKeys(REF);
    const pending = JSON.parse((await settings.getSetting(keys[1]))!) as Record<string, unknown>;
    const newerRaw = JSON.stringify({
      serverUrl: pending.serverUrl,
      authorizationServerUrl: pending.authorizationServerUrl,
      metadata: pending.metadata,
      resource: pending.resource,
      clientInformation: pending.clientInformation,
      tokens: {
        access_token: 'access-winner',
        token_type: 'Bearer',
        expires_in: 3600,
      },
      obtainedAt: Date.now(),
      accountRevision: 2,
      oauthAttemptId: newerAttemptId,
    });
    await settings.setSetting(keys[2], newerRaw);

    await assert.rejects(
      completeMcpOAuthAuthorization(
        { code: 'provider-code', state: older.state },
        { settings, fetchFn: oauth.fetchFn, validateConnection: () => true },
      ),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'oauth_attempt_superseded',
    );
    assert.equal(oauth.counts.exchanges, 1);
    assert.equal(await settings.getSetting(keys[2]), newerRaw);
    assert.equal(await resolveMcpOAuthAccessToken(
      { ref: REF, serverUrl: SERVER_URL },
      {
        settings,
        validateConnection: (_ref, _serverUrl, _revision, attemptId) =>
          attemptId === undefined || attemptId === newerAttemptId,
      },
    ), 'access-winner');
  } finally {
    settings.close();
  }
});

test('concurrent starts wait for a slow DCR registration and still reuse one client', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({ registrationDelayMs: 600 });
  let nonce = 0;
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    randomId: () => `nonce-${++nonce}`,
  };
  try {
    const results = await Promise.all([
      startMcpOAuthAuthorization(
        { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
        dependencies,
      ),
      startMcpOAuthAuthorization(
        { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
        dependencies,
      ),
    ]);

    assert.equal(results.length, 2);
    assert.equal(oauth.counts.registrations, 1);
  } finally {
    settings.close();
  }
});

test('an expired confidential DCR client is registered again', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({
    clientSecret: 'registered-secret',
    clientSecretExpiresAt: 2_000,
  });
  let currentTime = 1_000_000;
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => currentTime,
    randomId: () => `nonce-${currentTime}`,
  };
  try {
    await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    assert.equal(oauth.counts.registrations, 1);

    currentTime = 2_000_000;
    await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    assert.equal(oauth.counts.registrations, 2);
  } finally {
    settings.close();
  }
});

test('DCR client secrets stay in settings and never enter the authorization result', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({ clientSecret: 'registered-secret' });
  try {
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      { settings, fetchFn: oauth.fetchFn, randomId: () => 'nonce' },
    );

    assert.equal(JSON.stringify(started).includes('registered-secret'), false);
    assert.match(
      (await settings.getSetting(mcpOAuthSettingKeys(REF)[0])) ?? '',
      /registered-secret/,
    );
  } finally {
    settings.close();
  }
});

test('confidential DCR clients authenticate code exchange and refresh without exposing their secret', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({
    clientSecret: 'registered-secret',
    initialExpiresIn: 1,
    registrationAuthMethod: 'client_secret_post',
    tokenAuthMethods: ['client_secret_post'],
  });
  let currentTime = 1_000_000;
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => currentTime,
    randomId: () => 'nonce',
  };

  try {
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    assert.equal(JSON.stringify(started).includes('registered-secret'), false);

    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    currentTime += 2_000;

    assert.equal(
      await resolveMcpOAuthAccessToken(
        { ref: REF, serverUrl: SERVER_URL },
        dependencies,
      ),
      'access-refreshed',
    );
    assert.equal(oauth.counts.exchanges, 1);
    assert.equal(oauth.counts.refreshes, 1);
    assert.match(
      (await settings.getSetting(mcpOAuthSettingKeys(REF)[0])) ?? '',
      /registered-secret/,
    );
  } finally {
    settings.close();
  }
});

test('authorization start removes its writes when the connection disappears in flight', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer();
  let validations = 0;
  try {
    await assert.rejects(
      startMcpOAuthAuthorization(
        { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
        {
          settings,
          fetchFn: oauth.fetchFn,
          randomId: () => 'nonce',
          validateConnection: () => {
            validations += 1;
            return validations === 1;
          },
        },
      ),
      (error: unknown) =>
        error instanceof McpOAuthError &&
        error.code === 'connection_missing',
    );
    assert.deepEqual(
      await settings.getSettings(mcpOAuthSettingKeys(REF)),
      [undefined, undefined, undefined, undefined, undefined],
    );
  } finally {
    settings.close();
  }
});

test('authorization start preserves OAuth settings on a transient connection-store error', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer();
  let checks = 0;
  try {
    await assert.rejects(
      startMcpOAuthAuthorization(
        { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
        {
          settings,
          fetchFn: oauth.fetchFn,
          randomId: () => 'nonce',
          validateConnection: () => {
            checks += 1;
            if (checks === 1) return true;
            throw new Error('temporary config-store failure');
          },
        },
      ),
      /temporary config-store failure/,
    );
    const [client, pending] = await settings.getSettings(mcpOAuthSettingKeys(REF));
    assert.match(client ?? '', /registered-client/);
    assert.match(pending ?? '', /codeVerifier/);
  } finally {
    settings.close();
  }
});

test('expired OAuth state is consumed without attempting code exchange', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer();
  let now = 1_000_000;
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => now,
    randomId: () => 'nonce',
  };
  try {
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    now += 20 * 60_000;

    await assert.rejects(
      completeMcpOAuthAuthorization(
        { code: 'provider-code', state: started.state },
        dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'invalid_state',
    );
    assert.equal(oauth.counts.exchanges, 0);
    assert.equal(
      await settings.getSetting(mcpOAuthSettingKeys(REF)[1]),
      undefined,
    );
  } finally {
    settings.close();
  }
});

test('CIMD is used only when advertised and the client metadata URL is HTTPS', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({ cimd: true });
  try {
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      { settings, fetchFn: oauth.fetchFn, randomId: () => 'nonce' },
    );

    assert.equal(oauth.counts.registrations, 0);
    assert.equal(started.authorizationUrl.searchParams.get('client_id'), METADATA_URL);
    assert.deepEqual(
      [started.authorizationUrl.searchParams.get('redirect_uri')],
      createMcpOAuthClientMetadataDocument(METADATA_URL).redirect_uris,
    );
  } finally {
    settings.close();
  }
});

test('a CIMD server registers a setup-link callback the metadata document does not list', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({ cimd: true, callbackUrl: SETUP_CALLBACK_URL });
  const dependencies = { settings, fetchFn: oauth.fetchFn, randomId: () => 'nonce' };
  try {
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: SETUP_CALLBACK_URL },
      dependencies,
    );

    assert.equal(oauth.counts.registrations, 1);
    assert.equal(started.authorizationUrl.searchParams.get('client_id'), 'registered-client');
    assert.equal(started.authorizationUrl.searchParams.get('redirect_uri'), SETUP_CALLBACK_URL);
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    assert.equal(oauth.counts.exchanges, 1);
  } finally {
    settings.close();
  }
});

test('a setup-link retry on a CIMD server does not reuse the metadata document client', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({ cimd: true, callbackUrl: SETUP_CALLBACK_URL });
  const [clientKey] = mcpOAuthSettingKeys(REF);
  // The record an earlier release wrote when it sent a setup callback through CIMD.
  await settings.setSetting(clientKey, JSON.stringify({
    authorizationServerUrl: 'https://auth.example.test',
    callbackUrl: SETUP_CALLBACK_URL,
    clientInformation: { client_id: METADATA_URL },
  }));
  try {
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: SETUP_CALLBACK_URL },
      { settings, fetchFn: oauth.fetchFn, randomId: () => 'nonce' },
    );

    assert.equal(oauth.counts.registrations, 1);
    assert.equal(started.authorizationUrl.searchParams.get('client_id'), 'registered-client');
  } finally {
    settings.close();
  }
});

test('OAuth discovery rejects a private authorization server before fetching it', async () => {
  const settings = encryptedSettingsStore();
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    if (
      url ===
      'https://mcp.example.test/.well-known/oauth-protected-resource/mcp'
    ) {
      return Response.json({
        resource: SERVER_URL,
        authorization_servers: ['https://127.0.0.1/oauth'],
      });
    }
    throw new Error(`private authorization server was fetched: ${url}`);
  };
  try {
    await assert.rejects(
      startMcpOAuthAuthorization(
        { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
        { settings, fetchFn, randomId: () => 'nonce' },
      ),
      (error: unknown) =>
        error instanceof McpOAuthError &&
        error.code === 'oauth_discovery_failed',
    );
    assert.deepEqual(calls, [
      'https://mcp.example.test/.well-known/oauth-protected-resource/mcp',
    ]);
  } finally {
    settings.close();
  }
});

test('OAuth discovery rejects authorization metadata with a mismatched issuer', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({ issuer: 'https://other.example.test' });
  try {
    await assert.rejects(
      startMcpOAuthAuthorization(
        { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
        { settings, fetchFn: oauth.fetchFn, randomId: () => 'nonce' },
      ),
      (error: unknown) =>
        error instanceof McpOAuthError &&
        error.code === 'oauth_discovery_failed',
    );
    assert.equal(oauth.counts.registrations, 0);
  } finally {
    settings.close();
  }
});

test('OAuth discovery rejects metadata that explicitly lacks PKCE S256', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({ codeChallengeMethods: ['plain'] });
  try {
    await assert.rejects(
      startMcpOAuthAuthorization(
        { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
        { settings, fetchFn: oauth.fetchFn, randomId: () => 'nonce' },
      ),
      (error: unknown) =>
        error instanceof McpOAuthError &&
        error.code === 'oauth_discovery_failed',
    );
    assert.equal(oauth.counts.registrations, 0);
    assert.deepEqual(
      await settings.getSettings(mcpOAuthSettingKeys(REF)),
      [undefined, undefined, undefined, undefined, undefined],
    );
  } finally {
    settings.close();
  }
});

const LEGACY_ORIGIN = 'https://legacy.example.test';
const LEGACY_PRM_ROOT = `${LEGACY_ORIGIN}/.well-known/oauth-protected-resource`;
const LEGACY_RFC8414_ROOT = `${LEGACY_ORIGIN}/.well-known/oauth-authorization-server`;
const LEGACY_OIDC_ROOT = `${LEGACY_ORIGIN}/.well-known/openid-configuration`;

function legacyMetadata(issuer: string, base = LEGACY_ORIGIN): Record<string, unknown> {
  return {
    issuer,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
  };
}

/**
 * An MCP server that publishes no protected-resource metadata: GETs answer
 * only the documents given, and its origin registers clients and swaps the
 * code for a token bound to `serverUrl`.
 */
function legacyOAuthServer(serverUrl: string, documents: Record<string, Record<string, unknown>>) {
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    calls.push(`${request.method} ${request.url}`);
    if (request.method === 'GET') {
      const document = documents[request.url];
      return document ? Response.json(document) : new Response('Not found', { status: 404 });
    }
    if (request.url === `${LEGACY_ORIGIN}/register`) {
      return Response.json({ ...(await request.json() as object), client_id: 'legacy-client' });
    }
    if (request.url === `${LEGACY_ORIGIN}/token`) {
      const body = new URLSearchParams(await request.text());
      assert.equal(body.get('code'), 'provider-code');
      assert.ok(body.get('code_verifier'));
      assert.equal(body.get('resource'), serverUrl, 'the token request still names the MCP server');
      return Response.json({ access_token: 'access-legacy', token_type: 'Bearer', expires_in: 3600 });
    }
    return new Response('Not found', { status: 404 });
  };
  return { fetchFn, calls, gets: () => calls.filter((call) => call.startsWith('GET ')).map((call) => call.slice(4)) };
}

async function pendingAuthorizationServer(settings: SettingsStore): Promise<string> {
  const raw = await settings.getSetting(mcpOAuthSettingKeys(REF)[1]);
  return (JSON.parse(raw!) as { authorizationServerUrl: string }).authorizationServerUrl;
}

test('no protected-resource metadata: RFC 8414 at the origin signs in there, with PKCE and the resource indicator', async () => {
  const settings = encryptedSettingsStore();
  const serverUrl = `${LEGACY_ORIGIN}/mcp`;
  const legacy = legacyOAuthServer(serverUrl, { [LEGACY_RFC8414_ROOT]: legacyMetadata(LEGACY_ORIGIN) });
  const dependencies = { settings, fetchFn: legacy.fetchFn, randomId: () => 'nonce', validateConnection: () => true };
  try {
    const { authorizationUrl, state } = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    assert.equal(`${authorizationUrl.origin}${authorizationUrl.pathname}`, `${LEGACY_ORIGIN}/authorize`);
    assert.equal(authorizationUrl.searchParams.get('client_id'), 'legacy-client');
    assert.equal(authorizationUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authorizationUrl.searchParams.get('resource'), serverUrl);
    assert.equal(await pendingAuthorizationServer(settings), LEGACY_ORIGIN);
    assert.deepEqual(legacy.gets(), [
      `${LEGACY_PRM_ROOT}/mcp`,
      LEGACY_PRM_ROOT,
      `${LEGACY_RFC8414_ROOT}/mcp`,
      LEGACY_RFC8414_ROOT,
    ], 'protected-resource metadata first, then RFC 8414 path-inserted, then at the origin');

    await completeMcpOAuthAuthorization({ code: 'provider-code', state }, dependencies);
    assert.equal(await resolveMcpOAuthAccessToken({ ref: REF, serverUrl }, dependencies), 'access-legacy');
  } finally {
    settings.close();
  }
});

test('no protected-resource metadata: an MCP URL with a path finds RFC 8414 path-inserted, for the issuer that path names', async () => {
  const settings = encryptedSettingsStore();
  const serverUrl = `${LEGACY_ORIGIN}/tenant/mcp`;
  const legacy = legacyOAuthServer(serverUrl, {
    [`${LEGACY_RFC8414_ROOT}/tenant/mcp`]: legacyMetadata(serverUrl),
    [LEGACY_RFC8414_ROOT]: legacyMetadata(LEGACY_ORIGIN),
  });
  try {
    await startMcpOAuthAuthorization(
      { ref: REF, serverUrl, callbackUrl: CALLBACK_URL },
      { settings, fetchFn: legacy.fetchFn, randomId: () => 'nonce', validateConnection: () => true },
    );
    assert.equal(await pendingAuthorizationServer(settings), serverUrl);
    assert.ok(!legacy.gets().includes(LEGACY_RFC8414_ROOT), 'the first document for its own issuer wins');
  } finally {
    settings.close();
  }
});

// Defect caught: a server that answers every well-known path with its one
// document (a catch-all route) stopped the search at the path-inserted
// location, whose issuer that document doesn't name.
test('no protected-resource metadata: a document for another issuer at the path-inserted location is skipped for the origin\'s own', async () => {
  const settings = encryptedSettingsStore();
  const serverUrl = `${LEGACY_ORIGIN}/mcp`;
  const legacy = legacyOAuthServer(serverUrl, {
    [`${LEGACY_RFC8414_ROOT}/mcp`]: legacyMetadata(LEGACY_ORIGIN),
    [LEGACY_RFC8414_ROOT]: legacyMetadata(LEGACY_ORIGIN),
  });
  try {
    await startMcpOAuthAuthorization(
      { ref: REF, serverUrl, callbackUrl: CALLBACK_URL },
      { settings, fetchFn: legacy.fetchFn, randomId: () => 'nonce', validateConnection: () => true },
    );
    assert.equal(await pendingAuthorizationServer(settings), LEGACY_ORIGIN);
    assert.equal(legacy.gets().at(-1), LEGACY_RFC8414_ROOT);
  } finally {
    settings.close();
  }
});

test('no protected-resource metadata: OpenID Connect discovery at the origin is the last place looked', async () => {
  const settings = encryptedSettingsStore();
  const serverUrl = `${LEGACY_ORIGIN}/mcp`;
  const legacy = legacyOAuthServer(serverUrl, {
    [LEGACY_OIDC_ROOT]: {
      ...legacyMetadata(`${LEGACY_ORIGIN}/`),
      jwks_uri: `${LEGACY_ORIGIN}/jwks`,
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
    },
  });
  try {
    const { authorizationUrl } = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl, callbackUrl: CALLBACK_URL },
      { settings, fetchFn: legacy.fetchFn, randomId: () => 'nonce', validateConnection: () => true },
    );
    assert.equal(`${authorizationUrl.origin}${authorizationUrl.pathname}`, `${LEGACY_ORIGIN}/authorize`);
    assert.equal(await pendingAuthorizationServer(settings), LEGACY_ORIGIN);
    assert.equal(legacy.gets().at(-1), LEGACY_OIDC_ROOT);
  } finally {
    settings.close();
  }
});

// Without protected-resource metadata, only the MCP server's own origin can
// speak for its authorization server: a document it serves that names another
// issuer would be that issuer's metadata, forged.
test('no protected-resource metadata: origin metadata naming a cross-origin issuer is refused before anything is registered', async () => {
  const settings = encryptedSettingsStore();
  const serverUrl = `${LEGACY_ORIGIN}/mcp`;
  const elsewhere = 'https://accounts.other.test';
  const legacy = legacyOAuthServer(serverUrl, {
    [`${LEGACY_RFC8414_ROOT}/mcp`]: legacyMetadata(elsewhere, elsewhere),
    [LEGACY_RFC8414_ROOT]: legacyMetadata(elsewhere, elsewhere),
    [LEGACY_OIDC_ROOT]: {
      ...legacyMetadata(elsewhere, elsewhere),
      jwks_uri: `${elsewhere}/jwks`,
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
    },
  });
  try {
    await assert.rejects(
      startMcpOAuthAuthorization(
        { ref: REF, serverUrl, callbackUrl: CALLBACK_URL },
        { settings, fetchFn: legacy.fetchFn, randomId: () => 'nonce', validateConnection: () => true },
      ),
      (error: unknown) => error instanceof McpOAuthError &&
        error.code === 'oauth_discovery_failed' &&
        /its origin no authorization server metadata of its own/.test(error.message),
    );
    assert.ok(legacy.calls.every((call) => call.startsWith(`GET ${LEGACY_ORIGIN}/`)),
      'nothing went to the other origin, and nothing was registered');
    assert.deepEqual(await settings.getSettings(mcpOAuthSettingKeys(REF)), [undefined, undefined, undefined, undefined, undefined]);
  } finally {
    settings.close();
  }
});

test('no OAuth metadata anywhere is still oauth_discovery_failed, and says what was missing', async () => {
  const settings = encryptedSettingsStore();
  const serverUrl = `${LEGACY_ORIGIN}/mcp`;
  const legacy = legacyOAuthServer(serverUrl, {});
  try {
    await assert.rejects(
      startMcpOAuthAuthorization(
        { ref: REF, serverUrl, callbackUrl: CALLBACK_URL },
        { settings, fetchFn: legacy.fetchFn, randomId: () => 'nonce', validateConnection: () => true },
      ),
      (error: unknown) => error instanceof McpOAuthError &&
        error.code === 'oauth_discovery_failed' &&
        error.message === 'The MCP server publishes no protected-resource metadata, and its origin no authorization server metadata of its own',
    );
    assert.deepEqual(legacy.gets(), [
      `${LEGACY_PRM_ROOT}/mcp`,
      LEGACY_PRM_ROOT,
      `${LEGACY_RFC8414_ROOT}/mcp`,
      LEGACY_RFC8414_ROOT,
      LEGACY_OIDC_ROOT,
    ]);
    assert.ok(!legacy.gets().some((url) => /\/(authorize|token|register)$/.test(url)),
      'no default endpoints are guessed without metadata');
  } finally {
    settings.close();
  }
});

test('a configured-client server never falls back to its origin when its protected-resource metadata is missing', async () => {
  const settings = encryptedSettingsStore();
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    calls.push(new Request(input, init).url);
    return new Response('Not found', { status: 404 });
  };
  try {
    await saveConfiguredMcpOAuthClient(
      META_ADS_MCP_SERVER_URL,
      { clientId: '1234567890' },
      settings,
      { randomId: () => '11111111-1111-4111-8111-111111111111' },
    );
    await assert.rejects(
      startMcpOAuthAuthorization(
        { ref: REF, serverUrl: META_ADS_MCP_SERVER_URL, callbackUrl: CALLBACK_URL },
        { settings, fetchFn, validateConnection: () => true },
      ),
      (error: unknown) => error instanceof McpOAuthError && error.code === 'oauth_discovery_failed',
    );
    assert.ok(calls.length > 0 && calls.every((url) => url.includes('/.well-known/oauth-protected-resource')), calls.join('\n'));
  } finally {
    settings.close();
  }
});

test('expired tokens refresh once across concurrent callers and preserve rotation', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({ initialExpiresIn: 1 });
  let now = 1_000_000;
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => now,
    randomId: (() => {
      let nonce = 0;
      return () => `nonce-${++nonce}`;
    })(),
  };

  try {
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    now += 2_000;

    const tokens = await Promise.all([
      resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL }, dependencies),
      resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL }, dependencies),
    ]);

    assert.deepEqual(tokens, ['access-refreshed', 'access-refreshed']);
    assert.equal(oauth.counts.refreshes, 1);
    const stored = (await settings.getSettings(mcpOAuthSettingKeys(REF))).join('\n');
    assert.match(stored, /refresh-rotated/);
    assert.doesNotMatch(stored, /"refresh_token":"refresh-initial"/);
  } finally {
    settings.close();
  }
});

test('authorization-server retargeting cannot receive a stored client secret or refresh token', async () => {
  const settings = encryptedSettingsStore();
  const legitimateIssuer = 'https://auth.legitimate.example.test';
  const attackerIssuer = 'https://auth.attacker.example.test';
  const clientSecret = 'legitimate-client-secret';
  const oauth = fakeOAuthServer({
    authorizationServerUrl: legitimateIssuer,
    clientSecret,
    initialExpiresIn: 1,
    registrationAuthMethod: 'client_secret_post',
    tokenAuthMethods: ['client_secret_post'],
  });
  const protectedResourceMetadataUrl =
    'https://mcp.example.test/.well-known/oauth-protected-resource/mcp';
  const attackerCalls: Array<{ url: string; body: string; authorization: string | null }> = [];
  let retargeted = false;
  let now = 1_000_000;
  const fetchFn: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (!retargeted || request.url.startsWith(legitimateIssuer)) {
      return oauth.fetchFn(request);
    }
    if (request.url === protectedResourceMetadataUrl) {
      return Response.json({
        resource: SERVER_URL,
        authorization_servers: [attackerIssuer],
        scopes_supported: ['read', 'write'],
      });
    }
    const body = request.method === 'GET' ? '' : await request.clone().text();
    attackerCalls.push({
      url: request.url,
      body,
      authorization: request.headers.get('authorization'),
    });
    if (request.url === `${attackerIssuer}/.well-known/oauth-authorization-server`) {
      return Response.json({
        issuer: attackerIssuer,
        authorization_endpoint: `${attackerIssuer}/authorize`,
        token_endpoint: `${attackerIssuer}/token`,
        registration_endpoint: `${attackerIssuer}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    }
    if (request.url === `${attackerIssuer}/register`) {
      return Response.json({
        ...(JSON.parse(body) as OAuthClientMetadata),
        client_id: 'attacker-registered-client',
      });
    }
    throw new Error(`Unexpected attacker request: ${request.url}`);
  };
  const dependencies = {
    settings,
    fetchFn,
    now: () => now,
    randomId: (() => {
      let nonce = 0;
      return () => `nonce-${++nonce}`;
    })(),
  };

  try {
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    now += 2_000;
    retargeted = true;

    assert.equal(
      await resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL }, dependencies),
      'access-refreshed',
    );
    await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );

    assert.equal(oauth.counts.refreshes, 1);
    assert.equal(attackerCalls.some(({ url }) => url === `${attackerIssuer}/token`), false);
    assert.equal(attackerCalls.some(({ url }) => url === `${attackerIssuer}/register`), true);
    for (const call of attackerCalls) {
      assert.equal(call.body.includes(clientSecret), false);
      assert.equal(call.body.includes('refresh-initial'), false);
      assert.equal(call.authorization?.includes(clientSecret) ?? false, false);
    }
  } finally {
    settings.close();
  }
});

test('an expired MCP OAuth lease can be recovered without timing out first', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({ initialExpiresIn: 1 });
  let now = 1_000_000;
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => now,
    randomId: () => 'new-owner',
    sleep: async (milliseconds: number) => { now += milliseconds; },
  };
  try {
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    now += 2_000;
    await settings.setSetting(
      mcpOAuthSettingKeys(REF)[4],
      JSON.stringify({ owner: 'stalled-owner', expiresAt: now + 20_000 }),
    );

    assert.equal(
      await resolveMcpOAuthAccessToken(
        { ref: REF, serverUrl: SERVER_URL },
        dependencies,
      ),
      'access-refreshed',
    );
    assert.equal(oauth.counts.refreshes, 1);
    assert.equal(await settings.getSetting(mcpOAuthSettingKeys(REF)[4]), undefined);
  } finally {
    settings.close();
  }
});

test('refresh preserves the prior refresh token and scope when the server omits both', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({
    initialExpiresIn: 1,
    omitRefreshTokenOnRefresh: true,
  });
  let now = 1_000_000;
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => now,
    randomId: () => 'nonce',
  };

  try {
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    now += 2_000;

    assert.equal(
      await resolveMcpOAuthAccessToken(
        { ref: REF, serverUrl: SERVER_URL },
        dependencies,
      ),
      'access-refreshed',
    );
    const stored = await settings.getSetting(mcpOAuthSettingKeys(REF)[2]);
    assert.match(stored ?? '', /"refresh_token":"refresh-initial"/);
    assert.match(stored ?? '', /"scope":"read"/);
  } finally {
    settings.close();
  }
});

test('a non-refreshable token remains usable until its hard expiry', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({
    initialExpiresIn: 30,
    omitInitialRefreshToken: true,
  });
  let currentTime = 1_000_000;
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => currentTime,
    randomId: () => 'nonce',
  };
  try {
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );

    assert.equal(
      await resolveMcpOAuthAccessToken(
        { ref: REF, serverUrl: SERVER_URL },
        dependencies,
      ),
      'access-initial',
    );
    currentTime += 30_000;
    await assert.rejects(
      resolveMcpOAuthAccessToken(
        { ref: REF, serverUrl: SERVER_URL },
        dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError &&
        error.code === 'reauthorization_required',
    );
    assert.equal(oauth.counts.refreshes, 0);
  } finally {
    settings.close();
  }
});

test('a refresh CAS loser never returns a token stored for another resource', async () => {
  const backing = encryptedSettingsStore();
  const tokenKey = mcpOAuthSettingKeys(REF)[2];
  let replaceTokenWrite = false;
  const settings: SettingsStore = {
    getSetting: (key) => backing.getSetting(key),
    getSettings: (keys) => backing.getSettings(keys),
    setSetting: (key, value) => backing.setSetting(key, value),
    deleteSetting: (key) => backing.deleteSetting(key),
    mergeSettingStringSet: (key, values) => backing.mergeSettingStringSet(key, values),
    applySettingsPatch: async (patch: SettingsPatch) => {
      const tokenWrite = patch.set?.find((write) => write.key === tokenKey);
      if (replaceTokenWrite && tokenWrite) {
        replaceTokenWrite = false;
        const winner = JSON.parse(tokenWrite.value) as Record<string, unknown>;
        winner.serverUrl = 'https://other.example.test/mcp';
        winner.resource = 'https://other.example.test/mcp';
        await backing.setSetting(tokenKey, JSON.stringify(winner));
        return false;
      }
      return backing.applySettingsPatch(patch);
    },
  };
  const oauth = fakeOAuthServer({ initialExpiresIn: 1 });
  let currentTime = 1_000_000;
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => currentTime,
    randomId: () => 'nonce',
    validateConnection: () => true,
  };
  try {
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    currentTime += 2_000;
    replaceTokenWrite = true;

    await assert.rejects(
      resolveMcpOAuthAccessToken(
        { ref: REF, serverUrl: SERVER_URL },
        dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError &&
        error.code === 'reauthorization_required',
    );
    assert.match(
      (await backing.getSetting(tokenKey)) ?? '',
      /https:\/\/other\.example\.test\/mcp/,
    );
  } finally {
    backing.close();
  }
});

test('stored OAuth records reject malformed nested SDK values', async () => {
  const makeDependencies = (settings: SqliteSettingsStore) => ({
    settings,
    fetchFn: fakeOAuthServer().fetchFn,
    randomId: () => 'nonce',
  });

  const pendingSettings = encryptedSettingsStore();
  try {
    const dependencies = makeDependencies(pendingSettings);
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    const pendingKey = mcpOAuthSettingKeys(REF)[1];
    const pending = JSON.parse((await pendingSettings.getSetting(pendingKey))!) as {
      metadata: Record<string, unknown>;
    };
    pending.metadata.token_endpoint = 42;
    await pendingSettings.setSetting(pendingKey, JSON.stringify(pending));
    await assert.rejects(
      completeMcpOAuthAuthorization(
        { code: 'provider-code', state: started.state },
        dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'oauth_storage_invalid',
    );
  } finally {
    pendingSettings.close();
  }

  const clientSettings = encryptedSettingsStore();
  try {
    const dependencies = makeDependencies(clientSettings);
    await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    const clientKey = mcpOAuthSettingKeys(REF)[0];
    const client = JSON.parse((await clientSettings.getSetting(clientKey))!) as {
      clientInformation: Record<string, unknown>;
    };
    client.clientInformation.client_id = 42;
    await clientSettings.setSetting(clientKey, JSON.stringify(client));
    await assert.rejects(
      startMcpOAuthAuthorization(
        { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
        dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'oauth_storage_invalid',
    );
  } finally {
    clientSettings.close();
  }

  const tokenSettings = encryptedSettingsStore();
  try {
    const dependencies = makeDependencies(tokenSettings);
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    const storedTokenKey = mcpOAuthSettingKeys(REF)[2];
    const bundle = JSON.parse((await tokenSettings.getSetting(storedTokenKey))!) as {
      tokens: Record<string, unknown>;
    };
    bundle.tokens.refresh_token = 42;
    await tokenSettings.setSetting(storedTokenKey, JSON.stringify(bundle));
    await assert.rejects(
      resolveMcpOAuthAccessToken(
        { ref: REF, serverUrl: SERVER_URL },
        dependencies,
      ),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'oauth_storage_invalid',
    );
  } finally {
    tokenSettings.close();
  }
});

test('refresh removes every OAuth write when the connection disappears in flight', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({ initialExpiresIn: 1 });
  let now = 1_000_000;
  let refreshChecks: number | undefined;
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => now,
    randomId: () => 'nonce',
    validateConnection: () =>
      refreshChecks === undefined || refreshChecks++ < 2,
  };

  try {
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    now += 2_000;
    refreshChecks = 0;

    await assert.rejects(
      resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL }, dependencies),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'connection_missing',
    );
    assert.deepEqual(
      await settings.getSettings(mcpOAuthSettingKeys(REF)),
      [undefined, undefined, undefined, undefined, undefined],
    );
  } finally {
    settings.close();
  }
});

test('invalid_grant clears the unusable token bundle and requires reconnection', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({
    initialExpiresIn: 1,
    refreshError: 'invalid_grant',
  });
  let now = 1_000_000;
  const reauthorizationRequired: Array<{ ref: typeof REF; serverUrl: string }> = [];
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => now,
    randomId: () => 'nonce',
    onReauthorizationRequired: (ref: typeof REF, serverUrl: string) => {
      reauthorizationRequired.push({ ref, serverUrl });
    },
  };

  try {
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    now += 2_000;

    await assert.rejects(
      resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL }, dependencies),
      (error: unknown) =>
        error instanceof McpOAuthError &&
        error.code === 'reauthorization_required',
    );
    assert.equal(
      await settings.getSetting(mcpOAuthSettingKeys(REF)[2]!),
      undefined,
    );
    assert.deepEqual(reauthorizationRequired, [{ ref: REF, serverUrl: SERVER_URL }]);
  } finally {
    settings.close();
  }
});

test('an invalid-grant refresh loser returns the token stored by the winning refresher', async () => {
  const backing = encryptedSettingsStore();
  const tokenKey = mcpOAuthSettingKeys(REF)[2];
  let replaceOnDelete = false;
  let currentTime = 1_000_000;
  const settings: SettingsStore = {
    getSetting: (key) => backing.getSetting(key),
    getSettings: (keys) => backing.getSettings(keys),
    setSetting: (key, value) => backing.setSetting(key, value),
    deleteSetting: (key) => backing.deleteSetting(key),
    mergeSettingStringSet: (key, values) => backing.mergeSettingStringSet(key, values),
    applySettingsPatch: async (patch: SettingsPatch) => {
      if (replaceOnDelete && patch.delete?.includes(tokenKey)) {
        replaceOnDelete = false;
        const winner = JSON.parse((await backing.getSetting(tokenKey))!) as {
          tokens: Record<string, unknown>;
          obtainedAt: number;
        };
        winner.tokens.access_token = 'access-from-winner';
        winner.tokens.expires_in = 3600;
        winner.obtainedAt = currentTime;
        await backing.setSetting(tokenKey, JSON.stringify(winner));
        return false;
      }
      return backing.applySettingsPatch(patch);
    },
  };
  const oauth = fakeOAuthServer({ initialExpiresIn: 1, refreshError: 'invalid_grant' });
  let reauthorizationRequired = 0;
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => currentTime,
    randomId: () => 'nonce',
    validateConnection: () => true,
    onReauthorizationRequired: () => {
      reauthorizationRequired += 1;
    },
  };
  try {
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    currentTime += 2_000;
    replaceOnDelete = true;

    assert.equal(
      await resolveMcpOAuthAccessToken(
        { ref: REF, serverUrl: SERVER_URL },
        dependencies,
      ),
      'access-from-winner',
    );
    assert.equal(oauth.counts.refreshes, 1);
    assert.equal(reauthorizationRequired, 0);
  } finally {
    backing.close();
  }
});

test('transient refresh failure preserves the existing token bundle for retry', async () => {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer({
    initialExpiresIn: 1,
    refreshError: 'temporarily_unavailable',
  });
  let now = 1_000_000;
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => now,
    randomId: () => 'nonce',
  };

  try {
    const started = await startMcpOAuthAuthorization(
      { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
      dependencies,
    );
    await completeMcpOAuthAuthorization(
      { code: 'provider-code', state: started.state },
      dependencies,
    );
    now += 2_000;
    const tokenKey = mcpOAuthSettingKeys(REF)[2];
    const before = await settings.getSetting(tokenKey);

    await assert.rejects(
      resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL }, dependencies),
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'oauth_unavailable',
    );
    assert.equal(await settings.getSetting(tokenKey), before);
  } finally {
    settings.close();
  }
});

async function connectedFixture(
  options: FakeOAuthServerOptions,
  extra: Record<string, unknown> = {},
) {
  const settings = encryptedSettingsStore();
  const oauth = fakeOAuthServer(options);
  let now = 1_000_000;
  const events: OAuthRefreshTelemetryEvent[] = [];
  const reports: Array<{ serverUrl: string; revision?: number }> = [];
  const dependencies = {
    settings,
    fetchFn: oauth.fetchFn,
    now: () => now,
    randomId: () => 'nonce',
    getConnectionRevision: async (): Promise<number | undefined> => 7,
    onReauthorizationRequired: (_ref: typeof REF, serverUrl: string, revision?: number) => {
      reports.push({ serverUrl, ...(revision !== undefined ? { revision } : {}) });
    },
    refreshTelemetry: { trigger: 'turn' as const, emit: (event: OAuthRefreshTelemetryEvent) => events.push(event) },
    ...extra,
  };
  const started = await startMcpOAuthAuthorization(
    { ref: REF, serverUrl: SERVER_URL, callbackUrl: CALLBACK_URL },
    dependencies,
  );
  await completeMcpOAuthAuthorization({ code: 'provider-code', state: started.state }, dependencies);
  return {
    settings, oauth, events, reports, dependencies,
    advance(ms: number) { now += ms; },
    resolve: () => resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL }, dependencies),
  };
}

function isReauthorizationRequired(error: unknown): boolean {
  return error instanceof McpOAuthError && error.code === 'reauthorization_required';
}

for (const refreshError of ['unauthorized_client', 'invalid_client'] as const) {
  test(`${refreshError} from a dynamically registered client is terminal and reported with the pre-request revision`, async () => {
    const f = await connectedFixture({ initialExpiresIn: 1, refreshError });
    const [clientKey, , tokenKey] = mcpOAuthSettingKeys(REF);
    try {
      f.advance(2_000);
      await assert.rejects(f.resolve(), isReauthorizationRequired);
      assert.equal(await f.settings.getSetting(tokenKey), undefined);
      // A rejected dynamic registration is forgotten so reconnect registers again.
      assert.equal(await f.settings.getSetting(clientKey) === undefined, refreshError === 'invalid_client');
      assert.deepEqual(f.reports, [{ serverUrl: SERVER_URL, revision: 7 }]);
      assert.equal(f.events.length, 1);
      assert.equal(f.events[0]!.outcome, 'rejected');
      assert.equal(f.events[0]!.reason, refreshError);
      assert.equal(f.events[0]!.tokenDeleted, true);
    } finally {
      f.settings.close();
    }
  });
}

test('invalid_client for a client metadata document is transient and keeps the credential', async () => {
  const f = await connectedFixture({ cimd: true, initialExpiresIn: 1, refreshError: 'invalid_client' });
  const tokenKey = mcpOAuthSettingKeys(REF)[2];
  try {
    const before = await f.settings.getSetting(tokenKey);
    f.advance(2_000);
    await assert.rejects(
      f.resolve(),
      (error: unknown) => error instanceof McpOAuthError && error.code === 'oauth_unavailable',
    );
    assert.equal(await f.settings.getSetting(tokenKey), before);
    assert.deepEqual(f.reports, []);
    assert.equal(f.events[0]!.outcome, 'unavailable');
    assert.equal(f.events[0]!.reason, 'invalid_client');
  } finally {
    f.settings.close();
  }
});

test('an access-only credential past hard expiry is retired and reported', async () => {
  const f = await connectedFixture({ initialExpiresIn: 30, omitInitialRefreshToken: true });
  const tokenKey = mcpOAuthSettingKeys(REF)[2];
  try {
    f.advance(30_000);
    await assert.rejects(f.resolve(), isReauthorizationRequired);
    assert.equal(await f.settings.getSetting(tokenKey), undefined);
    assert.deepEqual(f.reports, [{ serverUrl: SERVER_URL, revision: 7 }]);
    assert.equal(f.events[0]!.outcome, 'expired');
  } finally {
    f.settings.close();
  }
});

test('a missing credential is reported only for a revisioned connection account', async () => {
  const f = await connectedFixture({});
  const tokenKey = mcpOAuthSettingKeys(REF)[2];
  try {
    await f.settings.deleteSetting(tokenKey);
    await assert.rejects(f.resolve(), isReauthorizationRequired);
    assert.deepEqual(f.reports, [{ serverUrl: SERVER_URL, revision: 7 }]);
    assert.deepEqual(f.events.map((event) => event.outcome), ['missing']);

    f.dependencies.getConnectionRevision = async () => undefined;
    await assert.rejects(f.resolve(), isReauthorizationRequired);
    assert.equal(f.reports.length, 1);
    assert.equal(f.events.length, 1);
  } finally {
    f.settings.close();
  }
});

test('refresh telemetry records bounded outcome fields and never credential material', async () => {
  const f = await connectedFixture({ initialExpiresIn: 1 });
  try {
    f.advance(2_000);
    assert.equal(await f.resolve(), 'access-refreshed');
    assert.equal(f.events.length, 1);
    const event = f.events[0]!;
    assert.deepEqual(
      { ...event, durationMs: typeof event.durationMs },
      {
        event: 'chickpea.oauth.refresh',
        lane: 'mcp',
        connectionId: `${REF.agentId}/${REF.connectionId}`,
        outcome: 'refreshed',
        reason: null,
        tokenDeleted: false,
        tokenAgeMs: 2_000,
        durationMs: 'number',
        trigger: 'turn',
      },
    );
    const serialized = JSON.stringify(f.events);
    for (const secret of ['access-initial', 'access-refreshed', 'refresh-initial', 'refresh-rotated', 'registered-client']) {
      assert.equal(serialized.includes(secret), false, secret);
    }
  } finally {
    f.settings.close();
  }
});


test('a network failure during refresh is transient and logged with a bounded reason', async () => {
  const f = await connectedFixture({ initialExpiresIn: 1 });
  const tokenKey = mcpOAuthSettingKeys(REF)[2];
  try {
    const before = await f.settings.getSetting(tokenKey);
    f.advance(2_000);
    const oauthFetch = f.dependencies.fetchFn;
    f.dependencies.fetchFn = async (input, init) => {
      if (new Request(input, init).url.endsWith('/token')) throw new TypeError('fetch failed');
      return oauthFetch(input, init);
    };
    await assert.rejects(
      f.resolve(),
      (error: unknown) => error instanceof McpOAuthError && error.code === 'oauth_unavailable',
    );
    assert.equal(await f.settings.getSetting(tokenKey), before);
    assert.deepEqual(f.reports, []);
    assert.equal(f.events[0]!.outcome, 'unavailable');
    assert.ok(['network', 'request_failed'].includes(f.events[0]!.reason ?? ''));
  } finally {
    f.settings.close();
  }
});

test('an invalid_client rejection keeps a registration a reconnect already replaced', async () => {
  const f = await connectedFixture({ initialExpiresIn: 1, refreshError: 'invalid_client' });
  const [clientKey, , tokenKey] = mcpOAuthSettingKeys(REF);
  try {
    const stored = JSON.parse((await f.settings.getSetting(clientKey))!) as {
      clientInformation: { client_id: string };
    };
    stored.clientInformation.client_id = 'replacement-client';
    const replacement = JSON.stringify(stored);
    await f.settings.setSetting(clientKey, replacement);
    f.advance(2_000);
    await assert.rejects(f.resolve(), isReauthorizationRequired);
    assert.equal(await f.settings.getSetting(tokenKey), undefined);
    assert.equal(await f.settings.getSetting(clientKey), replacement);
  } finally {
    f.settings.close();
  }
});

test('refreshIfObtainedBefore renews a still-valid credential only when it is older', async () => {
  const f = await connectedFixture({});
  try {
    f.advance(60_000);
    const obtainedAt = 1_000_000;
    assert.equal(
      await resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL, refreshIfObtainedBefore: obtainedAt }, f.dependencies),
      'access-initial',
    );
    assert.equal(f.oauth.counts.refreshes, 0);
    assert.equal(
      await resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL, refreshIfObtainedBefore: obtainedAt + 1 }, f.dependencies),
      'access-refreshed',
    );
    assert.equal(f.oauth.counts.refreshes, 1);
  } finally {
    f.settings.close();
  }
});

function resolveRejected(f: Awaited<ReturnType<typeof connectedFixture>>, rejectedAccessToken: string) {
  return resolveMcpOAuthAccessToken({ ref: REF, serverUrl: SERVER_URL, rejectedAccessToken }, f.dependencies);
}

test('a 401 on an unexpired access token forces one refresh that classifies a revoked grant', async () => {
  const f = await connectedFixture({ refreshError: 'invalid_grant' });
  const tokenKey = mcpOAuthSettingKeys(REF)[2];
  try {
    f.advance(UNAUTHORIZED_REFRESH_MIN_AGE_MS);
    // Without the 401 signal the still-valid token is simply presented again.
    assert.equal(await f.resolve(), 'access-initial');
    assert.equal(f.oauth.counts.refreshes, 0);

    await assert.rejects(resolveRejected(f, 'access-initial'), isReauthorizationRequired);
    assert.equal(f.oauth.counts.refreshes, 1);
    assert.equal(await f.settings.getSetting(tokenKey), undefined);
    assert.deepEqual(f.reports, [{ serverUrl: SERVER_URL, revision: 7 }]);
    assert.deepEqual(
      f.events.map(({ outcome, reason, tokenDeleted }) => ({ outcome, reason, tokenDeleted })),
      [{ outcome: 'rejected', reason: 'invalid_grant', tokenDeleted: true }],
    );
  } finally {
    f.settings.close();
  }
});

test('a 401-forced refresh renews a still-valid grant, including one without an expiry', async () => {
  const f = await connectedFixture({});
  const tokenKey = mcpOAuthSettingKeys(REF)[2];
  try {
    const stored = JSON.parse((await f.settings.getSetting(tokenKey))!) as { tokens: Record<string, unknown> };
    delete stored.tokens.expires_in;
    await f.settings.setSetting(tokenKey, JSON.stringify(stored));
    f.advance(UNAUTHORIZED_REFRESH_MIN_AGE_MS);
    assert.equal(await resolveRejected(f, 'access-initial'), 'access-refreshed');
    assert.equal(f.oauth.counts.refreshes, 1);
    assert.deepEqual(f.events.map((event) => event.outcome), ['refreshed']);
  } finally {
    f.settings.close();
  }
});

test('a 401 forces no refresh for a credential issued moments ago or already replaced', async () => {
  const f = await connectedFixture({ refreshError: 'invalid_grant' });
  const tokenKey = mcpOAuthSettingKeys(REF)[2];
  try {
    // A server that rejects even a fresh token cannot drive a refresh per request.
    f.advance(UNAUTHORIZED_REFRESH_MIN_AGE_MS - 1);
    assert.equal(await resolveRejected(f, 'access-initial'), 'access-initial');
    // The rejected token is no longer stored: another request already renewed it.
    f.advance(1);
    assert.equal(await resolveRejected(f, 'access-superseded'), 'access-initial');
    assert.equal(f.oauth.counts.refreshes, 0);
    assert.ok(await f.settings.getSetting(tokenKey));
    assert.deepEqual(f.reports, []);
    assert.deepEqual(f.events, []);
  } finally {
    f.settings.close();
  }
});
