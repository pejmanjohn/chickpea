import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { prepareExecution } from '../src/sandbox/native/daemon.ts';
import { EngineTiming } from '../src/sandbox/native/engine-timing.ts';
import { fixtureLauncher } from './fixtures/claude-code/launcher.ts';
import { jobFor, setup, startCommand, turn } from './fixtures/engine-container.ts';

for (const mode of ['observe', 'no-refresh']) {
  test('measure prepare and claim with the SDK fixture in ' + mode, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'engine-speed-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const binary = join(dir, 'claude');
    const fake = join(import.meta.dirname, 'fixtures/claude-code/fake-cli.mjs');
    writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath}' '${fake}' '${mode}' '${dir}/report' "$@"\n`, { mode: 0o755 });
    const timing = new EngineTiming();
    const released = Promise.withResolvers<number>();
    const start = timing.start.bind(timing);
    t.mock.method(timing, 'start', (...args: Parameters<typeof start>) => {
      if (args[1] === 'input_released') released.resolve(performance.now());
      return start(...args);
    });
    const f = setup(t, (launch, entry) => prepareExecution({
      ...launch, ...fixtureLauncher, binary, timing, home: join(dir, 'home'), sweep: () => true,
      uid: process.getuid!(), gid: process.getgid!(), caFile: '/etc/ssl/cert.pem',
    }, entry));
    // Fixed local stand-ins for platform setup, a readiness probe and owner RPC.
    const { api, state } = f.container;
    api.interceptAllOutboundHttp = api.interceptOutboundHttps = api.setInactivityTimeout = () => wait(10);
    state.beforeFetch = async body => { if (body === '{}') await wait(30); };
    const owner = f.deps.owner('');
    f.deps.owner = () => ({ ...owner, async claim(...args) { await wait(10); return owner.claim(...args); } });
    const at = performance.now();
    assert.ok((await f.link({ op: 'prepare', turn, engine: 'claude-code', readyBy: f.clock.now + 15_000 })).ok);
    const parked = performance.now();
    const job = jobFor();
    const claim = performance.now();
    assert.ok((await f.link({ op: 'claim', turn, request: { job, command: startCommand } })).ok);
    const input = await Promise.race([released.promise, wait(5000, 0, { ref: false })]);
    assert.ok(input > claim);
    t.diagnostic(JSON.stringify({ mode, prepare: parked - at, claim: input - claim }));
    await f.progress(job, { kind: 'stop' });
    await f.progress(job, { kind: 'erase' });
  });
}
