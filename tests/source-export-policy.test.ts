import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// @ts-expect-error Executable helpers are JavaScript, shared with the verifiers.
import { packageMetadataFindings, archiveFindings, docsIgnoreFindings, docsReferenceFindings, extractArchive, inspectSource, leakScanFindings, publicSourceManifestFindings, readContents, readIndexManifest, readTrackedManifest, repositoryMcpConfigFindings, sandboxDockerfileFindings } from '../scripts/lib/source-export-policy.mjs';

const REPOSITORY_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

type Entry = { mode: string; type: string; object: string; path: string };

// The private company name the leak scan denies, assembled so this test file
// never contains it either.
const PRIVATE_NAME = ['mag', 'oosh'].join('');

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
}

function fixtureRepository(): string {
  const root = mkdtempSync(join(tmpdir(), 'chickpea-policy-'));
  git(root, 'init', '-q', '-b', 'main');
  mkdirSync(join(root, 'docs', 'runbooks'), { recursive: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), 'docs/*\n!docs/runbooks/\ndocs/runbooks/*\n!docs/runbooks/public.md\n');
  writeFileSync(join(root, '.gitattributes'), 'release-source.json export-subst\n');
  writeFileSync(join(root, 'release-source.json'), '{ "commit": "$Format:%H$" }\n');
  writeFileSync(join(root, 'docs', 'runbooks', 'public.md'), '# Public runbook\n');
  writeFileSync(join(root, 'docs', 'runbooks', 'forced.md'), '# Added with git add -f\n');
  writeFileSync(join(root, 'src', 'clean.ts'), 'export const value = 1;\n');
  writeFileSync(join(root, 'src', 'leaky.ts'), `export const sample = 'https://${PRIVATE_NAME}.example';\n`);
  git(root, 'add', '.');
  git(root, 'add', '-f', 'docs/runbooks/forced.md');
  git(root, 'commit', '-q', '-m', 'fixture');
  return root;
}

test('tracked and index manifests agree on a committed tree and reject unsafe entries', (context) => {
  const root = fixtureRepository();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const tracked = readTrackedManifest(root, 'HEAD') as { entries: Entry[]; sourceCommit: string };
  const index = readIndexManifest(root) as { entries: Entry[]; sourceCommit: null };
  assert.match(tracked.sourceCommit, /^[0-9a-f]{40}$/);
  assert.equal(index.sourceCommit, null);
  assert.deepEqual(tracked.entries.map(({ path }) => path), index.entries.map(({ path }) => path));
  assert.deepEqual(tracked.entries.map(({ path }) => path), [
    '.gitattributes', '.gitignore', 'docs/runbooks/forced.md', 'docs/runbooks/public.md',
    'release-source.json', 'src/clean.ts', 'src/leaky.ts',
  ]);
  assert.ok(tracked.entries.every(({ type, mode }) => type === 'blob' && mode === '100644'));
  assert.throws(() => readTrackedManifest(root, 'no-such-revision'), /git rev-parse failed/);
});

test('contents come from one batched blob read, or from the working tree when asked', (context) => {
  const root = fixtureRepository();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const { entries } = readTrackedManifest(root, 'HEAD') as { entries: Entry[] };
  const committed = readContents(root, entries) as Map<string, Buffer>;
  assert.equal(committed.get('src/clean.ts')?.toString('utf8'), 'export const value = 1;\n');
  assert.equal(committed.size, entries.length);

  writeFileSync(join(root, 'src', 'clean.ts'), 'export const value = 2; // edited, not staged\n');
  rmSync(join(root, 'src', 'leaky.ts'));
  const working = readContents(root, entries, { workingTree: true }) as Map<string, Buffer>;
  assert.match(working.get('src/clean.ts')!.toString('utf8'), /value = 2/);
  // A file deleted from disk but still in the index falls back to the index blob.
  assert.match(working.get('src/leaky.ts')!.toString('utf8'), new RegExp(PRIVATE_NAME));
  assert.match(committed.get('src/clean.ts')!.toString('utf8'), /value = 1/);
});

test('a tracked docs file that .gitignore denies is reported; deliberately un-ignored files are not', (context) => {
  const root = fixtureRepository();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const { entries } = readTrackedManifest(root, 'HEAD') as { entries: Entry[] };
  const findings = docsIgnoreFindings(root, entries) as string[];
  assert.deepEqual(findings.map((finding) => finding.split(':')[0]), ['docs/runbooks/forced.md']);
  assert.match(findings[0]!, /tracked although \.gitignore denies it/);
  assert.deepEqual(docsIgnoreFindings(root, entries.filter(({ path }) => !path.startsWith('docs/'))), []);
});

