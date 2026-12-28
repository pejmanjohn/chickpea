import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { engineRecipeDigest, recipeDigest } from './lib/engine-daemon-bundle.mjs';
import { download, metadata, packages, sdk } from './lib/engine-download.mjs';
import { checkedPins, generatedEngines, pinFile, stable } from './lib/engine-pins.mjs';

const compare = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const json = value => JSON.stringify(value, null, 2) + '\n';

export function candidate(engine, pinned, registry, now = Date.now()) {
  let version = registry['dist-tags']?.stable;
  if (engine === 'codex') {
    version = Object.keys(registry.versions).filter(v => {
      if (!stable.test(v)) return false;
      const date = Date.parse(registry.time[v]);
      if (!Number.isFinite(date)) throw new Error('Missing npm publication time for ' + v);
      return date <= now - 86_400_000;
    }).sort(compare).at(-1);
  }
  if (!version || !stable.test(version) || !registry.versions[version]) throw new Error('Missing stable release for ' + engine);
  return { pinned, candidate: version, due: compare(version, pinned) > 0 };
}

async function updateSdk(root, dir, version) {
  const releases = Object.values((await metadata(sdk)).versions);
  const match = releases.filter(r => r.claudeCodeVersion === version && stable.test(r.version))
    .sort((a, b) => compare(a.version, b.version)).at(-1);
  if (!match) throw new Error('No matching Claude Agent SDK for ' + version);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  pkg.dependencies[sdk] = match.version;
  mkdirSync(join(dir, 'packages/cli'), { recursive: true });
  for (const file of ['packages/cli/package.json', 'package-lock.json']) copyFileSync(join(root, file), join(dir, file));
  writeFileSync(join(dir, 'package.json'), json(pkg));
  execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: dir, env: { PATH: process.env.PATH, HOME: dir, npm_config_cache: join(dir, 'cache') }, stdio: 'pipe',
  });
  return { 'package.json': json(pkg), 'package-lock.json': readFileSync(join(dir, 'package-lock.json'), 'utf8') };
}

async function update(root) {
  const { values: { write, engine } } = parseArgs({ options: { write: { type: 'boolean' }, engine: { type: 'string' } } });
  if (engine !== undefined && (!write || !Object.hasOwn(packages, engine))) {
    throw new Error('Usage: npm run engines:update -- [--write [--engine claude-code|codex]]');
  }
  const pins = checkedPins(root);
  const report = {};
  for (const id of engine ? [engine] : Object.keys(packages)) {
    report[id] = candidate(id, pins[id].version, await metadata(packages[id]));
  }
  const due = Object.keys(report).filter(id => report[id].due);
  if (write && due.length) {
    if (engineRecipeDigest(root) !== recipeDigest) throw new Error('Refusing to re-pin a modified engine recipe');
    const dir = mkdtempSync(join(tmpdir(), 'chickpea-update-'));
    try {
      for (const id of due) pins[id] = await download(dir, id, report[id].candidate);
      const files = generatedEngines(root, pins);
      files[pinFile] = json(pins);
      const helper = 'scripts/lib/engine-daemon-bundle.mjs';
      files[helper] = readFileSync(join(root, helper), 'utf8').replace(recipeDigest, engineRecipeDigest(root, files['engine-image/Dockerfile']));
      if (due.includes('claude-code')) Object.assign(files, await updateSdk(root, dir, pins['claude-code'].version));
      for (const [file, text] of Object.entries(files)) writeFileSync(join(root, file), text);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  console.log(JSON.stringify(report));
}

if (import.meta.main) await update(join(import.meta.dirname, '..'));
