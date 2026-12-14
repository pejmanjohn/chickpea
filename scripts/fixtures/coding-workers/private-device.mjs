// One synthetic device operation. Two processes share only its disposable directory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

if (import.meta.main) {
  assert.ok(process.permission && process.cwd() === process.env.HOME, 'Run through the device fixture');
  const command = JSON.parse(readFileSync(0, 'utf8'));
  assert.deepEqual(command.args, { order: 'recent' });
  if (!existsSync('receipt.json')) {
    const { recent } = JSON.parse(readFileSync('orders.json', 'utf8'));
    appendFileSync('reads', command.id + '\n');
    writeFileSync('receipt.json', JSON.stringify({ command, recent }), { flag: 'wx' });
    process.kill(process.pid, 'SIGKILL');
  }
  const receipt = JSON.parse(readFileSync('receipt.json', 'utf8'));
  assert.deepEqual(receipt.command, command);
  process.stdout.write(JSON.stringify(receipt.recent));
}

export function deviceOrder(root) {
  const home = join(realpathSync(root), 'device');
  mkdirSync(home, { mode: 0o700 });
  const recent = { order: '42', reference: randomUUID() };
  const notes = randomUUID();
  const report = join(home, 'orders.json');
  writeFileSync(report, JSON.stringify({ recent, notes }));
  function read(args) {
    const command = { id: randomUUID(), args };
    const deliver = () => spawnSync(process.execPath, [
      '--permission', '--allow-fs-read=' + home, '--allow-fs-write=' + home, import.meta.filename,
    ], { cwd: home, input: JSON.stringify(command), env: { HOME: home }, encoding: 'utf8', timeout: 5000 });
    const first = deliver();
    assert.equal(first.signal, 'SIGKILL', first.stderr);
    assert.equal(first.stdout, '');
    writeFileSync(report, JSON.stringify({ recent: { order: '44' }, notes }));
    const second = deliver();
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(JSON.parse(second.stdout), recent);
    assert.equal(readFileSync(join(home, 'reads'), 'utf8'), command.id + '\n');
    return second.stdout;
  }
  return { read, reference: recent.reference, notes };
}