test('docs references in the skill entrypoints and operator docs must name tracked files', () => {
  const files: Record<string, string> = {
    '.agents/skills/chickpea-live-verification/SKILL.md': 'Read `../../../qa/live/operator/SKILL.md`.\n',
    '.claude/skills/chickpea-live-verification/SKILL.md': 'Read `../../../qa/live/operator/SKILL.md`.\n',
    'qa/live/operator/SKILL.md': 'See [environments](environments.md#lanes) and `fixtures.md`.\n',
    'qa/live/operator/environments.md': 'Back to [the skill](SKILL.md).\n',
    'qa/live/operator/fixtures.md': 'See [the runbook](../../../docs/runbooks/public.md).\n',
    'docs/runbooks/public.md': '# Public\n',
    'docs/notes.md': 'Outside the checked set: `missing.md` is ignored here.\n',
  };
  const build = (overrides: Record<string, string | undefined>) => {
    const merged = { ...files, ...overrides };
    const paths = Object.keys(merged).filter((path) => merged[path] !== undefined);
    const entries = paths.map((path, index) => ({ mode: '100644', type: 'blob', object: String(index).padStart(40, '0'), path }));
    const contents = new Map(paths.map((path) => [path, Buffer.from(merged[path]!)]));
    return docsReferenceFindings(entries, contents) as string[];
  };
  assert.deepEqual(build({}), []);
  assert.deepEqual(build({
    'qa/live/operator/fixtures.md': 'Private matrix: `~/.chickpea/lanes.md`. Broken [link](gone.md). Escape `../../../../outside.md`.\n',
  }), [
    'qa/live/operator/fixtures.md: reference ~/.chickpea/lanes.md does not resolve to a tracked file',
    'qa/live/operator/fixtures.md: reference gone.md does not resolve to a tracked file',
    'qa/live/operator/fixtures.md: reference ../../../../outside.md points outside the repository',
  ]);
  assert.deepEqual(build({ '.claude/skills/chickpea-live-verification/SKILL.md': 'No references.\n' }), [
    '.claude/skills/chickpea-live-verification/SKILL.md: has no workflow references',
  ]);
  assert.deepEqual(build({ '.agents/skills/chickpea-live-verification/SKILL.md': undefined }), [
    '.agents/skills/chickpea-live-verification/SKILL.md: missing skill entrypoint',
  ]);
});

test('the leak scan names the file and the denied term, and refuses unlisted binaries and NUL bytes', (context) => {
  const root = fixtureRepository();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const { entries } = readTrackedManifest(root, 'HEAD') as { entries: Entry[] };
  const contents = readContents(root, entries) as Map<string, Buffer>;
  const findings = leakScanFindings(entries, contents) as string[];
  assert.deepEqual(findings, ['src/leaky.ts: matched denied term private company name']);

  const extra = [
    { mode: '100644', type: 'blob', object: 'a'.repeat(40), path: 'assets/new.png' },
    { mode: '100644', type: 'blob', object: 'b'.repeat(40), path: 'src/binary.ts' },
    { mode: '100644', type: 'blob', object: 'c'.repeat(40), path: 'notes/home.md' },
    { mode: '120000', type: 'symlink', object: 'd'.repeat(40), path: 'link' },
  ];
  const extraContents = new Map([
    ['assets/new.png', Buffer.from('png')],
    ['src/binary.ts', Buffer.from([0x61, 0x00, 0x62])],
    ['notes/home.md', Buffer.from(['/Users', '/somebody', '/code/project'].join(''))],
  ]);
  assert.deepEqual(leakScanFindings(extra, extraContents), [
    'assets/new.png: forbidden binary/image extension .png',
    'src/binary.ts: binary content is not allowed in the OSS export',
    'notes/home.md: matched denied term local user path',
    'link: unsupported non-file entry (symlink)',
  ]);
});

test('the archive check proves every tracked byte was exported, including the substituted commit', (context) => {
  const root = fixtureRepository();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const { entries, sourceCommit } = readTrackedManifest(root, 'HEAD') as { entries: Entry[]; sourceCommit: string };
  const contents = readContents(root, entries) as Map<string, Buffer>;
  const scratch = extractArchive(root, sourceCommit) as string;
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  assert.deepEqual(archiveFindings(scratch, entries, contents, sourceCommit), []);
  rmSync(join(scratch, 'src', 'clean.ts'));
  writeFileSync(join(scratch, 'src', 'leaky.ts'), 'tampered\n');
  assert.deepEqual(archiveFindings(scratch, entries, contents, sourceCommit), [
    'src/clean.ts: tracked archive entry is missing (ENOENT)',
    'src/leaky.ts: archived bytes differ from the tracked blob',
  ]);
});

