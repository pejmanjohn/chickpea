import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { docker } from './offline-codex.mjs';

function inspectLaunch(path, action, identity) {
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
  const destroyed = docker('events', '--since', launch.since, '--until', now, '--filter', 'type=container',
    '--filter', label, '--filter', 'event=destroy', '--format', '{{.Actor.ID}}').split('\n').filter(Boolean).sort();
  if (destroyed.length !== 2) return 'unproven';
  if (!isDeepStrictEqual(destroyed, launch.ids)) return 'wrong-containers';
  for (const id of destroyed) {
    const result = spawnSync('docker', ['container', 'inspect', id], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /No such (object|container)/i);
  }
  return 'removed';
}

if (import.meta.main) {
  const [path, action] = process.argv.slice(2);
  console.log(inspectLaunch(path, action, JSON.parse(readFileSync(0, 'utf8'))));
}

export function replacementObserver(root) {
  const path = root + '/launch.json';
  const reports = [];
  function observe(action, { hostId, instanceId, submissionId }) {
    return execFileSync(process.execPath, [import.meta.filename, path, action], {
      input: JSON.stringify({ hostId, instanceId, submissionId }), encoding: 'utf8', timeout: 7000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, DO_NOT_TRACK: '1' },
    }).trim();
  }
  return {
    record(job, created) {
      assert.equal(observe('record', job), 'recorded');
      assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).ids, created.toSorted());
    },
    removed(job) {
      const verdict = observe('check', job);
      reports.push(verdict);
      return verdict === 'removed';
    },
    async remove(service, held, call, until) {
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
      assert.deepEqual(outcomes, ['present', 'missing', 'wrong-job', 'wrong-daemon', 'wrong-containers', 'unproven', 'removed']);
      return outcomes;
    },
  };
}
