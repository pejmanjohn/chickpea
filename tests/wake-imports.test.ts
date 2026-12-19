import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

for (const [file, method, prime, ordinary, engine] of [
  ['slack/thread-runner', 'wake', 'primeRunner',
    'runner-read-bundles turn-plan-reads turn-funding answer-release turn-envelope-builder stage-turn submission-tool-calls progressive-relay turn-timeline side-effects',
    'engine-route submission-shadow early-engine engine-host engine-prediction'],
  ['agents/turn-input', 'chickpeaWake', 'primeAgent',
    'model-access-lookup shared-prefix openai-prompt-cache answer-batch',
    'native-engine-provider engine-route submission-digest first-word'],
] as const) {
  test(`${method} returns with imports pending and tolerates failed loads`, async () => {
    const source = (name: string) => readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8');
    const tree = ts.createSourceFile('wake.ts', source(file), ts.ScriptTarget.Latest, true);
    let wake = '';
    function find(node: ts.Node) {
      if (ts.isMethodDeclaration(node) && node.name.getText() === method) wake = node.getText();
      ts.forEachChild(node, find);
    }
    find(tree);
    assert.ok(wake);
    const compile = (code: string) => ts.transpileModule(code, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    for (const enabled of [false, true]) {
      const loaded: string[] = [];
      const imports = {};
      vm.runInNewContext(compile(source(method === 'wake' ? 'slack/wake-imports' : 'agents/wake-imports')), {
        exports: imports,
        require(path: string) {
          loaded.push(path.split('/').at(-1)!.slice(0, -3));
          if (loaded.length === 1) throw Error('failed import');
          return new Promise(() => {});
        },
      });
      const run = vm.runInNewContext(compile(`({ ${wake} }).${method}`), {
        require: () => imports, reportAgentObjectCall() {},
      });
      await run.call({ env: { CHICKPEA_NATIVE_ENGINES: enabled }, boot: { call() {} } }, 100);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(loaded, (enabled ? ordinary + ' ' + engine : ordinary).split(' '));
    }
    const actual = { ...await import('../src/slack/wake-imports.ts'), ...await import('../src/agents/wake-imports.ts') };
    for (const result of await actual[prime](true)) assert.equal(result.status, 'fulfilled');
  });
}