test('the public manifest policy reports private docs, forbidden roots, and verifier inventory drift', () => {
  const entries = [
    { path: 'docs/plans/2026-09-23-secret.md' },
    { path: 'docs/runbooks/releasing.md' },
    { path: 'qa/live/evidence/run.log' },
    { path: 'qa/live/new-case.ts' },
    { path: 'tmp/scratch.txt' },
  ];
  const findings = publicSourceManifestFindings(entries) as string[];
  assert.ok(findings.includes('docs/plans/2026-09-23-secret.md: private plans under docs/ is not public'));
  assert.ok(findings.includes('tmp/scratch.txt: forbidden public-source path'));
  assert.ok(findings.includes('forbidden private verifier artifact: qa/live/evidence/run.log'));
  assert.ok(findings.includes('unreviewed verifier file: qa/live/new-case.ts'));
  assert.ok(findings.some((finding) => finding.startsWith('missing public verifier file: qa/live/manifest.ts')));
  assert.equal(findings.some((finding) => finding.startsWith('docs/runbooks/releasing.md')), false);
});

test('the tracked .mcp.json is allowlisted deliberately: only the lane browser servers, each through the launcher', () => {
  const server = (lane: string) => ({ type: 'stdio', command: 'node', args: ['scripts/lane-browser.mjs', 'serve', lane, '--root', '${CHICKPEA_LANE_CHROME_ROOT}'] });
  const exact = (lane: string) => `.mcp.json: server chrome-${lane} must be exactly {type: stdio, command: node, args: [scripts/lane-browser.mjs, serve, ${lane}, --root, \${CHICKPEA_LANE_CHROME_ROOT}]}`;
  const build = (config: unknown, tracked = true) => repositoryMcpConfigFindings(
    tracked ? [{ path: '.mcp.json' }] : [],
    new Map(tracked ? [['.mcp.json', Buffer.from(typeof config === 'string' ? config : JSON.stringify(config))]] : []),
  ) as string[];
  const good = { mcpServers: { 'chrome-amber': server('amber'), 'chrome-cobalt': server('cobalt'), 'chrome-violet': server('violet') } };
  assert.deepEqual(build(good), []);
  assert.deepEqual(build(good, false), ['missing repository MCP config: .mcp.json']);
  assert.deepEqual(build('{'), ['.mcp.json: not valid JSON']);
  assert.deepEqual(build({ mcpServers: good.mcpServers, other: 1 }), ['.mcp.json: must hold only an mcpServers object']);
  assert.deepEqual(build({ mcpServers: { 'chrome-amber': server('amber'), 'chrome-cobalt': server('cobalt') } }), ['.mcp.json: missing lane browser server chrome-violet']);
  assert.deepEqual(build({ mcpServers: {
    'chrome-amber': { ...server('amber'), env: { SECRET: 'no' } },
    'chrome-cobalt': { type: 'stdio', command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'] },
    'chrome-violet': { ...server('violet'), args: ['/home/someone/scripts/lane-browser.mjs', 'serve', 'violet', '--root', '${CHICKPEA_LANE_CHROME_ROOT}'] },
    extra: server('amber'),
  } }), [exact('amber'), exact('cobalt'), exact('violet'), '.mcp.json: server extra is not a lane browser']);
  assert.deepEqual(build({ mcpServers: { ...good.mcpServers, 'chrome-amber': { ...server('amber'), args: ['scripts/lane-browser.mjs', 'serve', 'amber'] } } }), [exact('amber')]);
  // The tracked file itself is the allowlist's subject.
  assert.deepEqual(build(readFileSync(join(REPOSITORY_ROOT, '.mcp.json'), 'utf8')), []);
});

test('the coding-sandbox Dockerfile builds only from digest-pinned bases, ending on the SDK\'s own version', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const findings = (dockerfile: string | undefined, sdkVersion: string | null = '0.12.10') => sandboxDockerfileFindings(new Map([
    ['package.json', Buffer.from(JSON.stringify({ dependencies: sdkVersion === null ? {} : { '@cloudflare/sandbox': sdkVersion } }))],
    ...(dockerfile === undefined ? [] : [['Dockerfile', Buffer.from(dockerfile)] as const]),
  ])) as string[];
  const refused = (image: string, problem = 'is not pinned by digest') => `Dockerfile: FROM ${image} ${problem} (image:tag@sha256:<64 hex>)`;
  const notSdk = (found: string) => 'Dockerfile: the final stage must build on docker.io/cloudflare/sandbox:0.12.10 ' +
    `(the @cloudflare/sandbox version in package.json), not ${found}`;
  const sandbox = `docker.io/cloudflare/sandbox:0.12.10@${digest}`;
  const node = `registry.example.test:5000/tools/node:22@${digest}`;

  assert.deepEqual(findings(`# FROM docker.io/cloudflare/sandbox:0.12.10\nFROM ${sandbox}\nRUN true\n`), []);
  assert.deepEqual(findings(`FROM ${node} AS tools\nFROM tools\n` +
    `from --platform=linux/amd64 ${sandbox} AS base\nFROM base AS final\nFROM final\n`), [], 'stages, flags, a registry port and chained aliases');
  // The final stage is the image that runs, whatever an earlier stage built on.
  assert.deepEqual(findings(`FROM ${sandbox} AS base\nFROM ${node}\n`), [notSdk('registry.example.test:5000/tools/node:22')]);
  assert.deepEqual(findings(`FROM ${sandbox} AS base\nFROM ${node} AS tools\nFROM tools AS final\nFROM final\n`), [notSdk('registry.example.test:5000/tools/node:22')]);
  // By tag alone, by digest alone, or by a variable: each is refused, and says why.
  for (const [image, problem] of [
    ['docker.io/cloudflare/sandbox:0.12.10', 'is not pinned by digest'],
    [`docker.io/cloudflare/sandbox:0.12.10@sha256:${'a'.repeat(63)}`, 'is not pinned by digest'],
    [`docker.io/cloudflare/sandbox:0.12.10@sha256:${'A'.repeat(64)}`, 'is not pinned by digest'],
    [`docker.io/cloudflare/sandbox@${digest}`, 'is missing a tag'],
    [`sandbox@${digest}`, 'is missing a tag'],
    [`registry.example.test:5000/sandbox@${digest}`, 'is missing a tag'],
    [`docker.io/cloudflare/sandbox:.0.12.10@${digest}`, 'has an invalid tag'],
    [`\${REGISTRY}/cloudflare/sandbox:0.12.10@${digest}`, 'names a build variable'],
    [`docker.io/cloudflare/sandbox:\${SANDBOX_VERSION}@${digest}`, 'names a build variable'],
  ] as const) {
    assert.deepEqual(findings(`FROM ${image}\n`), [refused(image, problem)], image);
  }
  // A later stage's base is held to the same rule.
  assert.deepEqual(findings(`FROM ${node} AS tools\nFROM ubuntu:22.04\n`), [refused('ubuntu:22.04')]);
  // The pinned base must be the SDK's own image at the SDK's exact version.
  assert.deepEqual(findings(`FROM docker.io/cloudflare/sandbox:0.12.9@${digest}\n`), [notSdk('docker.io/cloudflare/sandbox:0.12.9')]);
  assert.deepEqual(findings(`FROM cloudflare/sandbox:0.12.10@${digest}\n`), [notSdk('cloudflare/sandbox:0.12.10')]);
  for (const [version, found] of [['^0.12.10', '^0.12.10'], [null, 'none']] as const) {
    assert.deepEqual(findings(`FROM ${sandbox}\n`, version), [
      `package.json: the Dockerfile base image tag needs an exact @cloudflare/sandbox version to match (found ${found})`,
    ]);
  }
  assert.deepEqual(findings('RUN true\n'), ['Dockerfile: no FROM names a base image']);
  assert.deepEqual(findings(undefined), ['Dockerfile: missing coding-sandbox Dockerfile']);
  // The tracked Dockerfile and package.json are the rule's subject.
  assert.deepEqual(sandboxDockerfileFindings(new Map(['Dockerfile', 'package.json'].map((path) =>
    [path, readFileSync(join(REPOSITORY_ROOT, path))]))), []);
});

