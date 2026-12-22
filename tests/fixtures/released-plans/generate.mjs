// From the repository root: node tests/fixtures/released-plans/generate.mjs
import { execFileSync } from 'node:child_process';
import { cpSync, readFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import ts from 'typescript';

const here = 'tests/fixtures/released-plans';
if (!process.argv[2]) {
  const dir = mkdtempSync(join(tmpdir(), 'released-plans-'));
  try {
    const revision = execFileSync('git', ['rev-parse', 'origin/main'], { encoding: 'utf8' }).trim();
    const archive = join(dir, 'source.tar');
    execFileSync('git', ['archive', '-o', archive, revision]);
    execFileSync('tar', ['-xf', archive, '-C', dir]);
    symlinkSync(resolve('node_modules'), join(dir, 'node_modules'));
    const fields = releasedFields(dir);
    writeFileSync(join(here, 'fields.json'), JSON.stringify({ revision, fields }, null, 2) + '\n');
    for (const file of [here + '/fields.json', here + '/generate.mjs', here + '/compiler.ts', 'tests/helpers/scheduled-occurrence.ts', 'tests/helpers/mixed-build.ts']) {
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

// Extract the released readers' allow lists. Fail generation if a reader
// changes shape, so a missing check cannot silently become a permissive one.
function releasedFields(dir) {
  const fields = {};
  for (const file of ['agents/runtime-plan', 'agents/turn-input', 'slack/turn-jobs', 'agents/turn-envelope',
    'agents/routine-execution-data', 'agents/test-turn']) {
    const source = ts.createSourceFile(file + '.ts', readFileSync(join(dir, 'src', file + '.ts'), 'utf8'), ts.ScriptTarget.Latest);
    function visit(node) {
      if (ts.isCallExpression(node)) {
        const [first, second, third] = node.arguments;
        const fn = node.expression.getText(source);
        if (['exactRecord', 'exactObject', 'allowOnly'].includes(fn)) {
          const [name, keys] = fn === 'allowOnly' ? [third, second] : [second, third];
          if (name && ts.isStringLiteral(name) && keys && ts.isArrayLiteralExpression(keys)) {
            fields[name.text] = keys.elements.map(key => key.text);
          }
        }
        if (fn === 'v.strictObject' && ts.isObjectLiteralExpression(first) && !fields[file]) {
          fields[file] = first.properties.map(property => property.name.text);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  const selected = ['runtime plan', 'Slack turn input', 'Flue dispatch envelope', 'Flue dispatch message',
    'Flue Slack signal attributes', 'Flue dispatch receipt', 'Flue observation target', 'Flue settlement',
    'Flue settled result', 'Turn envelope', 'agents/routine-execution-data', 'agents/test-turn'];
  return Object.fromEntries(selected.map(name => {
    const keys = fields[name];
    if (!keys?.length || keys.some(key => !key)) throw new Error('Missing field list for ' + name);
    return [name, keys];
  }));
}
