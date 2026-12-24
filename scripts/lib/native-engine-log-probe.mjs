import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { requireState } from './native-engine-readback.mjs';
import { telemetryPage } from './request-diagnostics.mjs';
import { writePrivateJson } from './upgrade-receipt.mjs';

// Container stderr may be attributed to a different service. Check every
// field of every event, retaining only request IDs for the positive control.
export async function checkStoredLogs({ api, timeframe, name, markers, containerRef }) {
  const failures = new Set();
  const requests = new Set();
  const seen = new Set();
  let offset;
  do {
    const body = telemetryPage(timeframe, [], offset);
    const result = await api('/workers/observability/telemetry/query', 'POST', { body: JSON.stringify(body) });
    const events = result?.events?.events;
    requireState(result?.run?.status === 'COMPLETED' && Array.isArray(events) && [0, 1].includes(result.statistics?.abr_level),
      'Stored telemetry incomplete or sampled.');
    for (const event of events) {
      const raw = JSON.stringify(event).toLowerCase();
      requireState(!markers.some(marker => raw.includes(marker)), 'Private marker found in stored telemetry.');
      const id = event.$metadata?.requestId ?? event.$workers?.requestId;
      if (!id || (event.$metadata?.service ?? event.$workers?.scriptName) !== name) continue;
      let line = event.source;
      const message = line?.message ?? event.$metadata?.message;
      if (!line?.event && typeof message === 'string') {
        try { line = JSON.parse(message); } catch { /* A structured event can have a display message. */ }
      }
      if (line?.path !== 'other') continue;
      if (line.event === 'chickpea.codex.failure' && line.reason === 'denied_request' && line.containerRef === containerRef) failures.add(id);
      if (line.component === 'engine_egress' && line.event === 'request' && line.method === 'PATCH' &&
          line.decision === 'denied_request' && line.status === 520) requests.add(id);
    }
    if (events.length < body.limit) break;
    offset = events.at(-1)?.$metadata?.id;
    requireState(offset && !seen.has(offset) && seen.size < 99, 'Stored telemetry incomplete at page limit.');
    seen.add(offset);
  } while (offset);
  requireState([...failures].some(id => requests.has(id)), 'Companion denial missing for this probe.');
}

export async function probeLogs({ directory, account, api, name, fence }) {
  const { getPlatformProxy } = await import('wrangler');
  const configPath = join(directory, 'probe.json');
  writePrivateJson(configPath, { name: 'companion-log-probe', account_id: account, compatibility_date: '2026-09-30',
    services: [{ binding: 'PROBE', service: name, entrypoint: 'LogProbe', remote: true }] });
  fence();
  const proxy = await getPlatformProxy({ configPath, persist: false, envFiles: [] });
  const from = Date.now() - 2000;
  let result;
  try {
    fence();
    const response = await proxy.env.PROBE.fetch('https://probe.invalid/', { signal: AbortSignal.timeout(90000) });
    requireState(response.ok, 'Companion fixture failed.');
    result = await response.json();
  } finally { await proxy.dispose(); }
  const { markers, containerRef } = result;
  requireState(/^container_[a-f0-9]{24}$/.test(containerRef) && Array.isArray(markers) && markers.length === 6 &&
    new Set(markers).size === 6 && markers.every(m => /^[a-f0-9-]{36}$/.test(m)), 'Invalid fixture reply.');
  const timeframe = { from, to: Date.now() + 5000 };
  await wait(60000); // Allow ingestion even when the positive control arrives first.
  await checkStoredLogs({ api, name, timeframe, markers, containerRef });
}
