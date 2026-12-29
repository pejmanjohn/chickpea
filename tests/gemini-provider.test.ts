import assert from 'node:assert/strict';
import { test } from 'node:test';

import { normalizeContext, type Api, type Model, type ModelThinkingLevel } from '@earendil-works/pi-ai';
import { googleGenerativeAIApi } from '@earendil-works/pi-ai/api/google-generative-ai.lazy';
import { GOOGLE_MODELS } from '@earendil-works/pi-ai/providers/google.models';
import type { FlueExecutionContext, FlueExecutionOperation } from '@flue/runtime';
import { resolveModel } from '@flue/runtime/internal';

import { CHICKPEA_SLACK_AGENT_NAME } from '../src/agents/names.ts';
import { GEMINI_MODELS, OFFERED_GEMINI_MODELS, type GeminiModelId } from '../src/config/gemini-models.ts';
import {
  decorateGeminiPayloadStreams,
  GEMINI_STORE_OPT_OUT,
  withGeminiPayloadPolicy,
} from '../src/config/gemini-payload.ts';
import {
  installationModelAccessResolver,
  withStatelessModelAccess,
} from '../src/config/installation-model-access.ts';
import { configureModelAccessResolver } from '../src/config/model-access.ts';
import { resolveModelEfforts } from '../src/config/model-effort-capability.ts';
import { activeCatalogCompatibilityError } from '../src/config/model-readiness.ts';
import { registerBuiltinPiProvider } from '../src/config/pi-provider.ts';
import { invalidateProviderKeyCache } from '../src/config/provider-keys.ts';
import { validateProviderApiKey, ProviderKeyRejectedError } from '../src/config/provider-models.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { getBuiltinModel } from '../src/model-catalog/pi-builtin-models.ts';
import { hasCredentialLikeContent, redactCredentialLikeContent } from '../src/security/content-validation.ts';
import { responseMetadataInterceptor } from '../src/usage/response-metadata.ts';
import { withEnv } from './helpers/env.ts';
import { FAKE_PROVIDER_KEYS, FakeProvidersBackend } from './helpers/fake-providers.ts';

const BASE_URL = 'https://gemini.fake/v1beta';
const REVIEWED = Object.keys(GEMINI_MODELS) as GeminiModelId[];
const NEW_MODELS = ['gemini-4-neon', 'gemini-helium'] as const;

