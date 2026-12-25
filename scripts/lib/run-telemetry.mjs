import { execFile } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { telemetryPage } from './request-diagnostics.mjs';

const execute = promisify(execFile);
const command = ['o11y', 'telemetry', 'query', '--body'];
const sliceMs = 5 * 60_000;

async function query(body) {
  const { stdout } = await execute('cf', [...command, JSON.stringify(body)], {
    timeout: 30_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, DO_NOT_TRACK: '1' },
  });
  return JSON.parse(stdout);
}

function page(worker, key, refs, timeframe, offset) {
  const filter = (key, value, operation = 'eq') => ({ key, type: 'string', operation, value });
  // Egress and presentation logs can be JSON strings. Always verify the
  // parsed reference locally, even for hits on an indexed field.
  return telemetryPage(timeframe, [
    filter('$metadata.service', worker),
    { kind: 'group', filterCombination: 'or', filters: refs.flatMap(ref => [
      filter(key, ref), filter('message', ref, 'includes'), filter('$metadata.message', ref, 'includes'),
    ]) },
  ], offset);
}

function parseLine(event) {
  const source = event.source;
  if (source?.event || source?.runRef || source?.flueSubmissionRef) return source;
  const message = typeof source === 'string' ? source : source?.message ?? event.$metadata?.message;
  if (typeof message !== 'string') return;
  const prefix = '[chickpea] Slack presentation finalized ';
  try {
    return message.startsWith(prefix)
      ? { ...JSON.parse(message.slice(prefix.length)), event: 'presentation.finalized' }
      : JSON.parse(message);
  } catch { return; }
}

async function readPage(body, read, pause) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await read(body);
      const result = response?.result ?? response;
      if (response?.success !== false && result?.run?.status === 'COMPLETED' && Array.isArray(result.events?.events)) {
        return { events: result.events.events, sampled: result.statistics?.abr_level > 1 };
      }
    } catch (error) {
      // cf may include arbitrary response text and coordinates on stderr.
      if (error?.code === 'ENOENT' || /authenticat|not logged in|cf auth login|unauthorized|account id|\b401\b/i.test(error?.stderr)) {
        return { problem: 'no_session' };
      }
    }
    if (attempt < 2) await pause(250 * 2 ** attempt);
  }
  return { problem: 'unreadable' };
}

function* slices({ from, to }) {
  for (let start = from; start < to; start += sliceMs) yield { from: start, to: Math.min(start + sliceMs, to) };
}

export function runTelemetry(window, { readTelemetry = query, pause = wait } = {}) {
  const gaps = [];
  const seen = new Set();
  let unavailable = false;
  async function collect(worker, key, refs, accept) {
    for (const slice of slices(window)) {
      const gap = reason => gaps.push({ worker, key, ...slice, reason });
      const cursors = new Set();
      let offset;
      do {
        if (unavailable) { gap('no_session'); break; }
        const body = page(worker, key, refs, slice, offset);
        const { events, problem, sampled } = await readPage(body, readTelemetry, pause);
        if (problem) {
          unavailable = problem === 'no_session';
          gap(problem);
          break;
        }
        if (sampled) gap('sampled');
        for (const event of events) {
          const service = event?.$metadata?.service ?? event?.$workers?.scriptName;
          if (!event || (service && service !== worker)) continue;
          const line = parseLine(event);
          if (!refs.includes(line?.[key])) continue;
          const time = event.timestamp;
          if (!Number.isSafeInteger(time)) { gap('invalid_timestamp'); continue; }
          if (time < slice.from || time > slice.to) continue;
          const id = event.$metadata?.id;
          if (typeof id === 'string' && id) {
            if (seen.has(worker + '/' + id)) continue;
            seen.add(worker + '/' + id);
          }
          accept(line, worker, time);
        }
        if (events.length < body.limit) break;
        offset = events.at(-1)?.$metadata?.id;
        if (typeof offset !== 'string' || !offset || cursors.has(offset) || cursors.size >= 99) {
          gap('page_limit');
          break;
        }
        cursors.add(offset);
      } while (offset);
    }
  }
  function queries(worker, companion, runRef, refs) {
    if (!unavailable) return [];
    const commands = [];
    for (const slice of slices(window)) {
      const add = body => commands.push(`cf ${command.join(' ')} '${JSON.stringify(body)}'`);
      add(page(worker, 'runRef', [runRef], slice));
      for (const name of [worker, companion]) {
        add(page(name, 'flueSubmissionRef', refs.length ? refs : ['<flueSubmissionRef>'], slice));
      }
    }
    return commands;
  }
  return { gaps, collect, queries };
}
