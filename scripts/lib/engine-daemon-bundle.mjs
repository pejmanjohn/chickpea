import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createRequire, isBuiltin } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);

export const ENGINE_DAEMON_SOURCE = 'src/sandbox/native/daemon.ts';
export function bundleEngineDaemon(sourceRoot, packageRoot = sourceRoot) {
  // Loaded on use: the hygiene check must run in a checkout whose dependencies are not installed yet.
  const { buildSync } = require('esbuild');
  const sdk = '@anthropic-ai/claude-agent-sdk';
  const directory = join(packageRoot, 'node_modules', sdk);
  const read = path => JSON.parse(readFileSync(path, 'utf8'));
  const pkg = read(join(directory, 'package.json'));
  const manifest = read(join(directory, 'manifest.json'));
  const recipe = readFileSync(join(sourceRoot, 'engine-image/Dockerfile'), 'utf8');
  const version = recipe.match(/claude-code-linux-x64-([\d.]+)\.tgz /)?.[1];
  const bootstrap = readFileSync(join(sourceRoot, 'src/sandbox/native/engine-bootstrap.ts'), 'utf8');
  const pin = bootstrap.match(/^export const CLAUDE_VERSION = '([\d.]+)';$/m)?.[1];
  const checksum = recipe.match(/"([a-f0-9]{64})  \/opt\/chickpea\/engine\/claude\/claude"/)?.[1];
  if (!version || version !== pin || !checksum || pkg.version !== read(join(sourceRoot, 'package.json')).dependencies[sdk] ||
      pkg.claudeCodeVersion !== version || manifest.version !== version || manifest.platforms['linux-x64'].checksum !== checksum) {
    throw new Error('Claude Agent SDK and pinned image CLI disagree.');
  }
  const codex = bootstrap.match(/^export const CODEX_VERSION = '([\d.]+)';$/m)?.[1];
  if (!codex || codex !== recipe.match(/codex-([\d.]+)-linux-x64\.tgz /)?.[1]) {
    throw new Error('Codex registry and pinned image CLI disagree.');
  }
  const result = buildSync({
    entryPoints: [join(sourceRoot, ENGINE_DAEMON_SOURCE)],
    absWorkingDir: sourceRoot, nodePaths: [join(packageRoot, 'node_modules')],
    alias: { [sdk]: join(directory, 'sdk.mjs') }, metafile: true,
    bundle: true, platform: 'node', format: 'esm', target: 'node24',
    minify: true, legalComments: 'none', charset: 'utf8', write: false, logLevel: 'silent',
  });
  if (result.outputFiles.length !== 1 || Object.values(result.metafile.outputs).some(output =>
    output.imports.some(item => !isBuiltin(item.path)))) throw new Error('Engine daemon must be self-contained.');
  return Buffer.from(result.outputFiles[0].contents);
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
// Pin the whole recipe so a later layer cannot undo the CLI checks or replace the launcher.
export const recipeDigest = '7c7d15f1efe1b4e69301497d5485fe28919caf53fc62d4c61bcfbf3b8798c625';

const recipe = ['Dockerfile', 'pdf-page.c'];

export function engineRecipeDigest(root) {
  return sha256(recipe.map(name => sha256(readFileSync(join(root, 'engine-image', name)))).join(''));
}

function contextFiles(sourceRoot, packageRoot) {
  const daemon = bundleEngineDaemon(sourceRoot, packageRoot);
  return {
    ...Object.fromEntries(recipe.map(name => [name, readFileSync(join(sourceRoot, 'engine-image', name))])),
    'daemon.mjs': daemon,
    'daemon.sha256': Buffer.from(sha256(daemon) + '  daemon.mjs\n'),
  };
}

export function engineDaemonFindings(sourceRoot, packageRoot = sourceRoot, context) {
  const findings = [];
  if (engineRecipeDigest(sourceRoot) !== recipeDigest) {
    findings.push('engine-image/Dockerfile: changed pinned recipe');
  }
  if (/\/opt\/chickpea\/engine|claude-code-linux/.test(readFileSync(join(sourceRoot, 'Dockerfile'), 'utf8'))) {
    findings.push('Dockerfile: engine layers in coding workspace');
  }
  const directory = context ?? join(sourceRoot, 'engine-image');
  const entries = readdirSync(directory, { withFileTypes: true });
  if (!context && entries.length === recipe.length && entries.every(entry => recipe.includes(entry.name) && entry.isFile())) return findings;
  const files = contextFiles(sourceRoot, packageRoot);
  for (const entry of entries) {
    if (!entry.isFile() || !Object.hasOwn(files, entry.name)) findings.push('Unexpected engine context entry: ' + entry.name);
    else if (!files[entry.name].equals(readFileSync(join(directory, entry.name)))) findings.push('Stale engine context file: ' + entry.name);
  }
  for (const name of Object.keys(files)) {
    if (!entries.some(entry => entry.name === name)) findings.push('Missing engine context file: ' + name);
  }
  return findings;
}

export function stageEngineImage(root, createDirectory = mkdtempSync) {
  const files = contextFiles(root, root);
  const context = createDirectory(join(tmpdir(), 'chickpea-engine-'));
  try {
    for (const [name, bytes] of Object.entries(files)) writeFileSync(join(context, name), bytes, { flag: 'wx' });
    const findings = engineDaemonFindings(root, root, context);
    if (findings.length) throw new Error(findings.join('\n'));
    return context;
  } catch (error) {
    rmSync(context, { recursive: true, force: true });
    throw error;
  }
}
