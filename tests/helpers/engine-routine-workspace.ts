import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { registerHooks } from 'node:module';
import type { TestContext } from 'node:test';
import type { FlueExecutionInterceptor, Sandbox } from '@flue/runtime';

import { ChickpeaRoutineExecution } from '../../src/agents/routine-execution.ts';
import { GITHUB_SETTING_KEYS } from '../../src/config/github-app.ts';
import { SANDBOX_SETTING_KEYS } from '../../src/config/sandbox-settings.ts';
import type { SettingsPatch } from '../../src/config/settings-store.ts';
import { branch, checkout, clone, codingSandbox, edit, repository } from './engine-workspace.ts';
import { withCloudflareUserAgent } from './cloudflare-target.ts';
import { AGENT, type Lane } from './web-chat-lane.ts';

let currentEnv: object | undefined;
export const getCloudflareContext = () => ({ env: currentEnv });
export const getSandbox = (binding: Map<string, unknown>, name: string) => binding.get(name);
export const cloudflareSandbox = (sandbox: Sandbox) => ({
  createSandbox: async () => new Proxy(sandbox, {
    get: (target, key) => key === 'resolvePath' ? (path: string) => path : Reflect.get(target, key),
  }),
});

// Only the synchronous render needs Worker declarations. Flue and the stores run in Node.
export const RoutineWithSandbox = Object.assign((args: { id: string }) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Cloudflare-Workers' } });
  try { return ChickpeaRoutineExecution(args); }
  finally { Object.defineProperty(globalThis, 'navigator', previous); }
}, ChickpeaRoutineExecution);

/** The state reads an Agent object makes while it renders. */
const agentState = ({ stores: { config, settings } }: Lane) => ({
  async configGetAgent(id: string) { return { ok: true, value: await config.getAgent(id) }; },
  async settingGet(key: string) { return { ok: true, value: await settings.getSetting(key) }; },
  async settingGetMany(keys: string[]) { return { ok: true, value: await settings.getSettings(keys) }; },
  async settingApplyPatch(patch: SettingsPatch) { return { ok: true, value: await settings.applySettingsPatch(patch) }; },
});

function bindWorkerEnv(t: TestContext, env: object) {
  currentEnv = env;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== '@flue/runtime/cloudflare' && specifier !== '@cloudflare/sandbox') return next(specifier, context);
      return { shortCircuit: true, url: import.meta.url };
    },
  });
  t.after(() => {
    hooks.deregister();
    currentEnv = undefined;
  });
}

/**
 * Opens the Agent as its Worker object does, with the deployment's own env in reach. Under Node the
 * render sees no env, which reads as a self-hosted install.
 */
export function workerRender(t: TestContext, env: object, lane: Lane): FlueExecutionInterceptor {
  const state = (env as { TAG_STATE: { getByName(name: string): object } }).TAG_STATE;
  bindWorkerEnv(t, { ...env, TAG_STATE: { getByName: (name: string) => Object.assign(state.getByName(name), agentState(lane)) } });
  return (operation, _context, next) => operation.type === 'agent' ? withCloudflareUserAgent(next) : next();
}

export async function routineWorkspace(t: TestContext, lane: Lane, events: string[], onCommand: (cmd: string) => void) {
  const { config, settings } = lane.stores;
  const agent = await config.getAgent(AGENT);
  await config.updateAgent(AGENT, { repositories: [repository] }, agent.revision);
  await settings.setSetting(SANDBOX_SETTING_KEYS.enabled, 'true');
  await settings.setSetting(GITHUB_SETTING_KEYS.appId, '42');
  await settings.setSetting(GITHUB_SETTING_KEYS.privateKey, generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ format: 'pem', type: 'pkcs8' }).toString());
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === 'https://api.github.com/app/installations/42/access_tokens') {
      assert.deepEqual(JSON.parse(String(init?.body)).repositories, ['example']);
      return Response.json({ token: 'offline', expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }
    return fetch(input, init);
  });

  const workspaces = new Map<string, ReturnType<typeof codingSandbox>>();
  const destroyed: string[] = [];
  const binding = {
    get(name: string) {
      let workspace = workspaces.get(name);
      if (!workspace) {
        workspace = codingSandbox(onCommand);
        workspaces.set(name, workspace);
        const stub = workspace.binding.get();
        const exec = stub.exec;
        Object.assign(stub, {
          async readWorkspaceRoster() { return undefined; },
          exec(command: string, options: { env?: Record<string, string> }) {
            return exec(options.env?.FLUE_PRIVATE_SANDBOX_COMMAND_V1 ?? command, options);
          },
          async destroy() {
            events.push('workspace destroy');
            destroyed.push(name);
            await workspace!.destroy();
          },
        });
      }
      return workspace.binding.get();
    },
  };
  bindWorkerEnv(t, { SANDBOX: binding, TAG_STATE: { getByName: () => agentState(lane) } });
  return { binding, workspaces, destroyed };
}

const command = (command: string, cwd?: string) => ({ name: 'workspace_exec', args: { command, ...(cwd ? { cwd } : {}) } });
export const openAndClone = [{ name: 'workspace_open', args: {} }, command(clone)];

export function codingScript(mode: string, submit: { name: string; args: { outcome: string; message: string } }) {
  const file = { path: checkout + '/result.bin', filename: 'result.bin' };
  const path = checkout + '/main.txt';
  const exportFile = [
    { name: 'post_artifact', args: { ...file, workspace: 'main' } },
    { name: 'complete_file_delivery', args: { files: [file] } },
  ];
  const calls = [...openAndClone];
  const reply = 'Never deliver plain text.';
  if (mode === 'success' || mode === 'repair') {
    const work = [
      ...calls, { name: 'activate_skill', args: { name: 'workspace' } },
      { name: 'workspace_list', args: {} }, command(branch, checkout),
      { name: 'workspace_write', args: { path, content: edit } }, { name: 'workspace_read', args: { path } },
      command('npm test', checkout), { name: 'workspace_list_files', args: { path: checkout } },
    ];
    return mode === 'repair'
      ? { script: { calls: [...work, { name: 'write', args: { path: 'scratch.txt', content: 'scratch' } }], reply }, repair: [...exportFile, submit] }
      : { script: { calls: [...work, ...exportFile, { name: 'workspace_close', args: {} }, submit], reply } };
  }
  if (mode === 'pause' || mode === 'disable' || mode === 'expiry') calls.push(command('slow test'));
  return { script: { calls: mode === 'failure' ? calls : [...calls, submit], reply } };
}
