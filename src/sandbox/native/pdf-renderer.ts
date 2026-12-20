import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { checkPrivileges, PDF_HELPER } from './engine-bootstrap.ts';
import { pagePdf } from './daemon-protocol.ts';
import { pageJpeg } from './pdf-page.ts';
import { MAX_ENGINE_IMAGE_BYTES } from './practice-worker.ts';

function verify(pid: number) {
  const status = readFileSync('/proc/' + pid + '/status', 'utf8');
  checkPrivileges(status, 65534);
  if (!/^Seccomp:\s+2$/m.test(status)) throw new Error('Missing renderer isolation.');
}

type Launch = (file: string, args: string[], options: SpawnOptions) => ChildProcess;

export async function renderPage(pdf: Uint8Array, page: number, pages: number, signal: AbortSignal,
  launch: Launch = spawn, prove = verify, timeout = 6_000) {
  if (signal.aborted || !pagePdf(pdf) || !Number.isSafeInteger(page) || !Number.isSafeInteger(pages) ||
      page < 1 || page > pages || pages > 100) return;
  const child = launch(PDF_HELPER, [String(page), String(pages), String(process.pid)], {
    cwd: '/', env: {}, detached: true, stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
  });
  const { stdin, stdout } = child;
  const proof = child.stdio[3] as Readable | null;
  let size = 0;
  const chunks: Buffer[] = [];
  let verified = false;
  let failed = false;
  const stop = () => {
    failed = true;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch { child.kill('SIGKILL'); }
    }
  };
  const closed = new Promise<number | null>(resolve => child.once('close', resolve));
  const timer = setTimeout(stop, timeout);
  signal.addEventListener('abort', stop, { once: true });
  try {
    for (const pipe of [child, stdin, stdout, proof]) pipe?.on('error', stop);
    if (!stdin || !stdout || !proof) {
      stop();
      await closed;
      return;
    }
    proof.once('data', (chunk: Buffer) => {
      if (failed || !child.pid || chunk.length !== 1 || chunk[0] !== 82) return stop();
      try {
        prove(child.pid);
        verified = true;
        stdin.end(pdf);
      } catch { stop(); }
    });
    stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (!verified || failed || size > MAX_ENGINE_IMAGE_BYTES) return stop();
      chunks.push(chunk);
    });
    const code = await closed;
    if (code !== 0 || !verified || failed || signal.aborted) return;
    const data = Buffer.concat(chunks, size);
    const valid: boolean = pageJpeg(data);
    if (valid) return data;
    data.fill(0);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    for (const chunk of chunks) chunk.fill(0);
  }
}
