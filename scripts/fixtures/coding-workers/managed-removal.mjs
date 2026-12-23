import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { docker } from './offline-codex.mjs';

function inspectLaunch(path, action, identity, cutoff) {
  const [daemon, now] = docker('info', '--format', '{{.ID}} {{.SystemTime}}').split(' ');
  assert.ok(daemon && Number.isFinite(Date.parse(now)));
  const label = 'label=chickpea.private-turn=' + identity.submissionId;
  const present = () => docker('ps', '-aq', '--no-trunc', '--filter', label).split('\n').filter(Boolean).sort();
  if (action === 'record') {
    const ids = present();
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);
    for (const id of ids) {
      assert.match(id, /^[a-f0-9]{64}$/);
      assert.equal(docker('inspect', '-f', '{{.State.Status}}', id), 'running');
    }
    writeFileSync(path, JSON.stringify({ identity, ids, daemon, since: now }), { flag: 'wx', mode: 0o600, flush: true });
    return 'recorded';
  }

  let launch;
  try {
    launch = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    throw error;
  }
  if (launch.daemon !== daemon) return 'wrong-daemon';
  if (!isDeepStrictEqual(launch.identity, identity)) return 'wrong-job';
  if (present().length) return 'present';
  const destroyed = docker('events', '--since', cutoff ?? launch.since, '--until', now, '--filter', 'type=container',
    '--filter', label, '--filter', 'event=destroy', '--format', '{{.Actor.ID}}').split('\n').filter(Boolean).sort();
  const receipt = path + '.removed';
  const proof = { version: 1, launch };
  // The fault narrows the query window. Only the actual event result selects replay.
  if (cutoff) assert.deepEqual(destroyed, []);
  if (!destroyed.length) {
    let saved;
    try {
      saved = JSON.parse(readFileSync(receipt, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return 'unproven';
      if (error instanceof SyntaxError) return 'invalid-receipt';
      throw error;
    }
    if (!isDeepStrictEqual(saved, proof)) return 'wrong-receipt';
  } else {
    if (destroyed.length !== 2) return 'unproven';
    if (!isDeepStrictEqual(destroyed, launch.ids)) return 'wrong-containers';
  }
  for (const id of launch.ids) {
    const result = spawnSync('docker', ['container', 'inspect', id], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /No such (object|container)/i);
  }
  if (action === 'interrupt') {
    assert.equal(destroyed.length, 2);
    writeFileSync(receipt + '.tmp', JSON.stringify(proof), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(receipt + '.tmp', receipt);
    process.kill(process.pid, 'SIGKILL');
  }
  return destroyed.length ? 'removed' : 'replayed';
}

if (import.meta.main) {
  const [path, action, cutoff] = process.argv.slice(2);
  console.log(inspectLaunch(path, action, JSON.parse(readFileSync(0, 'utf8')), cutoff));
}

export function replacementObserver(root, scenario) {
  const path = root + '/' + scenario + '.json';
  const receipt = path + '.removed';
  const reports = [];
  let interrupt = false;
  let cutoff;
  let original;
  function observe(action, { hostId, instanceId, submissionId }) {
    const args = [import.meta.filename, path, action];
    if (cutoff) args.push(cutoff);
    const result = spawnSync(process.execPath, args, {
      input: JSON.stringify({ hostId, instanceId, submissionId }), encoding: 'utf8', timeout: 7000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, DO_NOT_TRACK: '1' },
    });
    assert.ifError(result.error);
    if (action === 'interrupt') {
      assert.equal(result.signal, 'SIGKILL', result.stderr);
      assert.equal(result.stdout, '');
      renameSync(receipt, receipt + '.original');
      cutoff = docker('info', '--format', '{{.SystemTime}}');
      interrupt = false;
      return 'interrupted';
    }
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  return {
    record(job, created) {
      assert.equal(observe('record', job), 'recorded');
      assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).ids, created.toSorted());
    },
    removed(job) {
      const verdict = observe(interrupt ? 'interrupt' : 'check', job);
      reports.push(verdict);
      if (verdict === 'interrupted') return undefined;
      if (verdict === 'replayed') {
        assert.equal(job.generation, 2);
        return true;
      }
      return verdict === 'removed';
    },
    async remove(service, held, call, until, afterReceipt) {
      const [worker, sidecar] = service.ledger.created;
      const pending = async (expected) => {
        const start = reports.length;
        await until(() => {
          service.assertHealthy();
          return reports.length > start;
        }, 'a replacement observer to check removal');
        assert.equal(reports[start], expected);
        assert.deepEqual(await call('pass'), held);
        assert.deepEqual(service.credits, []);
      };
      docker('rm', '-v', sidecar);
      await pending('present');
      assert.equal(docker('inspect', '-f', '{{.State.Status}}', worker), 'exited');
      docker('rm', '-v', worker);
      if (afterReceipt) {
        interrupt = true;
        await pending('interrupted');
        await pending('unproven');
        assert.equal(service.job.generation, 1);
        assert.ok(service.checks.includes(undefined));
        await afterReceipt();
        await pending('unproven');
        const launch = JSON.parse(readFileSync(path, 'utf8'));
        original = readFileSync(receipt + '.original', 'utf8');
        assert.deepEqual(JSON.parse(original), { version: 1, launch });
        writeFileSync(receipt, original.slice(0, -1), { mode: 0o600 });
        await pending('invalid-receipt');
        const mismatches = [
          { version: 2, launch },
          { launch: { ...launch, daemon: 'other' } },
          { launch: { ...launch, ids: [worker, '0'.repeat(64)].sort() } },
          { launch: { ...launch, identity: { ...launch.identity, instanceId: 'other' } } },
          { launch: { ...launch, since: cutoff } },
        ];
        for (const mismatch of mismatches) {
          writeFileSync(receipt, JSON.stringify({ version: 1, ...mismatch }));
          await pending('wrong-receipt');
        }
        renameSync(receipt + '.original', receipt);
        return;
      }
      renameSync(path, path + '.original');
      await pending('missing');
      const launch = JSON.parse(readFileSync(path + '.original', 'utf8'));
      const altered = async (fields, expected) => {
        writeFileSync(path, JSON.stringify({ ...launch, ...fields }), { mode: 0o600 });
        await pending(expected);
      };
      await altered({ identity: { ...launch.identity, hostId: 'other' } }, 'wrong-job');
      await altered({ daemon: 'other' }, 'wrong-daemon');
      await altered({ ids: [worker, '0'.repeat(64)].sort() }, 'wrong-containers');
      await altered({ since: docker('info', '--format', '{{.SystemTime}}') }, 'unproven');
      renameSync(path + '.original', path);
    },
    outcomes() {
      const outcomes = reports.filter((value, index) => value !== reports[index - 1]);
      if (scenario === 'observer-receipt') {
        assert.deepEqual(outcomes, ['present', 'interrupted', 'unproven', 'invalid-receipt', 'wrong-receipt', 'replayed']);
        assert.ok(reports.filter((report) => report === 'replayed').length >= 2);
        assert.equal(readFileSync(receipt, 'utf8'), original);
      } else {
        assert.deepEqual(outcomes, ['present', 'missing', 'wrong-job', 'wrong-daemon', 'wrong-containers', 'unproven', 'removed']);
      }
      return outcomes;
    },
  };
}
