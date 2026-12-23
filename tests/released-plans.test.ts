import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parseRuntimePlanV2, type RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { resolveModelRoute } from '../src/config/model-routing.ts';
import { RuntimeModelReadinessError } from '../src/config/installation-model-access.ts';
import { matrix, models, scenarioName, withCompiler, type Scenario } from './fixtures/released-plans/compiler.ts';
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
  const batch = reader === 'released' && process.env.RELEASED_SOURCE
    ? (await import(pathToFileURL(process.env.RELEASED_SOURCE + '/src/config/turn-read-batch.ts').href)).answerStateReads
    : undefined;
  let equal = 0;
  let skipped = 0;
  await matrix(async (scenario, owner) => {
    const expected = fixtures.cases[scenarioName(scenario)];
    if (reader === 'released') owner.useReleasedOwner(batch);
    const route = ['schedule', 'practice', 'preview'].includes(scenario.surface)
      ? await resolveModelRoute(models[scenario.reply], owner.configStore, owner.env) : undefined;
    if (typeof expected === 'string') {
      await assert.rejects(owner.compile(scenario, route), error =>
        error instanceof RuntimeModelReadinessError && error.status + '/' + error.providerId === expected);
      skipped++;
      return;
    }
    const plan = await owner.compile(scenario, route);
    checkReleasedPlan(scenario, plan);
    equal++;
  });
  assert.deepEqual({ equal, skipped }, { equal: 768, skipped: 192 });
}));
