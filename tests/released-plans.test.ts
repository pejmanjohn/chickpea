import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { deriveRuntimePlanInstanceId, implicitPlanForLegacyReader, parseRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { portsForBegin } from '../src/slack/legacy-turn-store.ts';
import { stageTurnInputForDispatch } from '../src/slack/stage-turn.ts';
import type { SlackFlueDispatchState } from '../src/slack/flue-dispatch.ts';
import type { TurnExecutionPorts } from '../src/slack/turn-executor.ts';
import { resolveModelRoute } from '../src/config/model-routing.ts';
import { RuntimeModelReadinessError } from '../src/config/installation-model-access.ts';
import { installation, matrix, models, scenarioName, withCompiler, type Scenario } from './fixtures/released-plans/compiler.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { releasedPlan } from './helpers/mixed-build.ts';

const fixtures: { cases: Record<string, string | number>; plans: RuntimePlanV2[] } =
  JSON.parse(readFileSync(new URL('./fixtures/released-plans/plans.json', import.meta.url), 'utf8'));

function checkReleasedPlan(example: Scenario, plan: RuntimePlanV2) {
  const index = fixtures.cases[scenarioName(example)];
  assert.ok(typeof index === 'number');
  assert.deepEqual(plan, fixtures.plans[index]);
  releasedPlan(plan);
  assert.deepEqual(parseRuntimePlanV2(plan, { legacyArtifactThread: 'none' }), plan);
}

for (const reader of ['current', 'released']) test(`every released plan survives an update field for field with a ${reader} owner`, () => withCompiler(async () => {
  let equal = 0;
  let skipped = 0;
  await matrix(async (scenario, owner) => {
    const expected = fixtures.cases[scenarioName(scenario)];
    if (reader === 'released') owner.useReleasedOwner();
    const route = ['schedule', 'practice', 'preview'].includes(scenario.surface)
      ? await resolveModelRoute(models[scenario.reply], owner.configStore, owner.env) : undefined;
    if (typeof expected === 'string') {
      await assert.rejects(owner.compile(scenario, route), error =>
        error instanceof RuntimeModelReadinessError && error.status + '/' + error.providerId === expected);
      skipped++;
      return;
    }
    const plan = await owner.compile(scenario, route);
    assert.ok(plan.modelRoute);
    const previous = await withCloudflareUserAgent(() => implicitPlanForLegacyReader(plan, owner.env));
    assert.ok(previous);
    if (scenario.surface === 'practice' || scenario.surface === 'preview') {
      const forStart = await implicitPlanForLegacyReader(plan, owner.env, owner.configStore);
      assert.deepEqual(forStart, reader === 'released' ? previous : undefined);
    }
    checkReleasedPlan(scenario, previous);
    equal++;
  });
  assert.deepEqual({ equal, skipped }, { equal: 768, skipped: 192 });
}));

const examples: Scenario[] = [];
for (const funding of ['customer', 'platform'] as const) {
  examples.push({ funding, keys: 'openai', reply: 'openai', image: true, coding: false, surface: 'channel' },
    { funding, keys: 'anthropic', reply: 'anthropic', image: false, coding: true, surface: 'channel' });
}
examples.push({ funding: 'customer', keys: 'openai', reply: 'workers', image: true, coding: false, surface: 'channel' });

for (const example of examples) for (const peer of ['owner', 'Agent']) {
  test(`${example.reply} ${example.funding}, released ${peer}`,
    () => withCompiler(async () => {
      const { env, db, compile, useReleasedOwner } = await installation(example);
      try {
        const plan = await compile(example);
        const other = example.keys === 'openai' ? 'anthropic' : 'openai';
        assert.equal(plan.toolSelections?.[other], 'implicit');
        assert.equal(plan.imageCapability?.filled, example.image);
        const instanceId = deriveRuntimePlanInstanceId(plan);
        const accepted: RuntimePlanV2[] = [];
        const accept = (value: unknown) => {
          releasedPlan(value);
          accepted.push(parseRuntimePlanV2(value));
        };
        await withCloudflareUserAgent(async () => {
          if (peer === 'owner') {
            useReleasedOwner();
            const ports = portsForBegin({ env, turnJobs: {
              freezeRuntimePlan(_id: string, runtimePlan: RuntimePlanV2) {
                accept(runtimePlan);
                return { runtimePlan, instanceId };
              },
            } } as TurnExecutionPorts, {});
            await ports.turnJobs.freezeRuntimePlan('job', plan);
          } else {
            await stageTurnInputForDispatch({
              env, state: {} as SlackFlueDispatchState, turnId: 'job', message: 'Ask',
              conversationKey: plan.conversation.continuityKey, requestedModel: plan.model,
              async stageTurnInput(input) { accept(input.runtimePlan); },
            }, { schemaVersion: 1, agentName: 'chickpea-slack-v2', instanceId, uid: 'existing',
              message: { kind: 'user', body: 'Ask' }, idempotencyKey: 'job' },
            plan, { generation: 'job' }, undefined, Date.now());
          }
        });
        assert.equal(accepted.length, 1);
        checkReleasedPlan(example, accepted[0]!);
      } finally { db.close(); }
    }));
}

test('practice admission reuses a current route read and detects an upgrade after a fallback', async () => {
  const { CfConfigStore } = await import('../src/config/cf-state-proxies.ts');
  const { answerStateReads } = await import('../src/config/turn-read-batch.ts');
  let current = false;
  let batches = 0;
  const owner = {
    configModelConnection: async (vendor: string) => ({ ok: true, value: { vendor, method: 'api_key', revision: null, usable: true } }),
    settingGetMany: async () => ({ ok: true, value: [null, null] }),
  };
  const reader = new CfConfigStore({
    ...owner,
    stateReadBatch(reads: import('../src/config/turn-reads.ts').StateRead[]) {
      batches++;
      return answerStateReads(reads, current ? owner : { ...owner, configModelConnection: undefined });
    },
  } as unknown as import('../src/config/state-rpc.ts').TagStateRpc);
  assert.equal((await reader.getLegacyModelConnections()).anthropic?.method, 'api_key');
  current = true;
  assert.deepEqual(await reader.getLegacyModelConnections(), {});
  assert.equal(batches, 2);
  await reader.getModelConnection('openai');
  assert.deepEqual(await reader.getLegacyModelConnections(), {});
  assert.equal(batches, 2);
});