test('the hygiene run holds the inspected tree to the sandbox base image rule', (context) => {
  const root = fixtureRepository();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'Dockerfile'), 'FROM ubuntu:22.04\n');
  git(root, 'add', 'Dockerfile');
  const { checks } = inspectSource({ root, workingTree: true }) as { checks: { name: string; findings: string[] }[] };
  assert.deepEqual(checks.find(({ name }) => name === 'sandbox base image')?.findings, [
    'Dockerfile: FROM ubuntu:22.04 is not pinned by digest (image:tag@sha256:<64 hex>)',
    'package.json: the Dockerfile base image tag needs an exact @cloudflare/sandbox version to match (found none)',
  ]);
});

test('the hygiene run holds migrations to additive changes against the commit they build on', (context) => {
  const root = fixtureRepository();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const additive = (options: Record<string, unknown>) => (inspectSource({ root, ...options }) as { checks: { name: string; findings: string[] }[] })
    .checks.find(({ name }) => name === 'additive migrations')?.findings.map((finding) => finding.replace(/ Migrations only add: .*$/, ''));
  mkdirSync(join(root, 'migrations', 'better-auth'), { recursive: true });
  writeFileSync(join(root, 'migrations', 'better-auth', '0001_base.sql'), 'CREATE TABLE "user" ("id" text PRIMARY KEY, "email" text);\n');
  git(root, 'add', 'migrations');
  git(root, 'commit', '-q', '-m', 'base');
  assert.deepEqual(additive({}), []);

  writeFileSync(join(root, 'migrations', 'better-auth', '0002_next.sql'), 'ALTER TABLE "user" DROP COLUMN "email";\n');
  git(root, 'add', 'migrations');
  assert.deepEqual(additive({ workingTree: true }), ['migrations/better-auth/0002_next.sql:1: alter table "user" drop column "email" drops.']);
  git(root, 'commit', '-q', '-m', 'drop');
  assert.deepEqual(additive({}), ['migrations/better-auth/0002_next.sql:1: alter table "user" drop column "email" drops.'],
    'without origin/main, a commit adds to its first parent');
  git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD~1');
  writeFileSync(join(root, 'src', 'clean.ts'), 'export const value = 2;\n');
  git(root, 'commit', '-q', '-am', 'later');
  assert.deepEqual(additive({}), ['migrations/better-auth/0002_next.sql:1: alter table "user" drop column "email" drops.'],
    'a branch adds to where it leaves origin/main');
});