interface CapturedRequest {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

async function withGeminiWire<T>(
  run: (requests: CapturedRequest[]) => Promise<T>,
  firstParts?: object[],
): Promise<T> {
  const requests: CapturedRequest[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push({ url: request.url, headers: request.headers, body: await request.json() as Record<string, unknown> });
    const parts = requests.length === 1 && firstParts ? firstParts : [{ text: 'ok' }];
    const chunk = {
      candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, thoughtsTokenCount: 2, totalTokenCount: 6 },
    };
    return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  try {
    return await run(requests);
  } finally {
    globalThis.fetch = previous;
  }
}

function context() {
  return normalizeContext({ messages: [{ role: 'user' as const, content: 'Say ok.', timestamp: 1 }] });
}

function wireThinking(request: CapturedRequest | undefined): Record<string, unknown> | undefined {
  const generationConfig = request?.body.generationConfig as Record<string, unknown> | undefined;
  return generationConfig?.thinkingConfig as Record<string, unknown> | undefined;
}

async function sentThinking(modelId: keyof typeof GEMINI_MODELS, reasoning: ModelThinkingLevel | undefined) {
  const model = { ...GEMINI_MODELS[modelId], baseUrl: BASE_URL } as Model<Api>;
  const streams = decorateGeminiPayloadStreams(googleGenerativeAIApi());
  return withGeminiWire(async (requests) => {
    const result = await streams.streamSimple(model, context(), {
      apiKey: 'synthetic-gemini-key',
      maxRetries: 0,
      ...(reasoning && reasoning !== 'off' ? { reasoning } : {}),
    }).result();
    assert.equal(result.stopReason, 'stop', result.errorMessage ?? 'the stream ended without stopping');
    assert.equal(requests.length, 1);
    return { thinking: wireThinking(requests[0]), url: requests[0]!.url, body: requests[0]!.body };
  });
}

test('Gemini Carbon streams with a level, the synchronous output limit and implicit caching only', async () => {
  for (const effort of ['low', 'medium', 'high'] as const) {
    const { url, body, thinking } = await sentThinking('gemini-4-carbon', effort);
    assert.equal(url, `${BASE_URL}/models/gemini-4-carbon:streamGenerateContent?alt=sse`);
    assert.equal(thinking?.thinkingLevel, effort.toUpperCase());
    assert.equal(thinking?.thinkingBudget, undefined);
    assert.equal(body.cachedContent, undefined);
    const config = body.generationConfig as Record<string, unknown>;
    assert.equal(config.maxOutputTokens, 65_536);
    for (const field of ['temperature', 'topP', 'topK']) assert.equal(config[field], undefined);
  }
});

test('Neon and Helium send every supported level, including XHIGH and Helium MINIMAL', async () => {
  for (const id of NEW_MODELS) {
    const model = GEMINI_MODELS[id];
    assert.equal(model.contextWindow, 1_048_576);
    assert.deepEqual(model.input, ['text', 'image']);
    assert.deepEqual(model.cost, id === 'gemini-4-neon'
      ? { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 }
      : { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 });
    for (const effort of [undefined, 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
      const { thinking } = await sentThinking(id, effort);
      const minimum = id === 'gemini-helium' ? 'MINIMAL' : 'LOW';
      const expected = !effort || effort === 'minimal' ? minimum : effort === 'max' ? 'XHIGH' : effort.toUpperCase();
      assert.equal(thinking?.thinkingLevel, expected, `${id} at ${effort}`);
      assert.equal(thinking?.thinkingBudget, undefined);
    }
  }
});

async function toolConversation(id: GeminiModelId, reasoning: 'low' | 'high' | 'xhigh') {
  const model = { ...GEMINI_MODELS[id], baseUrl: BASE_URL };
  const streams = decorateGeminiPayloadStreams(googleGenerativeAIApi());
  const history = normalizeContext({
    tools: [{
      name: 'lookup', description: 'Look up a file',
      parameters: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] },
      constrainedSampling: { type: 'json_schema', strict: 'require' },
    }],
    messages: [{ role: 'user', content: 'Read the chart.', timestamp: 1 }],
  });
  const call = { id: 'call_7', name: 'lookup', args: { file: 'chart' } };
  const thoughtSignature = 'c2lnbmF0dXJl';
  const image = { mimeType: 'image/png', data: 'YWJj' };
  return withGeminiWire(async requests => {
    const turn = async () => {
      const stream = streams.streamSimple(model, history, {
        apiKey: 'synthetic-gemini-key', maxRetries: 0, reasoning,
        onPayload: (payload, observed) => {
          assert.equal(observed.id, id);
          assert.equal((payload as { model: string }).model, id);
        },
        onProviderStreamEvent: (_, observed) => { assert.equal(observed.id, id); },
      });
      for await (const event of stream) {
        if ('partial' in event) assert.equal(event.partial.model, id);
      }
      const result = await stream.result();
      assert.equal(result.model, id);
      assert.equal(result.usage.output, 3, result.errorMessage ?? 'output includes thinking tokens');
      return result;
    };
    const assistant = await turn();
    assert.equal(assistant.stopReason, 'toolUse');
    history.messages.push(assistant, {
      role: 'toolResult', toolCallId: call.id, toolName: call.name, isError: false, timestamp: 2,
      content: [{ type: 'text', text: 'Chart' }, { type: 'image', ...image }],
    });
    assert.equal((await turn()).stopReason, 'stop');
    assert.equal(assistant.model, id, 'replay leaves the transcript intact');
    assert.equal(requests.length, 2);
    for (const { url, body } of requests) {
      assert.equal(url, `${BASE_URL}/models/${id}:streamGenerateContent?alt=sse`);
      assert.equal(body.store, false);
      assert.equal(body.cachedContent, undefined);
      assert.deepEqual(body.generationConfig, {
        maxOutputTokens: 65_536, thinkingConfig: { includeThoughts: true, thinkingLevel: reasoning.toUpperCase() },
      });
      assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: 'VALIDATED' } });
    }
    assert.deepEqual(requests[1]!.body.contents, [
      { role: 'user', parts: [{ text: 'Read the chart.' }] },
      { role: 'model', parts: [{ functionCall: call, thoughtSignature }] },
      { role: 'user', parts: [{ functionResponse: {
        name: call.name, id: call.id, response: { output: 'Chart' }, parts: [{ inlineData: image }],
      } }] },
    ]);
    return requests.map(({ body }) => body);
  }, [{ functionCall: call, thoughtSignature }]);
}

test('Neon and Helium match Carbon across a signed tool call and its image result', async () => {
  for (const effort of ['low', 'high'] as const) {
    const carbon = await toolConversation('gemini-4-carbon', effort);
    for (const id of NEW_MODELS) assert.deepEqual(await toolConversation(id, effort), carbon, id);
  }
  assert.deepEqual(await toolConversation('gemini-helium', 'xhigh'), await toolConversation('gemini-4-neon', 'xhigh'));
});

