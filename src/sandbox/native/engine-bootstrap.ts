import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

const ROOT = '/opt/chickpea/engine';
export const CLAUDE_VERSION = '2.1.345';
export const CODEX_VERSION = '0.179.0';
export const CODEX_BINARY = ROOT + '/codex/bin/codex';
export const CLAUDE_BINARY = ROOT + '/claude/claude';
export const CONTAINER_CA = '/etc/cloudflare/certs/cloudflare-containers-ca.crt';
export const BUNDLE = '/etc/ssl/certs/ca-certificates.crt';
const SYSTEM = '/etc/ssl/certs/ca-certificates.system.crt';
export const PDF_HELPER = ROOT + '/pdf-page';
export const ENGINE_UID = 1000;
const KILL = '/usr/bin/kill';
export const SETPRIV = '/usr/bin/setpriv';
export const DROP = [
  `--reuid=${ENGINE_UID}`, `--regid=${ENGINE_UID}`, '--clear-groups', '--inh-caps=-all',
  '--ambient-caps=-all', '--bounding-set=-all', '--no-new-privs',
] as const;

export function cleanupArgs(pids: string[]) {
  if (!pids.length || pids.some(pid => !/^[1-9]\d*$/.test(pid))) throw new Error('Invalid engine process.');
  return [...DROP, KILL, '-KILL', '--', ...pids];
}

export function consumeKey(env: NodeJS.ProcessEnv) {
  const key = env.CHICKPEA_ENGINE_KEY;
  delete env.CHICKPEA_ENGINE_KEY;
  if (!key || !/^[0-9a-f]{64}$/.test(key)) throw new Error('Invalid engine key.');
  return key;
}

export function checkImage(
  platform = process.platform, uid = process.getuid?.(),
  inspect = (path: string) => lstatSync(path), read = (path: string) => readFileSync(path, 'utf8'),
) {
  if (platform !== 'linux' || uid !== 0) throw new Error('Expected a root daemon on Linux.');
  const marker = ROOT + '/image-id';
  for (const file of [marker, PDF_HELPER, ROOT + '/daemon.mjs', CLAUDE_BINARY, CODEX_BINARY, SETPRIV, KILL, '/usr/bin/stat', SYSTEM]) {
    let path = '';
    for (const part of file.slice(1).split('/')) {
      path += '/' + part;
      const stat = inspect(path);
      if (stat.uid !== 0 || (stat.mode & 0o022) || !(path === file ? stat.isFile() : stat.isDirectory())) {
        throw new Error('Unsafe engine image.');
      }
    }
  }
  if (read(marker) !== 'chickpea-native-engine-v2\n') throw new Error('Wrong engine image.');
}

export async function trustContainerCA(
  read = (path: string) => readFileSync(path, 'utf8'),
  install = (contents: string) => {
    writeFileSync(BUNDLE + '.tmp', contents, { flag: 'wx', mode: 0o644 });
    renameSync(BUNDLE + '.tmp', BUNDLE);
  },
  pause: () => Promise<void> = () => wait(100),
) {
  const system = read(SYSTEM);
  const deadline = Date.now() + 10_000;
  for (let attempt = 0; attempt < 100 && Date.now() < deadline; attempt++) {
    let ca: string | undefined;
    try {
      const cert = new X509Certificate(read(CONTAINER_CA));
      if (cert.ca) ca = cert.toString().trim();
    } catch {
      // The platform can still be mounting the per-container certificate.
    }
    if (ca) {
      install(system.includes(ca) ? system : system.trimEnd() + '\n' + ca + '\n');
      return;
    }
    await pause();
  }
  throw new Error('No container CA.');
}

export function checkPrivileges(status: string, uid = ENGINE_UID) {
  const ids = Array(4).fill(uid).join(' ');
  const fields: Record<string, string> = {
    Uid: ids, Gid: ids, Groups: '', NoNewPrivs: '1',
    CapInh: '0000000000000000', CapPrm: '0000000000000000', CapEff: '0000000000000000',
    CapBnd: '0000000000000000', CapAmb: '0000000000000000',
  };
  for (const [name, value] of Object.entries(fields)) {
    const matches = status.split('\n').filter(line => line.startsWith(name + ':'));
    if (matches.length !== 1 || matches[0]!.slice(name.length + 1).trim().replace(/\s+/g, ' ') !== value) {
      throw new Error('Unsafe engine privileges.');
    }
  }
}

function executable(path: string) {
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    return dev + ':' + ino;
  } catch (error) {
    // Without CAP_SYS_PTRACE the root daemon needs a same-uid stat of /proc/PID/exe.
    if ((error as NodeJS.ErrnoException).code !== 'EACCES') throw error;
    return execFileSync(SETPRIV, [...DROP, '/usr/bin/stat', '-Lc', '%d:%i', path],
      { env: {}, encoding: 'utf8', timeout: 250, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  }
}

export async function verifyCli(
  pid: number, identity = executable, read = (path: string) => readFileSync(path, 'utf8'), binary = CLAUDE_BINARY,
) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Missing CLI process.');
  const proc = '/proc/' + pid;
  const expected = identity(binary);
  function startTime() {
    const line = read(proc + '/stat');
    const time = line.slice(line.lastIndexOf(')') + 2).split(' ')[19];
    if (!line.startsWith(pid + ' (') || !time || !/^\d+$/.test(time)) throw new Error('Invalid process identity.');
    return time;
  }
  const start = startTime();
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    let current;
    try {
      current = identity(proc + '/exe');
    } catch (error) {
      // Between setresuid and exec even the same-uid stat can exit unsuccessfully.
      if (!(error instanceof Error && 'status' in error && typeof error.status === 'number')) throw error;
    }
    if (current === expected) {
      checkPrivileges(read(proc + '/status'));
      if (identity(proc + '/exe') === expected && startTime() === start && Date.now() < deadline) return;
      break;
    }
    await wait(5);
  }
  throw new Error('Unverified CLI process.');
}
