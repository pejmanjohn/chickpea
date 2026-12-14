import assert from 'node:assert/strict';
import { tracingChannel } from 'node:diagnostics_channel';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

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
    async replace(name, whileStopped) {
      const previous = await files();
      assert.ok(previous.runs.includes(String((await namespace).idFromName(name))));
      assert.ok(previous.accounts.length);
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
