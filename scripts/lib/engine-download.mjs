import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, openSync, closeSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const registry = 'https://registry.npmjs.org/';
export const sdk = '@anthropic-ai/claude-agent-sdk';
export const packages = { 'claude-code': '@anthropic-ai/claude-code', codex: '@openai/codex' };

async function get(path) {
  const response = await fetch(registry + path, { redirect: 'error', signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error('npm registry ' + path + ': HTTP ' + response.status);
  return response;
}

export const metadata = async name => (await get(name)).json();
async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function unpack(dir, name, release, dist, file, member) {
  const path = name + '/-/' + name.split('/')[1] + '-' + release + '.tgz';
  if (dist.tarball !== registry + path) throw new Error('Unexpected npm tarball for ' + name);
  const archive = join(dir, file + '.tgz');
  const binary = join(dir, file);
  const hash = createHash('sha512');
  await pipeline((await get(path)).body, async function* (body) {
    for await (const chunk of body) { hash.update(chunk); yield chunk; }
  }, createWriteStream(archive, { flags: 'wx' }));
  if (dist.integrity !== 'sha512-' + hash.digest('base64')) throw new Error('npm integrity mismatch for ' + name);
  const fd = openSync(binary, 'wx', 0o555);
  try {
    execFileSync('tar', ['-xOzf', archive, member],
      { stdio: ['ignore', fd, 'pipe'], env: { PATH: process.env.PATH } });
  } finally { closeSync(fd); }
  return { archive, binary };
}

export async function download(dir, engine, version, claudeArch = 'x64') {
  const claude = engine === 'claude-code';
  const name = packages[engine] + (claude ? '-linux-' + claudeArch : '');
  const release = version + (claude ? '' : '-linux-x64');
  const { dist } = await metadata(name + '/' + release);
  const member = claude ? 'package/claude' : 'package/vendor/x86_64-unknown-linux-musl/bin/codex';
  const { archive, binary } = await unpack(dir, name, release, dist, engine, member);
  return { version, archive: await sha256(archive), binary: await sha256(binary) };
}

// A --write can leave node_modules on yesterday's SDK. Bundle the exact locked
// wrapper in the fixture without installing dependencies into the checkout.
export async function sdkEntry(root, dir) {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const { version, resolved, integrity } = lock.packages['node_modules/' + sdk];
  const installed = join(root, 'node_modules', sdk);
  if (JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).version === version) {
    return { entry: join(installed, 'sdk.mjs'), manifest: JSON.parse(readFileSync(join(installed, 'manifest.json'), 'utf8')) };
  }
  const dist = { tarball: resolved, integrity };
  const { archive, binary } = await unpack(dir, sdk, version, dist, 'sdk.mjs', 'package/sdk.mjs');
  const manifest = JSON.parse(execFileSync('tar', ['-xOzf', archive, 'package/manifest.json'], { env: { PATH: process.env.PATH } }));
  return { entry: binary, manifest };
}
