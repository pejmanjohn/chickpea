// Selected only for the guarded QA rehearsal. No route, CLI, credentials or
// caller-supplied startup options. Use a fresh object for every probe.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { NativeEngine as Engine } from '../../src/sandbox/native/engine-worker.ts';
import { containerRef } from '../../src/sandbox/native/engine-timing.ts';
export { default, EngineOutbound, EngineOwner } from '../../src/sandbox/native/engine-worker.ts';

export class NativeEngine extends Engine {
  async exercise() {
    if (!this.ctx.id.name?.startsWith('log-probe/') || this.env.CHICKPEA_TENANCY !== 'standalone' ||
        !(Date.now() < Number(this.env.CHICKPEA_ENGINE_UNTIL))) throw new Error('Inactive probe.');
    const containerId = this.ctx.id.toString();
    const container = this.ctx.container;
    const markers = Array.from({ length: 5 }, () => crypto.randomUUID());
    const [host, path, query, header, stderr] = markers;
    const handler = this.ctx.exports.EngineOutbound({ props: { engine: 'codex', containerId } });
    await container.interceptAllOutboundHttp(handler);
    container.start({
      image: container.images.engine, enableInternet: false,
      entrypoint: ['/usr/local/bin/node', '--input-type=module', '-e', `
        console.error('${stderr}');
        const reply = await fetch('http://${host}.invalid/${path}?q=${query}', {
          method: 'PATCH', headers: { 'x-probe': '${header}' }, signal: AbortSignal.timeout(15000),
        });
        if (reply.status !== 520) process.exitCode = 1;
      `],
    });
    await container.setInactivityTimeout(30000);
    await container.monitor();
    return { markers, containerRef: containerRef(containerId) };
  }

  fault(marker) {
    return super.engineEgress({ get installationId() { throw new Error(marker); } });
  }
}

export class LogProbe extends WorkerEntrypoint {
  async fetch() {
    const object = this.env.ENGINE.getByName('log-probe/' + crypto.randomUUID());
    const result = await object.exercise();
    const marker = crypto.randomUUID();
    try { await object.fault(marker); }
    catch (error) {
      if (error.message === 'Companion failed.') {
        result.markers.push(marker);
        return Response.json(result);
      }
    }
    return new Response(null, { status: 500 });
  }
}