test('Helium retains its real model ID on a failed request', async () => {
  const model = { ...GEMINI_MODELS['gemini-helium'], baseUrl: BASE_URL };
  const streams = decorateGeminiPayloadStreams(googleGenerativeAIApi());
  await withGeminiWire(async requests => {
    const result = await streams.stream(model, context(), {
      apiKey: 'synthetic-gemini-key',
      onPayload: () => { throw new Error('stop before sending'); },
    }).result();
    assert.equal(result.stopReason, 'error');
    assert.equal(result.model, model.id);
    assert.equal(requests.length, 0);
  });
});

test('Gemini 4 Argon sends the requested thinking level and never a token budget', async () => {
  const expected: Array<[ModelThinkingLevel | undefined, string]> = [
    ['low', 'LOW'],
    ['medium', 'MEDIUM'],
    ['high', 'HIGH'],
    ['xhigh', 'HIGH'],
    ['off', 'LOW'],
    [undefined, 'LOW'],
  ];
  for (const [effort, level] of expected) {
    const { thinking } = await sentThinking('gemini-4-argon', effort);
    assert.equal(thinking?.thinkingLevel, level, `effort ${effort ?? 'none'}`);
    assert.equal(thinking?.thinkingBudget, undefined, `effort ${effort ?? 'none'} sends no budget`);
  }
  const { thinking } = await sentThinking('gemini-4-argon', 'high');
  assert.equal(thinking?.includeThoughts, true, 'thought summaries stay on');
});

test('versioned Gemini models reach Google exactly as Pi builds them, plus the request-log opt-out', async () => {
  const streams = googleGenerativeAIApi();
  for (const modelId of REVIEWED) {
    if (modelId === 'gemini-helium') continue;
    for (const effort of ['low', 'high', undefined] as const) {
      const model = { ...GEMINI_MODELS[modelId], baseUrl: BASE_URL } as Model<Api>;
      const plain = await withGeminiWire(async (requests) => {
        await streams.streamSimple(model, context(), { apiKey: 'k', maxRetries: 0, ...(effort ? { reasoning: effort } : {}) }).result();
        return requests[0]!.body;
      });
      const { body } = await sentThinking(modelId, effort);
      const { store, ...rest } = body;
      assert.equal(store, false, 'the request-log opt-out is the only addition');
      assert.deepEqual(rest, plain, `${modelId} at ${effort ?? 'no effort'}`);
      assert.equal(wireThinking({ body } as CapturedRequest)?.thinkingBudget, undefined);
    }
  }
});

test('the request-log opt-out ships on and reaches Google as a top-level store: false', async () => {
  assert.equal(GEMINI_STORE_OPT_OUT, true);
  for (const modelId of REVIEWED) {
    const { body } = await sentThinking(modelId, 'medium');
    assert.equal(body.store, false, modelId);
    assert.equal(JSON.stringify(body).match(/"store"/g)?.length, 1, `${modelId} sends store once, at the top level`);
  }

  const payload = { model: 'gemini-3.8-flash', contents: [], config: { thinkingConfig: { thinkingLevel: 'MEDIUM' } } };
  const on = withGeminiPayloadPolicy(payload, { storeOptOut: true });
  assert.deepEqual((on.config as { httpOptions?: unknown }).httpOptions, { extraBody: { store: false } });
  assert.equal(withGeminiPayloadPolicy(payload, { storeOptOut: false }), payload);
});

test('the policy composes with a caller payload hook, which runs first', async () => {
  const model = { ...GEMINI_MODELS['gemini-4-argon'], baseUrl: BASE_URL } as Model<Api>;
  const streams = decorateGeminiPayloadStreams(googleGenerativeAIApi());
  const seen = await withGeminiWire(async (requests) => {
    let hooked: Record<string, unknown> | undefined;
    await streams.streamSimple(model, context(), {
      apiKey: 'k',
      maxRetries: 0,
      reasoning: 'medium',
      onPayload: (payload) => {
        hooked = structuredClone(payload) as Record<string, unknown>;
        return { ...(payload as Record<string, unknown>), config: { ...(payload as { config: object }).config, temperature: 0.25 } };
      },
    }).result();
    return { hooked, sent: requests[0]!.body };
  });
  assert.equal((seen.hooked?.config as { httpOptions?: unknown }).httpOptions, undefined,
    'the caller sees the payload Pi built, before the opt-out');
  assert.equal((seen.sent.generationConfig as { temperature: number }).temperature, 0.25);
  assert.equal(seen.sent.store, false);
  assert.equal(wireThinking({ body: seen.sent } as CapturedRequest)?.thinkingLevel, 'MEDIUM');
});

