import assert from 'node:assert/strict';
import { spawn, type SpawnOptionsWithoutStdio } from 'node:child_process';

export const fixtureLauncher = {
  spawn: ((command: string, args: string[], options: SpawnOptionsWithoutStdio) => {
    assert.equal(command, '/usr/bin/setpriv');
    assert.deepEqual(args.slice(0, 7), [
      '--reuid=1000', '--regid=1000', '--clear-groups', '--inh-caps=-all',
      '--ambient-caps=-all', '--bounding-set=-all', '--no-new-privs',
    ]);
    assert.equal(options.uid, undefined);
    assert.equal(options.gid, undefined);
    return spawn(args[7]!, args.slice(8), options);
  }) as typeof spawn,
  async verify() {},
};
