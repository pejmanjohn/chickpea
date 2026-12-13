import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const image = readFileSync('Dockerfile', 'utf8').match(/^FROM docker.io\/(cloudflare\/sandbox):[\d.]+(@sha256:[a-f0-9]+)/m);
export const sandboxImage = image[1] + image[2];
export const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 30_000 }).trim();
export const base = ['run', '--platform', 'linux/amd64', '--pull', 'never',
  '--memory=1600m', '--cpus=2', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
  '--read-only', '--user', '1000:1000', '--tmpfs', '/tmp:rw,mode=1777', '--entrypoint', 'node'];

export function prepareCodex(root, tarball) {
  const binary = 'package/vendor/x86_64-unknown-linux-musl/bin';
  const archive = tarball ? resolve(tarball) : join(root, execFileSync('npm', [
    'pack', '--ignore-scripts', '--silent', '@openai/codex@0.177.1-linux-x64',
  ], { cwd: root, encoding: 'utf8' }).trim());
  assert.equal(createHash('sha256').update(readFileSync(archive)).digest('hex'),
    '26b4b7fdce1219ec28debee321fa1472d18272c08a2ca1c8d041f81dd9c23eb1');
  execFileSync('tar', ['-xzf', archive, '-C', root, binary + '/codex']);
  return 'type=bind,source=' + join(root, binary) + ',target=/codex,readonly';
}

export const fixtureSettings = [
  'model_provider="fixture"', 'model_providers.fixture.name="Fixture"',
  'model_providers.fixture.base_url="http://127.0.0.1:4317/v1"', 'model_providers.fixture.wire_api="responses"',
  'model_providers.fixture.requires_openai_auth=false', 'model_providers.fixture.supports_websockets=false',
  'analytics.enabled=false', 'approval_policy="never"',
];