test('Carbon has its own metadata and the earlier Gemini entries keep theirs', () => {
  const carbon = GEMINI_MODELS['gemini-4-carbon'];
  assert.equal(carbon.name, 'Gemini Carbon');
  assert.equal(carbon.contextWindow, 1_048_576);
  assert.deepEqual(carbon.input, ['text', 'image']);
  assert.deepEqual(carbon.cost, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 });
  assert.equal(GEMINI_MODELS['gemini-4-argon'], GOOGLE_MODELS['gemini-4-argon']);
  assert.equal(GEMINI_MODELS['gemini-3.8-flash'], GOOGLE_MODELS['gemini-3.8-flash']);
  assert.deepEqual({ ...GEMINI_MODELS['gemini-3.5-flash-lite'], name: GOOGLE_MODELS['gemini-3.5-flash-lite'].name },
    GOOGLE_MODELS['gemini-3.5-flash-lite']);
});

test('the Google provider registers only the reviewed Gemini models, with their names', () => {
  registerBuiltinPiProvider('google');
  assert.deepEqual(Object.keys(OFFERED_GEMINI_MODELS), [
    'gemini-4-carbon', ...NEW_MODELS, 'gemini-3.8-flash', 'gemini-3.5-flash-lite',
  ]);
  assert.deepEqual(REVIEWED, [...Object.keys(OFFERED_GEMINI_MODELS), 'gemini-4-argon']);
  for (const id of REVIEWED) {
    const model = resolveModel(`google/${id}`);
    assert.equal(model.api, 'google-generative-ai');
    assert.equal(model.provider, 'google');
    assert.equal(getBuiltinModel('google', id)?.id, id);
  }
  assert.equal(resolveModel('google/gemini-3.5-flash-lite').name, 'Gemini 3.5 Flash-Lite');
  for (const id of ['gemini-2.5-flash', 'gemini-flash-latest', 'gemma-4-31b-it', 'gemini-3.6-flash']) {
    assert.throws(() => resolveModel(`google/${id}`), Error, `${id} is not offered`);
    assert.equal(getBuiltinModel('google', id), undefined);
  }
});

test('only Neon and Helium add xhigh to the offered Gemini efforts', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  try {
    for (const id of REVIEWED) {
      const efforts = ['low', 'medium', 'high'];
      if (id === 'gemini-4-neon' || id === 'gemini-helium') efforts.push('xhigh');
      assert.deepEqual(await resolveModelEfforts(`google/${id}`, { settings }), efforts, id);
    }
    assert.deepEqual(await resolveModelEfforts('google/gemini-2.5-flash', { settings }), []);
  } finally {
    settings.close();
  }
});

test('a Gemini model outside the reviewed set is refused by name', async () => {
  const settings = new SqliteSettingsStore(':memory:');
  try {
    for (const id of REVIEWED) {
      assert.equal(await activeCatalogCompatibilityError(`google/${id}`, 'api_key', settings), undefined, id);
    }
    assert.equal(
      await activeCatalogCompatibilityError('google/gemini-2.5-pro', 'api_key', settings),
      'Chickpea does not offer this Gemini model. Choose Gemini Carbon, Gemini Neon, Gemini Helium, Gemini 3.8 Flash, or Gemini 3.5 Flash-Lite.',
    );
  } finally {
    settings.close();
  }
});

test('Gemini key validation sends the key in a header, never the URL, and lists the reviewed models', async () => {
  const fake = new FakeProvidersBackend();
  const previous = globalThis.fetch;
  globalThis.fetch = fake.asFetch();
  try {
    await withEnv({ GEMINI_API_URL: BASE_URL }, async () => {
      const models = await validateProviderApiKey('google', FAKE_PROVIDER_KEYS.google);
      assert.deepEqual(models, Object.values(OFFERED_GEMINI_MODELS).map(({ id, name, contextWindow }) =>
        ({ id, display_name: name, context_length: contextWindow })));
      const [call] = fake.callsFor('/v1beta/models');
      assert.equal(call?.method, 'GET');
      assert.equal(call?.url, `${BASE_URL}/models`);
      assert.equal(call?.headers['x-goog-api-key'], FAKE_PROVIDER_KEYS.google);

      await assert.rejects(validateProviderApiKey('google', 'AIza-not-a-key'), (error: unknown) =>
        error instanceof ProviderKeyRejectedError && error.provider === 'google' && error.status === 400 &&
        error.detail === 'API key not valid. Please pass a valid API key.');
      assert.ok(fake.calls.every((sent) => !sent.url.includes('AIza') && !sent.url.includes(FAKE_PROVIDER_KEYS.google)));
    });
  } finally {
    globalThis.fetch = previous;
  }
});

