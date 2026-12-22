import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveRuntimePlanInstanceId, parseRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { portsForBegin } from '../src/slack/legacy-turn-store.ts';
import { stageTurnInputForDispatch } from '../src/slack/stage-turn.ts';
import type { SlackFlueDispatchState } from '../src/slack/flue-dispatch.ts';
import type { TurnExecutionPorts } from '../src/slack/turn-executor.ts';
import { installation, withCompiler, type Scenario } from './fixtures/released-plans/compiler.ts';
import { withCloudflareUserAgent } from './helpers/cloudflare-target.ts';
import { releasedPlan } from './helpers/mixed-build.ts';

const examples: Scenario[] = [];
for (const funding of ['customer', 'platform'] as const) {
  examples.push({ funding, keys: 'openai', reply: 'openai', image: true, coding: false, surface: 'channel' },
    { funding, keys: 'anthropic', reply: 'anthropic', image: false, coding: true, surface: 'channel' });
}
examples.push({ funding: 'customer', keys: 'openai', reply: 'workers', image: true, coding: false, surface: 'channel' });

for (const example of examples) for (const peer of ['owner', 'Agent']) for (const unavailable of [false, true]) {
  test(`${example.reply} ${example.funding}, released ${peer}, ${unavailable ? 'simulate unusable implicit key' : 'stored settings'}`,
    () => withCompiler(async () => {
      const { env, db, compile } = await installation(example);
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
        assert.equal(accepted[0]?.model, plan.model);
      } finally { db.close(); }
    }));
}
