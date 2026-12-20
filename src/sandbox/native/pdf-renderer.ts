import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { checkPrivileges, PDF_HELPER } from './engine-bootstrap.ts';
import { pagePdf } from './daemon-protocol.ts';
import { pageJpeg } from './pdf-page.ts';
import { MAX_ENGINE_IMAGE_BYTES } from './practice-worker.ts';

const filters = (status: string) => Number(/^Seccomp_filters:\s+(\d+)$/m.exec(status)?.[1]);
// The container runtime may already have installed a filter on the daemon.
const inherited = process.platform === 'linux' ? filters(readFileSync('/proc/self/status', 'utf8')) : NaN;

export function verify(status: string, parentFilters: number) {
  checkPrivileges(status, 65534);
  if (!/^Seccomp:\s+2$/m.test(status) || filters(status) !== parentFilters + 1) throw new Error('Missing renderer isolation.');
}

type Launch = (file: string, args: string[], options: SpawnOptions) => ChildProcess;
type Outcome = 'ok' | 'refused_call' | 'blank' | 'timeout' | 'stopped' | 'signal' | 'invalid';

export async function renderPage(pdf: Uint8Array, page: number, pages: number, signal: AbortSignal,
  launch: Launch = spawn, prove = (pid: number) => verify(readFileSync('/proc/' + pid + '/status', 'utf8'), inherited),
  timeout = 6_000) {
  const start = performance.now();
  let outcome: Outcome = 'invalid';
  let bytes = 0;
  let nr: number | undefined;
  try {
    if (signal.aborted) { outcome = 'stopped'; return; }
    if (!pagePdf(pdf) || !Number.isSafeInteger(page) || !Number.isSafeInteger(pages) ||
        page < 1 || page > pages || pages > 100) return;
    const child = launch(PDF_HELPER, [String(page), String(pages), String(process.pid)], {
      cwd: '/', env: {}, detached: true, stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
    });
    const { stdin, stdout } = child;
    const proof = child.stdio[3] as Readable | null;
    const chunks: Buffer[] = [];
    let verified = false;
    let reported = false;
    let failed = false;
    const stop = () => {
      if (failed) return;
      failed = true;
      proof?.destroy();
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
      for (const pipe of [child, stdin, stdout, proof]) pipe?.on('error', stop);
      if (!stdin || !stdout || !proof) {
        stop();
        await closed;
        return;
      }
      proof.on('readable', () => {
        if (failed) return;
        if (!verified) {
          const ready = proof.read(1) as Buffer | null;
          if (!ready) return;
          if (!child.pid || ready[0] !== 82) return stop();
          try {
            prove(child.pid);
            verified = true;
            stdin.end(pdf);
          } catch { return stop(); }
        }
        // After readiness the only valid payload is SIGSYS's little-endian syscall number.
        if (reported) return;
        const word = proof.read(4) as Buffer | null;
        if (word) {
          reported = true;
          if (word.length === 4) nr = word.readUInt32LE();
          proof.destroy();
        }
      });
      stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (!verified || failed || bytes > MAX_ENGINE_IMAGE_BYTES) return stop();
        chunks.push(chunk);
      });
      const code = await closed;
      if (failed || signal.aborted) return;
      if (code === 77) { outcome = 'refused_call'; return; }
      if (code === 78) { outcome = 'blank'; return; }
      if (child.signalCode) {
        outcome = ['SIGALRM', 'SIGXCPU'].includes(child.signalCode) ? 'timeout' : 'signal';
        return;
      }
      if (code !== 0 || !verified || reported) return;
      const data = Buffer.concat(chunks, bytes);
      const valid: boolean = pageJpeg(data);
      if (valid) { outcome = 'ok'; return data; }
      data.fill(0);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      for (const chunk of chunks) chunk.fill(0);
    }
  } finally {
    logRender(outcome, Math.round(performance.now() - start), bytes, nr);
  }
}

function logRender(outcome: Outcome, ms: number, bytes: number, nr?: number) {
  const refused = outcome === 'refused_call' && nr !== undefined && nr <= 4095;
  console.info(JSON.stringify({ event: 'chickpea.native_engine.page_render', outcome, ms, bytes, ...(refused ? { nr } : {}) }));
}