test('a Slack Agent\'s reply reaches Google, though pi-ai\'s Gemini adapter refuses the fetch that times other providers', async () => {
  await withEnv({ GEMINI_API_KEY: FAKE_PROVIDER_KEYS.google, GEMINI_BASE_URL: BASE_URL }, async () => {
    invalidateProviderKeyCache();
    configureModelAccessResolver(installationModelAccessResolver);
    registerBuiltinPiProvider('google');
    const model = resolveModel('google/gemini-3.8-flash');
    const requests = await withGeminiWire(async (sent) => {
      await responseMetadataInterceptor({ type: 'agent' } as FlueExecutionOperation, { agentName: CHICKPEA_SLACK_AGENT_NAME } as FlueExecutionContext, () =>
        withStatelessModelAccess('google/gemini-3.8-flash', { env: undefined, runId: 'gemini-reply', purpose: 'reply' }, async () => {
          const { providerStreamsForModel } = await import('../src/config/pi-provider.ts');
          const result = await providerStreamsForModel(model).streamSimple(model, context(), { maxRetries: 0 }).result();
          assert.equal(result.stopReason, 'stop', result.errorMessage ?? 'the stream ended without stopping');
        }));
      return sent;
    });
    assert.equal(requests.length, 1);
  });
  invalidateProviderKeyCache();
});

test('a turn on the registered Google provider carries the key in x-goog-api-key and its base URL path', async () => {
  const key = `AQ.Ab${'Q'.repeat(48)}`;
  await withEnv({ GEMINI_API_KEY: key, GEMINI_BASE_URL: BASE_URL }, async () => {
    invalidateProviderKeyCache();
    configureModelAccessResolver(installationModelAccessResolver);
    registerBuiltinPiProvider('google');
    for (const id of [...NEW_MODELS, 'gemini-3.8-flash']) {
      const model = resolveModel(`google/${id}`);
      const requests = await withGeminiWire(async (sent) => {
        await withStatelessModelAccess(`google/${id}`, { env: undefined, runId: 'gemini-wire', purpose: 'reply' }, async () => {
          const { providerStreamsForModel } = await import('../src/config/pi-provider.ts');
          const result = await providerStreamsForModel(model).streamSimple(model, context(), { maxRetries: 0 }).result();
          assert.equal(result.stopReason, 'stop', result.errorMessage ?? 'the stream ended without stopping');
          assert.equal(result.model, id);
        });
        return sent;
      });
      assert.equal(requests.length, 1);
      assert.equal(requests[0]!.url, `${BASE_URL}/models/${id}:streamGenerateContent?alt=sse`);
      assert.equal(requests[0]!.headers.get('x-goog-api-key'), key);
      assert.equal(requests[0]!.url.includes(key), false);
    }
  });
  invalidateProviderKeyCache();
});

test('a Google API key in text counts as a credential and is redacted', () => {
  const key = `AIza${'Sy0_-'.repeat(7)}`;
  assert.equal(key.length, 39);
  assert.equal(hasCredentialLikeContent(`key: ${key}`), true);
  assert.equal(redactCredentialLikeContent(`use ${key} now (${key})`), 'use [credential redacted] now ([credential redacted])');
  assert.equal(hasCredentialLikeContent(`AIza${'x'.repeat(34)}`), false, 'too short to be a key');
});

test('a Google auth key (AQ.) in text counts as a credential and is redacted', () => {
  // The shape AI Studio issues since 2026-05-28: `AQ.` then 50 characters, here 53 in all.
  const key = `AQ.Ab${'8RN6x_q-Z0'.repeat(4)}${'k3'.repeat(4)}`;
  assert.equal(key.length, 53);
  assert.equal(hasCredentialLikeContent(`GEMINI_API_KEY=${key}`), true);
  assert.equal(redactCredentialLikeContent(`use ${key} now (${key}).`), 'use [credential redacted] now ([credential redacted]).');
  assert.equal(hasCredentialLikeContent(`AQ.Ab${'x'.repeat(30)}`), false, 'too short to be a key');
  assert.equal(redactCredentialLikeContent(`AQ.Zz${'9'.repeat(48)}`), '[credential redacted]', 'any auth key after AQ., not only Ab');
  assert.equal(redactCredentialLikeContent(`GEMINI_API_KEY=legacy-gemini-value`), '[credential redacted]');
  assert.equal(hasCredentialLikeContent('Water quality (AQ.Ab) readings'), false);
});
