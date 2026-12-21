import { CLAUDE_BINARY } from '../src/sandbox/native/engine-spec.ts';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import type { Stats } from 'node:fs';
import { test } from 'node:test';
import { rootCertificates } from 'node:tls';
import { checkImage, checkPrivileges, cleanupArgs, consumeKey, CONTAINER_CA, trustContainerCA, verifyCli } from '../src/sandbox/native/engine-bootstrap.ts';

test('boot accepts a valid key and a root-owned image with the expected files and marker', () => {
  const key = 'ab'.repeat(32);
  const env = { CHICKPEA_ENGINE_KEY: key };
  assert.equal(consumeKey(env), key);
  assert.deepEqual(env, {});
  const marker = '/opt/chickpea/engine/image-id';
  const files = [
    marker, '/opt/chickpea/engine/pdf-page', '/opt/chickpea/engine/daemon.mjs', '/opt/chickpea/engine/claude/claude',
    '/opt/chickpea/engine/codex/bin/codex', '/usr/bin/setpriv', '/usr/bin/kill', '/usr/bin/stat', '/etc/ssl/certs/ca-certificates.system.crt',
  ];
  const seen = new Set<string>();
  checkImage('linux', 0, path => ({
    uid: 0, mode: 0o755, isFile: () => seen.add(path) && files.includes(path), isDirectory: () => files.some(file => file.startsWith(path + '/')),
  }) as Stats, path => path === marker ? 'chickpea-native-engine-v2\n' : '');
  assert.ok(seen.has('/opt/chickpea/engine/pdf-page'));
});

test('boot deletes the key even on refusal and rejects an unsafe or missing image marker', () => {
  const env = { CHICKPEA_ENGINE_KEY: 'short' };
  assert.throws(() => consumeKey(env));
  assert.deepEqual(env, {});
  const inspect = (path: string) => ({ uid: 0, mode: 0o555, isDirectory: () => true, isFile: () => !path.endsWith('image-id') }) as Stats;
  assert.throws(() => checkImage('linux', 0, inspect, () => 'chickpea-native-engine-v2\n'));
  assert.throws(() => checkImage('linux', 0, () => ({ ...inspect(''), mode: 0o777 }) as Stats, () => ''));
  assert.throws(() => checkImage('linux', 0, () => inspect(''), () => ''));
});

test('unavailable trust fails closed and a mounted CA appears only once across boots', async () => {
  const ca = new X509Certificate(rootCertificates[0]!).toString().trim();
  let bundle = '';
  const install = (value: string) => { bundle = value; };
  await assert.rejects(trustContainerCA(() => 'broken', install, async () => {}));
  assert.equal(bundle, '');
  for (let i = 0; i < 2; i++) await trustContainerCA(path => path === CONTAINER_CA ? ca : 'system', install);
  assert.equal(bundle, 'system\n' + ca + '\n');
});

const status = ['Uid: 1000 1000 1000 1000', 'Gid: 1000 1000 1000 1000', 'Groups: ', 'NoNewPrivs: 1',
  ...['Inh', 'Prm', 'Eff', 'Bnd', 'Amb'].map(name => 'Cap' + name + ': 0000000000000000')];

test('a missing field, one retained capability, supplementary group or wrong identity blocks the CLI', () => {
  checkPrivileges(status.join('\n'));
  for (const field of status) {
    assert.throws(() => checkPrivileges(status.filter(f => f !== field).join('\n')));
    assert.throws(() => checkPrivileges(status.join('\n').replace(field, field + '1')));
  }
});

test('an unreadable executable during the uid transition does not reject a subsequently verified CLI', async () => {
  let transitioning = true;
  await verifyCli(11, path => {
    if (path === '/proc/11/exe' && transitioning) {
      transitioning = false;
      throw Object.assign(new Error('stat failed'), { status: 1 });
    }
    return 'same';
  }, path => path.endsWith('/stat') ? '11 (exec) ' + '0 '.repeat(19) + '2' : status.join('\n'), CLAUDE_BINARY);
});

test('a timed out executable check must not retry into a successful privilege proof', async () => {
  const timeout = Object.assign(new Error('timed out'), { status: null });
  let attempts = 0;
  await assert.rejects(verifyCli(11, path => {
    if (path === '/proc/11/exe' && ++attempts === 1) throw timeout;
    return 'same';
  }, path => path.endsWith('/stat') ? '11 (exec) ' + '0 '.repeat(19) + '2' : status.join('\n'), CLAUDE_BINARY), timeout);
  assert.equal(attempts, 1);
});

test('a changed executable or recycled PID across the parent status read invalidates the proof', async () => {
  const stat = '11 (exec) ' + '0 '.repeat(19);
  const read = (path: string) => path.endsWith('/stat') ? stat + '2' : status.join('\n');
  await verifyCli(11, () => 'same', read, CLAUDE_BINARY);
  let n = 0;
  await assert.rejects(verifyCli(11, () => ++n === 3 ? 'other' : 'same', read, CLAUDE_BINARY));
  n = 0;
  await assert.rejects(verifyCli(11, () => 'same', path => ++n === 3 ? stat + '3' : read(path), CLAUDE_BINARY));
});

test('cleanup drops every privilege and cannot signal a group or consume a flag as a PID', () => {
  assert.deepEqual(cleanupArgs(['32']), ['--reuid=1000', '--regid=1000', '--clear-groups', '--inh-caps=-all',
    '--ambient-caps=-all', '--bounding-set=-all', '--no-new-privs', '/usr/bin/kill', '-KILL', '--', '32']);
  for (const pid of ['0', '-1', '--all', '']) assert.throws(() => cleanupArgs([pid]));
});
