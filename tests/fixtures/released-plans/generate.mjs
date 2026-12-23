// From the repository root: node tests/fixtures/released-plans/generate.mjs
import { execFileSync } from 'node:child_process';
import { cpSync, readFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import ts from 'typescript';

const here = 'tests/fixtures/released-plans';
if (!process.argv[2] || process.argv[2] === '--test') {
  const dir = mkdtempSync(join(tmpdir(), 'released-plans-'));
  try {
    const revision = execFileSync('git', ['rev-parse', 'origin/main'], { encoding: 'utf8' }).trim();
    const archive = join(dir, 'source.tar');
    execFileSync('git', ['archive', '-o', archive, revision]);
    execFileSync('tar', ['-xf', archive, '-C', dir]);
    symlinkSync(resolve('node_modules'), join(dir, 'node_modules'));
    // Share only test inputs and adapters. The archive supplies every product module.
    for (const file of [here + '/fields.json', here + '/compiler.ts', 'tests/helpers/scheduled-occurrence.ts',
      'tests/helpers/mixed-build.ts', 'tests/helpers/released-store-workload.ts', 'tests/helpers/agent-object-sql.ts',
      'tests/helpers/config-storage-scenario.ts', 'tests/helpers/direct-worker.ts', 'tests/helpers/released-admission.ts']) {
      cpSync(file, join(dir, file));
    }
    if (process.argv[2] === '--test') {
      console.log('Testing against origin/main at', revision);
      const files = ['released-turns', 'released-records', 'released-plans', 'mixed-build-plans'];
      execFileSync(process.execPath, ['scripts/run-tests.mjs', ...files.map(file => 'tests/' + file + '.test.ts')],
        { env: { ...process.env, RELEASED_SOURCE: dir, DO_NOT_TRACK: '1' }, stdio: 'inherit' });
    } else {
      cpSync(here + '/generate.mjs', join(dir, here + '/generate.mjs'));
      execFileSync(process.execPath, ['--import', 'tsx', here + '/generate.mjs', revision, resolve(here)],
        { cwd: dir, stdio: 'inherit' });
    }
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
  const fields = await releasedFields();
  writeFileSync(join(process.argv[3], 'fields.json'), JSON.stringify({ revision: process.argv[2], fields }, null, 2) + '\n');
  writeFileSync(join(process.argv[3], 'plans.json'), '{"revision":"' + process.argv[2] + '","cases":' +
    JSON.stringify(cases, null, 2) + ',"plans":[\n' + rows + '\n]}\n');
}

// Extract the released readers' allow lists. Fail generation if a reader
// changes shape, so a missing check cannot silently become a permissive one.
async function releasedFields() {
  const fields = {};
  function add(name, keys) {
    if (!keys.length || keys.some(key => !key) || Object.hasOwn(fields, name)) throw new Error('Invalid field list for ' + name);
    fields[name] = keys;
  }
  for (const file of ['agents/runtime-plan', 'agents/turn-input', 'slack/turn-jobs', 'agents/turn-envelope',
    'agents/routine-execution-data', 'agents/test-turn', 'config/installation-scope', 'slack/thread-images',
    'sandbox/coding-worker-binding']) {
    const source = ts.createSourceFile(file + '.ts', readFileSync('src/' + file + '.ts', 'utf8'), ts.ScriptTarget.Latest, true);
    function visit(node, enclosing) {
      if (ts.isFunctionDeclaration(node)) enclosing = node.name.text;
      if (enclosing === 'parseInstallationOwnership' && ts.isFunctionDeclaration(node)) {
        add('installation', [...node.getText().matchAll(/key !== '([^']+)'/g)].map(match => match[1]));
      }
      if (enclosing === 'wireRecord' && ts.isFunctionDeclaration(node)) {
        add('thread image', [...new Set([...node.getText().matchAll(/candidate\.(\w+)/g)].map(match => match[1]))]);
      }
      if (enclosing === 'parseCodingWorkerBinding' && ts.isNewExpression(node) && node.expression.getText() === 'Set') {
        const common = node.arguments[0].elements.map(key => key.text);
        add('coding binding 1', common);
        add('coding binding 2', [...common, ...[...source.text.matchAll(/allowed\.add\('([^']+)'\)/g)].map(match => match[1])]);
      }
      if (ts.isVariableDeclaration(node) && enclosing === 'parseDispatchMessageBody' && node.name.getText() === 'keys') {
        add('user message', node.initializer.whenTrue.elements.map(key => key.text));
      }
      if (ts.isCallExpression(node)) {
        const [first, second, third] = node.arguments;
        const fn = node.expression.getText();
        if (['exactRecord', 'exactObject', 'allowOnly'].includes(fn)) {
          const [label, keys] = fn === 'allowOnly' ? [third, second] : [second, third];
          if (ts.isArrayLiteralExpression(keys)) {
            const list = keys.elements.map(key => key.text);
            let name = ts.isStringLiteral(label) ? label.text : enclosing;
            if (name === 'runtimeModelRoute') name += list.includes('lane') ? ' hosted' : list.includes('cost') ? ' openrouter' : ' subscription';
            add(name, list);
          }
        }
        if (fn === 'v.strictObject' && file.startsWith('agents/')) {
          let parent = node.parent;
          while (ts.isCallExpression(parent)) parent = parent.parent;
          const suffix = ts.isPropertyAssignment(parent) ? '.' + parent.name.text : '';
          add(file + suffix, first.properties.map(property => property.name.text));
        }
      }
      ts.forEachChild(node, child => visit(child, enclosing));
    }
    visit(source);
  }
  // The archive's Valibot schemas expand shared fields and discriminated variants.
  const slack = file => import('../../../src/slack/' + file + '.ts');
  const { TURN_ENVELOPE_SETTING_KEYS } = await import('../../../src/agents/turn-envelope.ts');
  add('Turn envelope settings', TURN_ENVELOPE_SETTING_KEYS);
  const strict = (name, schema) => {
    if (schema.type !== 'strict_object') throw new Error('Expected strict schema for ' + name);
    add(name, Object.keys(schema.entries));
  };
  const { CodingWorkerUsageSchema: usage } = await slack('coding-worker-run');
  strict('coding usage', usage);
  strict('coding tokens', usage.entries.usage.wrapped);
  strict('coding returned model', usage.entries.returnedModel.wrapped);
  const { SlackTablePresentationSchema: table } = await slack('table-presentation');
  strict('table', table);
  strict('table column', table.entries.columns.item);
  strict('handoff', (await slack('front-desk-tool')).FrontDeskHandoffSchema);
  const { SlackAgentCreationTerminalIntentSchema: creation } = await slack('agent-creation-terminal');
  strict('creation', creation);
  for (const [index, schema] of creation.entries.followOnNotices.item.options.entries()) strict('notice ' + index, schema);
  for (const receipt of (await slack('artifact-receipts')).SlackArtifactReceiptSchema.options) {
    const version = receipt.entries.schemaVersion.literal;
    strict('artifact ' + version, receipt);
    strict('destination ' + version, receipt.entries.destination);
  }
  return fields;
}
