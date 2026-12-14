import assert from 'node:assert/strict';
import { tracingChannel } from 'node:diagnostics_channel';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

import { scopedObjectName, splitInstallationObjectName } from '../../../src/config/installation-scope.ts';
import { TAG_STATE_INSTANCE } from '../../../src/config/state-rpc.ts';

export function managedRuntime(options, resourcePersistencePath) {
  const pids = new Set();
  let mf;
  let namespace;
  let workerd;
  let requests = 0;

  async function start() {
    const channel = tracingChannel('child_process.spawn').end;
    const children = [];
    const observe = ({ process }) => {
      if (process.spawnargs[1] === 'serve' && process.spawnargs.includes('--binary')) children.push(process);
    };
    if (resourcePersistencePath) channel.subscribe(observe);
    try {
      mf = new Miniflare(convertV4MiniflareOptions({ ...options, resourcePersistencePath }));
      namespace = mf.getDurableObjectNamespace('STATE');
      await namespace;
    } finally {
      if (resourcePersistencePath) channel.unsubscribe(observe);
    }
    if (resourcePersistencePath) {
      assert.equal(children.length, 1);
      [workerd] = children;
      assert.ok(workerd.pid && !pids.has(workerd.pid));
      assert.equal(workerd.exitCode, null);
      assert.equal(workerd.signalCode, null);
      pids.add(workerd.pid);
    }
  }

  async function files() {
    return { runs: await mf.listDurableObjectIds('STATE'), accounts: await mf.listDurableObjectIds('TAG_STATE') };
  }

  return {
    start,
    get boots() { return pids.size; },
    get requests() { return requests; },
    async fetch(name, url, init) {
      requests++;
      const state = await namespace;
      return state.get(state.idFromName(name)).fetch(url, init);
    },
    async replace(names, whileStopped) {
      const previous = await files();
      const runs = await namespace;
      const accounts = await mf.getDurableObjectNamespace('TAG_STATE');
      for (const name of Array.isArray(names) ? names : [names]) {
        const account = scopedObjectName(splitInstallationObjectName(name).scope, TAG_STATE_INSTANCE);
        assert.ok(previous.runs.includes(String(runs.idFromName(name))));
        assert.ok(previous.accounts.includes(String(accounts.idFromName(account))));
      }
      assert.equal(workerd.exitCode, null);
      assert.equal(workerd.signalCode, null);
      await mf.dispose();
      assert.equal(workerd.signalCode, 'SIGKILL');
      await whileStopped?.();
      await start();
      assert.deepEqual(await files(), previous);
    },
    async close() { await mf?.dispose(); },
  };
}
