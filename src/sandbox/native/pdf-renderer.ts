import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { checkPrivileges, PDF_HELPER } from './engine-bootstrap.ts';
import { pagePdf } from './daemon-protocol.ts';
import { pageJpeg, type PageOutcome, type PageResult } from './pdf-page.ts';
import { MAX_ENGINE_IMAGE_BYTES } from './practice-worker.ts';

const filters = (status: string) => Number(/^Seccomp_filters:\s+(\d+)$/m.exec(status)?.[1]);
// The container runtime may already have installed a filter on the daemon.
const prove = (pid: number) =>
  verify(readFileSync('/proc/' + pid + '/status', 'utf8'), filters(readFileSync('/proc/self/status', 'utf8')));

export function verify(status: string, parentFilters: number) {
  checkPrivileges(status, 65534);
  if (!/^Seccomp:\s+2$/m.test(status) || filters(status) !== parentFilters + 1) throw new Error('Missing renderer isolation.');
}

type Launch = (file: string, args: string[], options: SpawnOptions) => ChildProcess;
type Outcome = PageOutcome;
// Fixed statuses from engine-image/pdf-page.c.
const EXITS: Partial<Record<number, Outcome>> = { 77: 'refused_call', 78: 'blank', 79: 'no_memory' };

export async function renderPage(pdf: Uint8Array, page: number, pages: number, signal: AbortSignal,
  launch: Launch = spawn, proof = prove, timeout = 6_000, report?: (result: PageResult) => void) {
  const start = performance.now();
  let outcome: Outcome = 'invalid';
  let bytes = 0;
  let nr: number | undefined;
  let code: number | null = null;
  try {
    if (signal.aborted) { outcome = 'stopped'; return; }
    if (!pagePdf(pdf) || !Number.isSafeInteger(page) || !Number.isSafeInteger(pages) ||
        page < 1 || page > pages || pages > 100) return;
    const child = launch(PDF_HELPER, [String(page), String(pages), String(process.pid)], {
      cwd: '/', env: {}, detached: true, stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
    });
    const { stdin, stdout } = child;
    const ready = child.stdio[3] as Readable | null;
    const chunks: Buffer[] = [];
    let verified = false;
    let reported = false;
    let failed = false;
    const stop = () => {
      if (failed) return;
      failed = true;
      ready?.destroy();
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch { child.kill('SIGKILL'); }
      }
    };
    const cancel = () => { if (!failed) outcome = 'stopped'; stop(); };
    const closed = new Promise<number | null>(resolve => child.once('close', resolve));
    const timer = setTimeout(() => { if (!failed) outcome = 'timeout'; stop(); }, timeout);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      for (const pipe of [child, stdin, stdout, ready]) pipe?.on('error', stop);
      if (!stdin || !stdout || !ready) {
        stop();
        await closed;
        return;
      }
      ready.on('readable', () => {
        if (failed) return;
        if (!verified) {
          const byte = ready.read(1) as Buffer | null;
          if (!byte) return;
          if (!child.pid || byte[0] !== 82) return stop();
          try {
            proof(child.pid);
            verified = true;
            stdin.end(pdf);
          } catch {
            outcome = 'unproven';
            return stop();
          }
        }
        // After readiness the only valid payload is SIGSYS's little-endian syscall number.
        if (reported) return;
        const word = ready.read(4) as Buffer | null;
        if (word) {
          reported = true;
          if (word.length === 4) nr = word.readUInt32LE();
          ready.destroy();
        }
      });
      stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (!verified || failed || bytes > MAX_ENGINE_IMAGE_BYTES) return stop();
        chunks.push(chunk);
      });
      code = await closed;
      if (failed || signal.aborted) return;
      if (child.signalCode) {
        outcome = ['SIGALRM', 'SIGXCPU'].includes(child.signalCode) ? 'timeout' : 'signal';
        return;
      }
      if (code !== 0) { outcome = (code !== null && EXITS[code]) || (verified ? 'invalid' : 'no_ready'); return; }
      if (!verified) { outcome = 'no_ready'; return; }
      if (reported) return;
      const data = Buffer.concat(chunks, bytes);
      const valid: boolean = pageJpeg(data);
      if (valid) { outcome = 'ok'; return data; }
      outcome = 'bad_output';
      data.fill(0);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      for (const chunk of chunks) chunk.fill(0);
    }
  } finally {
    const result = logRender(outcome, Math.round(performance.now() - start), bytes, code, nr);
    report?.(result);
  }
}

function logRender(outcome: Outcome, ms: number, bytes: number, code: number | null, nr?: number): PageResult {
  const exited = code !== null && Number.isInteger(code) && code > 0 && code <= 255;
  const refused = outcome === 'refused_call' && nr !== undefined && nr <= 4095;
  const result = { outcome, ms, bytes, ...(exited ? { code } : {}), ...(refused ? { nr } : {}) };
  console.info(JSON.stringify({ event: 'chickpea.native_engine.page_render', ...result }));
  return result;
}
