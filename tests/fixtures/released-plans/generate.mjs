// From the repository root: node tests/fixtures/released-plans/generate.mjs
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const here = 'tests/fixtures/released-plans';
if (!process.argv[2]) {
  const dir = mkdtempSync(join(tmpdir(), 'released-plans-'));
  try {
    const revision = execFileSync('git', ['rev-parse', 'origin/main'], { encoding: 'utf8' }).trim();
    const archive = join(dir, 'source.tar');
    execFileSync('git', ['archive', '-o', archive, revision]);
    execFileSync('tar', ['-xf', archive, '-C', dir]);
    symlinkSync(resolve('node_modules'), join(dir, 'node_modules'));
    for (const file of [here + '/generate.mjs', here + '/compiler.ts', 'tests/helpers/scheduled-occurrence.ts', 'tests/helpers/mixed-build.ts']) {
      cpSync(file, join(dir, file));
    }
    execFileSync(process.execPath, ['--import', 'tsx', here + '/generate.mjs', revision, resolve(here, 'plans.json')],
      { cwd: dir, stdio: 'inherit' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
} else {
  const { matrix, scenarioName, withCompiler } = await import('./compiler.ts');
  const { RuntimeModelReadinessError } = await import('../../../src/config/installation-model-access.ts');
  const plans = new Map();
  const cases = {};
  await withCompiler(() => matrix(async (input, owner) => {
    const name = scenarioName(input);
    try {
      const plan = JSON.stringify(await owner.compile(input));
      if (!plans.has(plan)) plans.set(plan, plans.size);
      cases[name] = plans.get(plan);
    } catch (error) {
      if (!(error instanceof RuntimeModelReadinessError)) throw error;
      cases[name] = error.status + '/' + error.providerId;
    }
  }));
  const skipped = Object.values(cases).filter(value => typeof value === 'string');
  console.log(Object.keys(cases).length, 'cases,', plans.size, 'distinct plans,', skipped.length, 'refused', new Set(skipped));
  const rows = [...plans.keys()].join(',\n');
  writeFileSync(process.argv[3], '{"revision":"' + process.argv[2] + '","cases":' +
    JSON.stringify(cases, null, 2) + ',"plans":[\n' + rows + '\n]}\n');
}
