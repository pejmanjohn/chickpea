import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';

import { normalizeContext, type Context, type Model, type SimpleStreamOptions } from '@earendil-works/pi-ai';

import {
  configureModelAccessResolver,
  configureModelRequestRecorder,
  resetModelAccessForTests,
  withModelAccess,
  type ModelAccessGrant,
} from '../src/config/model-access.ts';
import { registerBuiltinPiProvider } from '../src/config/pi-provider.ts';
import { registeredPiProvider } from '../src/config/pi-provider-registry.ts';
import { resolveActiveCatalogRoute } from '../src/model-catalog/catalog.ts';
import { registerModelCompatibilityApis } from '../src/model-compat/provider.ts';

type Provider = 'anthropic' | 'openai';

const CONTEXT: Context = {
  systemPrompt: 'Synthetic system prompt.',
  messages: [{ role: 'user', content: 'Look up record 1.', timestamp: 1 }],
  tools: [{
    name: 'lookup',
    description: 'Look up one synthetic record.',
    parameters: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] },
  }],
};

function sse(event: Record<string, unknown>): string {
  return `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
}

const ANSWERS: Readonly<Record<Provider, string>> = {
  anthropic: [
    sse({
      type: 'message_start',
      message: { id: 'msg_compat', type: 'message', role: 'assistant', model: 'm', content: [], usage: { input_tokens: 4, output_tokens: 1 } },
    }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } }),
    sse({ type: 'content_block_stop', index: 0 }),
    sse({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } }),
    sse({ type: 'message_stop' }),
  ].join(''),
  openai: readFileSync(new URL('./fixtures/usage/provider-modes/openai-gpt-5.6-luna-default.sse', import.meta.url), 'utf8'),
};

interface Sent {
  readonly betas: readonly string[];
  readonly body: Record<string, any>;
}

/** One customer-funded step through Chickpea's provider proxy, with the HTTP request as pi-ai sent it. */
async function sendStep(
  t: TestContext,
  provider: Provider,
  modelId: string,
  options: Pick<SimpleStreamOptions, 'reasoning' | 'sessionId'>,
  context: (model: Model<string>) => Context = () => CONTEXT,
): Promise<Sent> {
  resetModelAccessForTests();
  t.after(resetModelAccessForTests);
  registerBuiltinPiProvider(provider);
  configureModelAccessResolver({ resolve: async () => ({ apiKey: 'sk-pi-request-compat-test' }) });
  configureModelRequestRecorder(async () => undefined);
  const route = resolveActiveCatalogRoute(`${provider}/${modelId}`, provider === 'openai' ? 'openai_api_key' : 'anthropic_api_key');
  assert.ok(route);
  const registered = registeredPiProvider(route.modelSpecifier.split('/')[0]!);
  const model = registered?.getModels().find((candidate) => candidate.id === modelId);
  assert.ok(registered && model, `${provider} lists ${modelId}`);
  let sent: Sent | undefined;
  const network: typeof fetch = async (_input, init) => {
    const beta = new Headers(init?.headers).get('anthropic-beta');
    sent = { betas: beta ? beta.split(',').map((name) => name.trim()) : [], body: JSON.parse(String(init?.body)) };
    return new Response(ANSWERS[provider], { headers: { 'content-type': 'text/event-stream' } });
  };
  const grant: ModelAccessGrant = {
    installationId: 'inst_pi_compat', providerId: provider, runId: 'run_pi_compat', fundingSource: 'customer',
    credentialRefId: `cred_${provider}`, credentialVersion: 1,
  };
  await withModelAccess(grant, {}, 'reply', () =>
    registered.streamSimple(model, normalizeContext(context(model)), { fetch: network, maxRetries: 0, ...options }).result());
  assert.ok(sent, `pi-ai sent the ${provider} request`);
  return sent;
}

// Defect caught: Pi's message threads left on, so a step with a session id,
// which Flue sets on every step, opens a server-side thread, and the next
// step sends only its new messages.
test('an Anthropic step with a session id opens no message thread', async (t) => {
  const sent = await sendStep(t, 'anthropic', 'claude-opus-5-5', { sessionId: 'agent_thread' });
  assert.equal('thread' in sent.body, false);
  assert.equal(sent.betas.some((beta) => beta.startsWith('message-threads-')), false);
});

// Defect caught: Pi's mid-conversation effort left on, so a GPT-6 step keeps
// `reasoning.effort` at medium and sends its level in a `configuration_update`
// item, which OpenAI applied only in part when measured.
test('a GPT-6 step sends its effort as reasoning.effort, with no configuration_update item', async (t) => {
  for (const reasoning of ['low', 'high'] as const) {
    const { body } = await sendStep(t, 'openai', 'gpt-6.1-sol', { reasoning, sessionId: 'agent_thread' });
    assert.equal(body.reasoning?.effort, reasoning);
    assert.equal((body.input as Array<{ type?: string }>).some((item) => item.type === 'configuration_update'), false);
  }
});

function toolHistory(model: Model<string>, preferStrict = false): Context {
  const lookup = CONTEXT.tools![0]!;
  return {
    messages: [
      { role: 'system', content: 'Use the test directory.', toolsAdded: [lookup], timestamp: 0 },
      ...CONTEXT.messages,
      {
        role: 'assistant', model: model.id, api: model.api, provider: model.provider, timestamp: 2,
        content: [
          ...(model.id.startsWith('claude-')
            ? [{ type: 'thinking' as const, thinking: 'Check the directory.', thinkingSignature: 'synthetic-signature' }]
            : []),
          { type: 'toolCall', id: 'call_record', name: 'lookup', arguments: { id: 1 } },
        ],
        providerThinkingLevel: 'medium', stopReason: 'toolUse',
        usage: {
          input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
      {
        role: 'toolResult', toolCallId: 'call_record', toolName: 'lookup', timestamp: 3,
        content: [{ type: 'text', text: 'Record one is green.' }], isError: false,
      },
      {
        role: 'system', content: 'Use the updated directory.', timestamp: 4,
        toolsAdded: [{
          ...lookup, name: 'compare',
          ...(preferStrict ? { constrainedSampling: { type: 'json_schema' as const, strict: 'prefer' as const } } : {}),
        }],
      },
      { role: 'user', content: 'Compare with record two.', timestamp: 5 },
    ],
  };
}

for (const [provider, sibling, models] of [
  ['anthropic', 'claude-opus-5-5', ['claude-opus-5-6', 'claude-fable-5-2']],
  ['anthropic', 'claude-sonnet-5-5', ['claude-sonnet-5-6', 'claude-haiku-5-5']],
  ['openai', 'gpt-6.1-sol', ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra']],
] as const) {
  test(`API-key tool history matches ${sibling} at low and max effort`, async (t) => {
    registerModelCompatibilityApis();
    for (const reasoning of ['low', 'max'] as const) {
      const options = { reasoning, sessionId: 'agent_thread' };
      const baseline = await sendStep(t, provider, sibling, options, toolHistory);
      for (const model of models) {
        const sent = await sendStep(t, provider, model, options, toolHistory);
        const { body } = sent;
        const fable = model === 'claude-fable-5-2';
        assert.deepEqual(sent, {
          betas: fable ? ['server-side-fallback-2026-07-01', ...baseline.betas] : baseline.betas,
          body: { ...baseline.body, model, ...(fable ? { fallbacks: [{ model: 'claude-opus-5' }] } : {}) },
        }, model);
        assert.match(JSON.stringify(body), /Record one is green/);
        assert.match(JSON.stringify(body), /compare/);
        if (provider === 'anthropic') {
          assert.deepEqual(body.thinking.block_binding, { prefix_mismatch_behavior: 'drop_block' });
          assert.equal(body.thinking.type, 'adaptive');
          assert.equal(body.messages.at(-1).output_config.effort, reasoning);
          assert.match(JSON.stringify(body.messages), /tool_addition/);
          assert.doesNotMatch(JSON.stringify(body), /"strict":|"temperature":|"thread":/);
        } else {
          assert.equal(body.reasoning.effort, reasoning);
          assert.doesNotMatch(JSON.stringify(body.input), /configuration_update/);
          assert.equal(body.input[0].type, 'additional_tools');
          assert.equal(body.prompt_cache_options, undefined);
        }
      }
    }
    if (provider === 'openai') {
      for (const model of models) {
        const sent = await sendStep(t, provider, model, {}, toolHistory);
        assert.equal(sent.body.reasoning?.effort, undefined, model);
      }
    }
  });
}

test('Claude 5.6 preserves signed thinking and sends a preferred strict tool without strict enforcement', async (t) => {
  registerModelCompatibilityApis();
  const history = (model: Model<string>) => toolHistory(model, true);
  for (const family of ['opus', 'sonnet']) {
    for (const reasoning of ['low', 'max'] as const) {
      const options = { reasoning, sessionId: 'agent_thread' };
      const sibling = await sendStep(t, 'anthropic', `claude-${family}-5-5`, options, history);
      const model = `claude-${family}-5-6`;
      const sent = await sendStep(t, 'anthropic', model, options, history);
      const blocks = sibling.body.messages.flatMap((message: any) => message.content);
      const compare = blocks.find((block: any) => block.tool?.definition?.name === 'compare').tool.definition;
      assert.equal(compare.strict, true);
      assert.equal(compare.input_schema.additionalProperties, false);
      delete compare.strict;
      delete compare.input_schema.additionalProperties;
      assert.match(JSON.stringify(sent.body.messages), /"signature":"synthetic-signature"/);
      assert.deepEqual(sent, { ...sibling, body: { ...sibling.body, model } });
    }
  }
});
