import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveRuntimePlanInstanceId, implicitPlanForLegacyReader, parseRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { portsForBegin } from '../src/slack/legacy-turn-store.ts';
import { stageTurnInputForDispatch } from '../src/slack/stage-turn.ts';
import type { SlackFlueDispatchState } from '../src/slack/flue-dispatch.ts';
import type { TurnExecutionPorts } from '../src/slack/turn-executor.ts';
import { readFileSync } from 'node:fs';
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

test('every plan accepted by the released compiler survives an update field for field', () => withCompiler(async () => {
  let equal = 0;
  let skipped = 0;
  await matrix(async (scenario, owner) => {
    const expected = fixtures.cases[scenarioName(scenario)];
    const route = scenario.surface === 'schedule'
      ? await resolveModelRoute(models[scenario.reply], owner.configStore, owner.env) : undefined;
    if (typeof expected === 'string') {
      await assert.rejects(owner.compile(scenario, false, route), error =>
        error instanceof RuntimeModelReadinessError && error.status + '/' + error.providerId === expected);
      skipped++;
      return;
    }
    const plan = await owner.compile(scenario, false, route);
    assert.ok(plan.modelRoute);
    const previous = await withCloudflareUserAgent(async () => implicitPlanForLegacyReader(plan));
    assert.ok(previous);
    checkReleasedPlan(scenario, previous);
    equal++;
  });
  assert.deepEqual({ equal, skipped }, { equal: 512, skipped: 128 });
}));

const examples: Scenario[] = [];
for (const funding of ['customer', 'platform'] as const) {
  examples.push({ funding, keys: 'openai', reply: 'openai', image: true, coding: false, surface: 'channel' },
    { funding, keys: 'anthropic', reply: 'anthropic', image: false, coding: true, surface: 'channel' });
}
examples.push({ funding: 'customer', keys: 'openai', reply: 'workers', image: true, coding: false, surface: 'channel' });

for (const example of examples) for (const peer of ['owner', 'Agent']) for (const unavailable of [false, true]) {
  test(`${example.reply} ${example.funding}, released ${peer}, ${unavailable ? 'simulate unusable implicit key' : 'stored settings'}`,
    () => withCompiler(async () => {
      const { env, db, compile, useReleasedOwner } = await installation(example);
      try {
        const plan = await compile(example, unavailable);
        const other = example.keys === 'openai' ? 'anthropic' : 'openai';
        assert.equal(plan.toolSelections?.[other], unavailable ? null : 'implicit');
        assert.equal(plan.imageCapability?.filled, example.image);
        const instanceId = deriveRuntimePlanInstanceId(plan);
        const accepted: RuntimePlanV2[] = [];
        const accept = (value: RuntimePlanV2) => {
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
