import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { download, sdk, sdkEntry } from './lib/engine-download.mjs';
import { checkedPins } from './lib/engine-pins.mjs';

const root = join(import.meta.dirname, '..');
const pins = checkedPins(root);
const image = readFileSync(join(root, 'engine-image/Dockerfile'), 'utf8').match(/^FROM (\S+)/)[1];
// Colima shares the home directory but not macOS per-user temporary folders.
const dir = mkdtempSync(join(process.platform === 'darwin' ? homedir() : tmpdir(), '.chickpea-verify-'));
try {
  // Claude's SDK startup deadline is shorter than cold x64 emulation on ARM.
  // Use its matching native Linux binary there. Codex policy requires x86_64.
  const arm = process.arch === 'arm64';
  const { entry, manifest } = await sdkEntry(root, dir);
  if (manifest.version !== pins['claude-code'].version || manifest.platforms['linux-x64'].checksum !== pins['claude-code'].binary) {
    throw new Error('Claude Agent SDK and pinned image CLI disagree.');
  }
  for (const [engine, pin] of Object.entries(pins)) {
    const nativeClaude = arm && engine === 'claude-code';
    const actual = await download(dir, engine, pin.version, nativeClaude ? 'arm64' : 'x64');
    if (nativeClaude ? actual.binary !== manifest.platforms['linux-arm64'].checksum :
      actual.archive !== pin.archive || actual.binary !== pin.binary) throw new Error(engine + ' integrity mismatch');
  }
  const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe', env: { PATH: process.env.PATH } });
  const request = ['req', '-new', '-newkey', 'rsa:2048', '-nodes'];
  openssl(...request, '-subj', '/CN=fixture-ca', '-x509', '-days', '1', '-keyout', 'ca.key', '-out', 'ca.pem', '-addext', 'basicConstraints=critical,CA:TRUE');
  openssl(...request, '-subj', '/CN=api.anthropic.com', '-keyout', 'server.key', '-out', 'server.csr');
  writeFileSync(join(dir, 'extensions'), 'subjectAltName=DNS:api.anthropic.com,DNS:chatgpt.com\n');
  openssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial',
    '-days', '1', '-extfile', 'extensions', '-out', 'server.pem');
  buildSync({
    entryPoints: [join(root, 'scripts/fixtures/engine-check.mjs')], outfile: join(dir, 'check.mjs'),
    alias: { [sdk]: entry },
    bundle: true, platform: 'node', format: 'esm', target: 'node24', legalComments: 'none',
  });
  // No checkout, Docker socket, ambient environment or external network in the fixture.
  const result = spawnSync('docker', ['run', '--rm', '--platform', arm ? 'linux/arm64' : 'linux/amd64', '--pull=never', '--network=none',
    '--add-host=api.anthropic.com:127.0.0.1', '--add-host=chatgpt.com:127.0.0.1',
    '--mount', 'type=bind,source=' + dir + ',target=/fixture,readonly', arm ? image.split('@')[0] : image,
    'node', '--input-type=module', '-e', 'await import("/fixture/check.mjs")'], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally { rmSync(dir, { recursive: true, force: true }); }