test('package hygiene rejects a nested Flue schema converter', t => {
  const root = mkdtempSync(join(tmpdir(), 'converter-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'packages/cli'), { recursive: true });
  for (const path of ['.nvmrc', 'packages/cli/package.json', 'package.json', 'LICENSE', 'NOTICE']) {
    writeFileSync(join(root, path), readFileSync(join(REPOSITORY_ROOT, path)));
  }
  const lock = JSON.parse(readFileSync(join(REPOSITORY_ROOT, 'package-lock.json'), 'utf8'));
  const check = () => {
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify(lock));
    return packageMetadataFindings(root);
  };
  assert.deepEqual(check(), []);
  lock.packages['node_modules/@flue/runtime/node_modules/@valibot/to-json-schema'] = { version: '2.0.0' };
  assert.match(check().join(), /one root copy/);
});

test('hygiene rejects raw errors, messages, stacks and old sanitizer results in runtime logs', t => {
  const root = fixtureRepository();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'src/clean.ts'), [
    'try {} catch (problem) { console.error("failed", problem); }',
    'console.warn("failed", err.message);',
    'console.log(JSON.stringify({ trace: error?.stack }));',
    'console.info("failed", sanitizeError(err));',
    'console.error(new Error("private"));',
    'logger.warn(`failed: ${error}`);',
    'const detail = err.message; console.warn(detail);',
    'const failure = new Error("private"); console.error(failure);',
    'console.error({ failure: result.error });',
    'console.error(error instanceof Error ? error : undefined);',
    'console.warn(JSON.stringify({ ...caught }));',
    'console.error((error as Error)["stack"]);',
    'try {} catch (problem) { console.error(describe(problem)); }',
    'const { message } = err; console.warn(message);',
    'console.error(inspect(error));',
    'emit({ detail: error.message });',
    'const out = console; out.error(err);',
    'const write = console.warn; write(err);',
    'let why; why = err.message; console.warn(why);',
    'try {} catch ({ message: reason }) { console.error(reason); }',
    'console.info(items.filter((e) => e.ok).length);',
    'console.info(rows.map((e) => e.id));',
    'console.warn(safeErrorCode(err));',
    'console.info({ status: (err as { status?: number }).status });',
    'console.info({ handler: onError.name });',
    'console.warn(posted.message.ts);',
    'console.error("failed", errorFacts(err));',
    'console.warn({ causes: attemptFailureFacts(err) });',
    'console.info({ outcome: "error", error: errorKind(error) });',
  ].join('\n'));
  const report = inspectSource({ root, workingTree: true });
  const findings = report.checks.find((check: { name: string }) => check.name === 'runtime error logs')?.findings;
  assert.deepEqual(findings?.map((line: string) => line.split(':')[1]), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '16', '17', '18', '19', '20']);
});
