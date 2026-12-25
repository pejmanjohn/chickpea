import { execFile } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { telemetryPage } from './request-diagnostics.mjs';

const execute = promisify(execFile);
const command = ['o11y', 'telemetry', 'query', '--body'];
const sliceMs = 6 * 60 * 60_000;
const iso = time => new Date(time).toISOString();

async function query(body) {
  const { stdout } = await execute('cf', [...command, JSON.stringify(body)], {
    timeout: 5000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, DO_NOT_TRACK: '1' },
  });
  return JSON.parse(stdout);
}

function page(worker, key, refs, timeframe, offset) {
  const filter = (key, value, operation = 'eq') => ({ key, type: 'string', operation, value });
  const service = filter('$metadata.service', worker);
  if (key === 'worker') return { ...telemetryPage(timeframe, [service]), limit: 1 };
  // Egress and presentation logs can be JSON strings. Always verify the
  // parsed reference locally, even for hits on an indexed field.
  return telemetryPage(timeframe, [
    service,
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

function* slices({ from, to }) {
  for (let start = from; start < to; start += sliceMs) yield { from: start, to: Math.min(start + sliceMs, to) };
}

export function runTelemetry(window, { readTelemetry = query, pause = wait, stderr }) {
  const gaps = [];
  const seen = new Set();
  let unavailable = false;
  let consecutiveFailures = 0;

  async function read(worker, key, body) {
    const slice = body.timeframe;
    const gap = reason => gaps.push({ worker, key, ...slice, reason });
    if (unavailable || consecutiveFailures >= 2) {
      gap(unavailable ? 'no_session' : 'stopped_after_failures');
      return;
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      stderr(`Reading ${worker} ${key} from ${iso(slice.from)} to ${iso(slice.to)} (attempt ${attempt})\n`);
      let problem;
      try {
        const response = await readTelemetry(body);
        const result = response?.result ?? response;
        if (response?.success === false || (result?.run?.status && result.run.status !== 'COMPLETED')) problem = 'api_status';
        else if (result?.run?.status !== 'COMPLETED' || !Array.isArray(result.events?.events)) problem = 'bad_output';
        else {
          consecutiveFailures = 0;
          if (result.statistics?.abr_level > 1) gap('sampled');
          return result.events.events;
        }
      } catch (error) {
        // Never echo the command, response body or cf's stderr.
        if (error?.code === 'ENOENT' || /authenticat|not logged in|cf auth login|unauthorized|account id|\b401\b/i.test(error?.stderr)) {
          unavailable = true;
          gap('no_session');
          return;
        }
        problem = error?.killed || error?.code === 'ETIMEDOUT' ? 'timeout'
          : error instanceof SyntaxError || error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'bad_output' : 'exit_nonzero';
      }
      stderr(`Read failed (${problem}).\n`);
      if (attempt === 3) { consecutiveFailures++; gap(problem); }
      else await pause(250 * 2 ** (attempt - 1));
    }
  }

  const matches = (event, worker) => (event?.$metadata?.service ?? event?.$workers?.scriptName) === worker;
  async function hasWorkerLogs(worker) {
    const events = await read(worker, 'worker', page(worker, 'worker', [], window));
    // Existence only. Do not parse or retain unrelated log content.
    return events?.some(event => matches(event, worker) && event.timestamp >= window.from && event.timestamp <= window.to);
  }

  async function collect(worker, key, refs, accept) {
    async function visit(slice) {
      const cursors = new Set();
      let offset;
      do {
        const body = page(worker, key, refs, slice, offset);
        const events = await read(worker, key, body);
        if (!events) return;
        // Narrow full results. Keep cursor paging for dense bursts, including
        // hundreds of records sharing a single millisecond.
        if (!offset && events.length >= body.limit && slice.to - slice.from > 60_000) {
          const mid = Math.floor((slice.from + slice.to) / 2);
          await visit({ from: slice.from, to: mid });
          await visit({ from: mid, to: slice.to });
          return;
        }
        for (const event of events) {
          if (!matches(event, worker)) continue;
          const line = parseLine(event);
          if (!refs.includes(line?.[key])) continue;
          const time = event.timestamp;
          if (!Number.isSafeInteger(time)) { gaps.push({ worker, key, ...slice, reason: 'invalid_timestamp' }); continue; }
          // Adjacent slices can both return the shared endpoint, even without an event id.
          if (time < slice.from || time > slice.to || (time === slice.to && time < window.to)) continue;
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
          gaps.push({ worker, key, ...slice, reason: 'page_limit' });
          return;
        }
        cursors.add(offset);
      } while (offset);
    }
    for (const slice of slices(window)) await visit(slice);
  }
  function queries(worker, companion, runRefs, refs) {
    if (!unavailable) return [];
    const commands = [];
    for (const slice of slices(window)) {
      const add = body => commands.push(`cf ${command.join(' ')} '${JSON.stringify(body)}'`);
      add(page(worker, 'runRef', runRefs, slice));
      for (const name of [worker, companion]) {
        add(page(name, 'flueSubmissionRef', refs.length ? refs : ['<flueSubmissionRef>'], slice));
      }
    }
    return commands;
  }
  return { gaps, collect, queries, hasWorkerLogs };
}
