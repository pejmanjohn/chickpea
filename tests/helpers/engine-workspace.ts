import assert from 'node:assert/strict';
import type { Sandbox } from '@flue/runtime';

import { decideSandboxEgress } from '../../src/sandbox/egress-handler.ts';
import { SandboxWorkspaceState } from '../../src/sandbox/workspace-lifecycle.ts';
import { WorkspaceSession, type WorkspaceSandboxStub } from '../../src/sandbox/workspace-session.ts';

export const repository = {
  id: 'fixture', fullName: 'fixture/example', installationId: 42, accountLogin: 'fixture', enabled: true,
};
export const checkout = '/workspace/example';
export const clone = 'git clone https://github.com/fixture/example.git';
export const branch = 'git switch -c edit';
export const edit = 'Hello, café 🫛\r\n';
export const binary = Uint8Array.of(0, 255, 13, 10, 128, 7);

// Only the remote filesystem, commands and DO storage are synthetic. The adapter
// calls the activatable, reconnecting stub just as the Worker sandbox does.
export function codingSandbox(onCommand: (command: string) => void) {
  const store = new Map<string, unknown>();
  const lifetime = new SandboxWorkspaceState({
    async get<T>(key: string) { return store.get(key) as T | undefined; },
    async put(key, value) { store.set(key, value); },
  });
  const files = new Map<string, Uint8Array>();
  const commands: string[] = [];
  const writes: string[] = [];
  const reservations = new Set<string>();
  const endings: string[] = [];
  const tasks: unknown[] = [];
  const waiting = Promise.withResolvers<void>();
  let aborted = false;
  let running = false;
  let onBranch = false;
  let turn = '';
  let egress: Parameters<WorkspaceSandboxStub['configureEgress']>[0] | undefined;
  const bytes = (path: string) => {
    const data = files.get(path);
    if (!data) throw new Error('missing fixture');
    return data;
  };
  const sandbox: Sandbox = {
    cwd: '/workspace', resolvePath: path => path,
    async exists(path) { return path === '/workspace' || files.has(path); },
    async stat(path) { return { isFile: true, isDirectory: false, size: bytes(path).length }; },
    async readFile(path) { return new TextDecoder().decode(bytes(path)); },
    async readFileBuffer(path) { return bytes(path).slice(); },
    async writeFile(path, data) {
      writes.push(path);
      files.set(path, typeof data === 'string' ? new TextEncoder().encode(data) : data.slice());
    },
    async mkdir() {}, async readdir() { return []; }, async rm(path) { files.delete(path); },
    async exec(command, options) {
      const success = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' });
      if (command.startsWith('umask 077;')) {
        const [, source, target] = command.match(/-- '([^']+)' > '([^']+)'$/)!;
        files.set(target!, bytes(source!).slice());
        return success();
      }
      if (command.includes('&& find ')) return success('f\t7\tmain.txt\nf\t6\tresult.bin\n');
      commands.push(command);
      onCommand(command);
      if (['refresh', 'revoke', 'expire'].includes(command)) return success();
      if (command.startsWith('git clone ')) {
        const decision = decideSandboxEgress({
          url: command.slice(10), method: 'GET', grants: egress!.grants, allowedHosts: [],
        });
        if (!decision.allowed) return { exitCode: 128, stdout: '', stderr: decision.reason };
        files.set(checkout + '/main.txt', new TextEncoder().encode('before\n'));
        return success();
      }
      if (command === 'slow test') {
        waiting.resolve();
        return new Promise((_, reject) => {
          options!.signal!.addEventListener('abort', () => {
            aborted = true;
            reject(options!.signal!.reason);
          }, { once: true });
        });
      }
      if (command === 'disconnect') throw Object.assign(new Error('disconnect'), { retryable: true });
      assert.equal(options?.cwd, checkout);
      if (command === branch) {
        assert.ok(files.has(checkout + '/main.txt'));
        onBranch = true;
        return success();
      }
      assert.equal(command, 'npm test');
      assert.ok(onBranch);
      assert.deepEqual(bytes(checkout + '/main.txt'), new TextEncoder().encode(edit));
      files.set(checkout + '/result.bin', binary.slice());
      files.set(checkout + '/large.txt', new Uint8Array(140_000).fill(65));
      return success('passed');
    },
  };
  const stub: WorkspaceSandboxStub & Sandbox & { putCodingTask(id: string, record: unknown): Promise<void> } = {
    ...sandbox,
    async putCodingTask(_id, record) { tasks.push(record); },
    async getTurnId() { return turn; },
    async prepareTurn(id) { turn = id; egress = undefined; },
    async beginWorkspaceTurn(input) { return lifetime.beginTurn({ ...input, containerRunning: running, now: Date.now() }); },
    async configureEgress(input) { egress = input; },
    async describeWorkspace() { return { running, hasCheckpoint: false }; },
    async applyGitIdentity() { running = true; },
    async endTurn() { endings.push(turn); egress = undefined; },
    async destroy() { assert.fail(); }, async discardWorkspace() { assert.fail(); },
    async restoreWorkspace() { return 'restored'; },
  };
  return {
    commands, writes, bytes, tasks, reservations, endings, waiting: waiting.promise,
    binding: { idFromName: (id: string) => id, get: () => stub },
    get aborted() { return aborted; },
    get running() { return running; },
    async destroy() {
      running = false;
      egress = undefined;
      onBranch = false;
      files.clear();
    },
    session(agentId: string, turnId: string) {
      return new WorkspaceSession<WorkspaceSandboxStub>({
        agentId, turnId, name: 'main', id: 'fixture', grants: [repository], credentialMode: 'app',
        mintStub: async () => stub, reserveSession: async id => { reservations.add(id); return true; },
        toSandbox: async active => {
          const { exec, exists, writeFile } = active as typeof stub;
          return { ...sandbox, exec, exists, writeFile };
        },
      });
    },
    end: () => stub.endTurn(),
  };
}
