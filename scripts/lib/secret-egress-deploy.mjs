/**
 * The secret egress script a lane's main Worker binds (contracts/secret-egress.json):
 * `<main Worker>-egress`, built by Wrangler from src/secret-egress/worker.ts,
 * with telemetry off, no route and no workers.dev address. Chickpea Cloud
 * deploys its own from the pinned Core commit; this deploys a lane's.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { SECRET_EGRESS_BINDING, SECRET_EGRESS_SCRIPT_SUFFIX } from '../../src/secret-egress/contract.ts';

/** The egress script a built main config binds, or undefined. It may only be that Worker's own. */
export function secretEgressService(config) {
  const bound = (config.services ?? []).filter((service) => service?.binding === SECRET_EGRESS_BINDING);
  if (bound.length === 0) return undefined;
  const own = `${config.name}${SECRET_EGRESS_SCRIPT_SUFFIX}`;
  if (bound.length !== 1 || bound[0].service !== own || bound[0].entrypoint !== undefined || bound[0].environment !== undefined) {
    throw new Error(`${SECRET_EGRESS_BINDING} must bind this Worker's own egress script, ${own}, once.`);
  }
  return own;
}

/** The egress script's Wrangler config, next to the main artifact's. */
export function secretEgressConfig(mainConfig, projectRoot) {
  return {
    name: secretEgressService(mainConfig),
    main: path.join(projectRoot, 'src', 'secret-egress', 'worker.ts'),
    ...(mainConfig.account_id ? { account_id: mainConfig.account_id } : {}),
    compatibility_date: mainConfig.compatibility_date,
    compatibility_flags: ['global_fetch_strictly_public'],
    workers_dev: false,
    preview_urls: false,
    observability: {
      enabled: false,
      logs: { enabled: false, invocation_logs: false },
      traces: { enabled: false },
    },
    logpush: false,
    tail_consumers: [],
    streaming_tail_consumers: [],
    upload_source_maps: false,
  };
}

/**
 * Deploy the egress script before the main Worker, whose binding Cloudflare
 * refuses while the script is missing. Only `--profile` carries over: the
 * egress config has no environments. `spawn` may answer later, as a guarded
 * lane deploy's does, so its window can end the upload. Resolves the exit status.
 */
export async function deploySecretEgress({ wranglerBin, projectRoot, mainConfigPath, mainConfig, providerArgs = [], spawn = spawnSync }) {
  const config = secretEgressConfig(mainConfig, projectRoot);
  const configPath = path.join(path.dirname(mainConfigPath), '..', 'secret-egress', 'wrangler.json');
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const profile = providerArgs.indexOf('--profile');
  // Wrangler renames whatever it deploys to WRANGLER_CI_OVERRIDE_NAME, which a lane deploy may set to the main
  // Worker's name: the egress would be uploaded over the main Worker.
  const { WRANGLER_CI_OVERRIDE_NAME: _mainWorkerName, ...env } = process.env;
  const result = await spawn(
    process.execPath,
    [wranglerBin, 'deploy', '--config', configPath, ...(profile >= 0 ? providerArgs.slice(profile, profile + 2) : [])],
    { cwd: projectRoot, stdio: 'inherit', env },
  );
  if (result.error) return 1;
  return result.status ?? 1;
}
