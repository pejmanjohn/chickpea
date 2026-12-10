/**
 * `npm run env -- capabilities <lane|all> [--json] [--write]`
 *
 * Verifiers pick a QA lane by capability: deploy profile, provider keys,
 * model roles, registered actors, transport. The private lane matrix used to
 * be maintained by hand and went stale. This module fills each lane's row from
 * read-only readbacks:
 *
 * - the environment registry and its public status (transport, workspace
 *   label, missing actor aliases, setup-flow marker, claim, serving version);
 * - Wrangler reads of the live Worker (`deployments status`, `versions view`
 *   for the SANDBOX binding, `secret list` for secret names; never values);
 * - whether the operator holds the lane's seed token file (existence only).
 *
 * - the lane's default chat model, image role and coding role, read from the lane's
 *   QA-only `/internal/environment/models` route with the operator's seed
 *   token (reported as unknown until the lane serves that route).
 *
 * Every lane is read independently: one unreachable Worker marks its own row
 * and never fails the others.
 */
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

import {
  EnvironmentRegistryError,
  activeEnvironmentTargets,
  defaultEnvironmentRoot,
  isEnvironmentLeaseSentinel,
  readEnvironmentRegistry,
  readEnvironmentStatus,
} from './environment-registry.mjs';
import { laneCredentialsDirectory, readLaneSeedToken } from './lane-secrets.mjs';

export const ENVIRONMENT_CAPABILITIES_SCHEMA = 'chickpea-environment-capabilities/v1';
export const CAPABILITY_MATRIX_FILE = 'lane-capabilities.md';
export const CAPABILITY_SECTION_BEGIN = '<!-- BEGIN GENERATED: npm run env -- capabilities all --write. Edits inside this section are replaced. -->';
export const CAPABILITY_SECTION_END = '<!-- END GENERATED: npm run env -- capabilities -->';
export const NOTES_SECTION_BEGIN = '<!-- BEGIN SHARED NOTES: npm run env -- notes <lane> --file FILE. Edits inside this section are replaced. -->';
export const NOTES_SECTION_END = '<!-- END SHARED NOTES: npm run env -- notes -->';
export const MODEL_ROLES_UNKNOWN = 'unknown (check Admin)';

/** Worker secret names that change what a verifier can test on a lane. */
export const CAPABILITY_SECRET_NAMES = Object.freeze([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'BROWSERBASE_API_KEY',
  'COMPOSIO_API_KEY',
  'EXA_API_KEY',
  'CHICKPEA_ENV_SEED_TOKEN',
]);
const PROVIDER_KEY_NAMES = CAPABILITY_SECRET_NAMES.filter((name) => name !== 'CHICKPEA_ENV_SEED_TOKEN');

const WORKER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const VERSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const DEFAULT_WRANGLER_TIMEOUT_MS = 60_000;

function fail(code, details) {
  return new EnvironmentRegistryError(code, details);
}

/**
 * Read every requested lane's capability row. `target` is a registered lane
 * or `all`. Injectable for tests: `readLanes`, `runWrangler`, `now`, `env`.
 */
export async function readEnvironmentCapabilities(target, options = {}) {
  if (target !== 'all' && !activeEnvironmentTargets.includes(target)) throw fail('INVALID_TARGET');
  const providerContext = validateCapabilityProviderContext(options.providerContext);
  const readLanes = options.readLanes ?? readRegisteredLanes;
  const lanes = readLanes(target === 'all' ? undefined : target, options);
  const runWrangler = options.runWrangler ?? defaultWranglerRunner(options);
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const readModels = options.readModels ?? ((lane) => readLaneModels(lane, env, options.fetchImpl ?? fetch));
  const rows = await Promise.all(lanes.map((lane) => readLaneRow(lane, {
    runWrangler, providerContext, env, now, readModels,
  })));
  return Object.freeze({
    schemaVersion: ENVIRONMENT_CAPABILITIES_SCHEMA,
    generatedAt: new Date(now()).toISOString(),
    lanes: Object.freeze(rows),
  });
}

/** Registry fields plus the public status view, one entry per lane. */
export function readRegisteredLanes(target, options = {}) {
  const status = readEnvironmentStatus({ ...options, ...(target ? { target } : {}) });
  const registry = readEnvironmentRegistry(options);
  return status.targets.map((entry) => {
    const registration = registry.targets[entry.target];
    if (!registration) throw fail('TARGET_NOT_REGISTERED');
    return {
      target: entry.target,
      health: entry.health,
      workerName: registration.workerName,
      transport: entry.transport,
      workspaceLabel: entry.workspaceLabel,
      missingActorAliases: Array.isArray(registration.missingActorAliases)
        ? [...registration.missingActorAliases] : [],
      setupFlowUnprovenSince: entry.setupFlowUnprovenSince ?? null,
      schemaGeneration: entry.schemaGeneration ?? null,
      servingVersion: entry.servingVersion ?? null,
      sourceSha: entry.sourceSha ?? null,
      sharedLease: Boolean(registration.claim) && isEnvironmentLeaseSentinel(registration.claim, options),
      claim: entry.claim && !isEnvironmentLeaseSentinel(registration.claim, options)
        ? {
          holderId: entry.claim.holderId,
          ...(typeof registration.claim?.branch === 'string' ? { branch: registration.claim.branch } : {}),
          expiresAt: entry.claim.expiresAt,
        }
        : null,
      verifierLock: entry.verifierLock?.status ?? 'clear',
    };
  });
}

async function readLaneRow(lane, { runWrangler, providerContext, env, now, readModels }) {
  const errors = [];
  const [worker, models] = await Promise.all([
    readLiveWorker(lane.workerName, runWrangler, providerContext, errors),
    readModels(lane).catch(() => undefined),
  ]);
  const secrets = worker.secretNames
    ? Object.fromEntries(CAPABILITY_SECRET_NAMES.map((name) => [name, worker.secretNames.has(name)]))
    : null;
  return Object.freeze({
    target: lane.target,
    health: lane.health,
    workerName: lane.workerName,
    reachable: errors.length === 0,
    profile: worker.profile,
    liveVersion: worker.liveVersion,
    servingVersion: lane.servingVersion,
    versionMatchesRegistry: worker.liveVersion && lane.servingVersion
      ? worker.liveVersion === lane.servingVersion : null,
    sourceSha: lane.sourceSha,
    secrets,
    seedTokenFile: seedTokenFileExists(lane.target, env),
    defaultChatModel: models ? models.defaultChatModel : null,
    imageRole: models ? models.imageModel : null,
    codingRole: models ? models.codingModel : null,
    modelRoles: models
      ? `${models.defaultChatModel ?? 'unset'} / image ${models.imageModel ?? 'unset'}` +
        ` / coding ${models.codingModel ?? 'unset'}`
      : MODEL_ROLES_UNKNOWN,
    transport: lane.transport,
    workspaceLabel: lane.workspaceLabel,
    missingActorAliases: Object.freeze([...lane.missingActorAliases]),
    setupFlowUnprovenSince: lane.setupFlowUnprovenSince,
    schemaGeneration: lane.schemaGeneration ?? null,
    claim: lane.claim,
    ...(lane.sharedLease ? { sharedLease: true } : {}),
    verifierLock: lane.verifierLock,
    observedAt: new Date(now()).toISOString(),
    errors: Object.freeze(errors),
  });
}

/**
 * Deploy profile and secret names for one Worker. Each read records its own
 * bounded error code; no Wrangler output text leaves this function.
 */
async function readLiveWorker(workerName, runWrangler, providerContext, errors) {
  const result = { profile: 'unknown', liveVersion: null, secretNames: null };
  if (typeof workerName !== 'string' || !WORKER_NAME.test(workerName)) {
    errors.push('WORKER_NAME_INVALID');
    return result;
  }
  const scope = ['--name', workerName, ...providerContext];
  const [secretRead, deploymentRead] = await Promise.all([
    safeRun(runWrangler, ['secret', 'list', '--format', 'json', ...scope]),
    safeRun(runWrangler, ['deployments', 'status', '--json', ...scope]),
  ]);
  if (workerMissing(secretRead) || workerMissing(deploymentRead)) {
    errors.push('WORKER_NOT_FOUND');
    return result;
  }
  const secretEntries = parseJson(secretRead);
  if (Array.isArray(secretEntries) && secretEntries.every((entry) => typeof entry?.name === 'string')) {
    result.secretNames = new Set(secretEntries.map((entry) => entry.name));
  } else {
    errors.push('WORKER_SECRETS_UNAVAILABLE');
  }
  const deployment = parseJson(deploymentRead);
  const versions = Array.isArray(deployment?.versions)
    ? deployment.versions.filter((version) => Number(version?.percentage) > 0)
    : [];
  if (!versions.length || versions.some((version) => !VERSION_ID.test(version?.version_id ?? ''))) {
    errors.push('WORKER_DEPLOYMENT_UNAVAILABLE');
    return result;
  }
  if (versions.length === 1) result.liveVersion = versions[0].version_id;
  const views = await Promise.all(versions.map((version) => safeRun(runWrangler, [
    'versions', 'view', version.version_id, '--json', ...scope,
  ])));
  const bindingSets = views.map((view) => parseJson(view)?.resources?.bindings);
  if (bindingSets.some((bindings) => !Array.isArray(bindings))) {
    errors.push('WORKER_VERSION_UNAVAILABLE');
    return result;
  }
  const sandboxed = bindingSets.map((bindings) => bindings.some(isSandboxBinding));
  // A split deployment serving both profiles is reported as such rather than
  // guessed: a core deploy over a sandbox Worker is refused either way.
  result.profile = sandboxed.every(Boolean) ? 'sandbox' : sandboxed.some(Boolean) ? 'mixed' : 'core';
  return result;
}

/**
 * The live deploy profile of one Worker (`core`, `sandbox`, `mixed`, or
 * `unknown` when Wrangler cannot answer). The guarded deploy reads this before
 * it builds, so a profile mismatch is refused without a wasted build.
 */
export async function readLiveWorkerProfile(workerName, options = {}) {
  const errors = [];
  const providerContext = validateCapabilityProviderContext(options.providerContext);
  const worker = await readLiveWorker(workerName, options.runWrangler ?? defaultWranglerRunner(options), providerContext, errors);
  return { profile: worker.profile, liveVersion: worker.liveVersion, errors };
}

/** Same test as the guarded deploy's "The live Worker has the coding sandbox". */
export function isSandboxBinding(binding) {
  return binding?.type === 'durable_object_namespace'
    && (binding.name === 'SANDBOX' || binding.class_name === 'Sandbox');
}

async function safeRun(runWrangler, args) {
  try {
    return await runWrangler(args);
  } catch {
    return { status: 1, stdout: '', stderr: '', error: new Error('runner failed') };
  }
}

function workerMissing(run) {
  return !run?.error && run?.status !== 0
    && /Worker\s+"[^"]+"[^\n]*not found|\[code:\s*10007\]/iu.test(`${run?.stdout ?? ''}\n${run?.stderr ?? ''}`);
}

function parseJson(run) {
  if (!run || run.error || run.status !== 0 || typeof run.stdout !== 'string') return undefined;
  try { return JSON.parse(run.stdout); } catch { return undefined; }
}

const MODEL_ID = /^[A-Za-z0-9@._:/-]{1,200}$/u;

/**
 * The lane's model roles via its QA-only models route, authorized by the
 * operator's seed token. Returns undefined when the token, origin or route is
 * unavailable; the token is never logged.
 */
export async function readLaneModels(lane, env = process.env, fetchImpl = fetch) {
  const token = readLaneSeedToken(lane.target, { env });
  if (!token) return undefined;
  const credentials = path.join(laneCredentialsDirectory(env), `${lane.target}-live.json`);
  if (!existsSync(credentials)) return undefined;
  const origin = new URL(JSON.parse(readFileSync(credentials, 'utf8')).origin);
  if (origin.protocol !== 'https:' || origin.username || origin.password) return undefined;
  const response = await fetchImpl(new URL('/internal/environment/models', origin.origin), {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) return undefined;
  const body = await response.json();
  const pick = (value) => (typeof value === 'string' && MODEL_ID.test(value) ? value : null);
  if (body?.schemaVersion !== 'chickpea-environment-models/v1' || body.target !== lane.target) return undefined;
  return {
    defaultChatModel: pick(body.defaultChatModel),
    imageModel: pick(body.imageModel),
    // Lanes serving an older build omit the coding role; that reads as unset.
    codingModel: pick(body.codingModel),
  };
}

function seedTokenFileExists(target, env) {
  try {
    return existsSync(path.join(laneCredentialsDirectory(env), `${target}-seed.json`));
  } catch {
    return false;
  }
}

export function validateCapabilityProviderContext(input) {
  if (input === undefined) return Object.freeze([]);
  if (!Array.isArray(input) || input.length % 2 !== 0 || input.length > 4) throw fail('INVALID_PROVIDER_CONTEXT');
  const seen = new Set();
  for (let index = 0; index < input.length; index += 2) {
    const flag = input[index];
    const value = input[index + 1];
    if (!['--profile', '--env'].includes(flag) || seen.has(flag)
      || typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/u.test(value)) {
      throw fail('INVALID_PROVIDER_CONTEXT');
    }
    seen.add(flag);
  }
  return Object.freeze([...input]);
}

function defaultWranglerRunner(options) {
  const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const wrangler = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  const timeout = options.wranglerTimeoutMs ?? DEFAULT_WRANGLER_TIMEOUT_MS;
  return (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [wrangler, ...args], {
      cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const limit = 2 * 1024 * 1024;
    child.stdout.on('data', (chunk) => { if (stdout.length < limit) stdout += chunk; });
    child.stderr.on('data', (chunk) => { if (stderr.length < limit) stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGTERM'), timeout);
    child.on('error', (error) => { clearTimeout(timer); resolve({ status: null, stdout, stderr, error }); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

// --- Rendering -------------------------------------------------------------

const COLUMNS = Object.freeze([
  'Lane', 'Health', 'Profile', 'Live version', 'Provider keys (Worker secrets)', 'Seed token (Worker / file)',
  'Default chat model / image role / coding role', 'Missing actors', 'Slack workspace', 'Transport',
  'Schema', 'Setup flow unproven', 'Claim', 'Observed',
]);

export function renderCapabilityTable(report) {
  const lines = [
    `| ${COLUMNS.join(' | ')} |`,
    `| ${COLUMNS.map(() => '---').join(' | ')} |`,
    ...report.lanes.map((lane) => `| ${capabilityCells(lane).map(cell).join(' | ')} |`),
  ];
  return `${lines.join('\n')}\n`;
}

function capabilityCells(lane) {
  const secretsKnown = lane.secrets !== null;
  const keys = secretsKnown
    ? PROVIDER_KEY_NAMES.filter((name) => lane.secrets[name]).join(', ') || 'none'
    : 'unknown';
  const seedWorker = secretsKnown ? (lane.secrets.CHICKPEA_ENV_SEED_TOKEN ? 'yes' : 'no') : 'unknown';
  let version = lane.liveVersion ? lane.liveVersion.slice(0, 8) : 'unknown';
  if (lane.versionMatchesRegistry === false) {
    version += ` (registry ${String(lane.servingVersion).slice(0, 8)})`;
  }
  const claim = lane.claim
    ? `claimed${lane.claim.branch ? ` by ${lane.claim.branch}` : ` (${lane.claim.holderId})`} until ${lane.claim.expiresAt}`
    : lane.sharedLease ? 'not held here (env status shows the holder)' : 'free';
  return [
    capitalize(lane.target),
    lane.errors.length ? `${lane.health}; read errors: ${lane.errors.join(', ')}` : lane.health,
    lane.profile,
    version,
    keys,
    `${seedWorker} / ${lane.seedTokenFile ? 'yes' : 'no'}`,
    lane.modelRoles,
    lane.missingActorAliases.length ? lane.missingActorAliases.join(', ') : 'none',
    lane.workspaceLabel ?? 'unknown',
    lane.transport ?? 'unknown',
    lane.schemaGeneration ?? 'unknown',
    lane.setupFlowUnprovenSince ? lane.setupFlowUnprovenSince.slice(0, 8) : 'no',
    `${claim}${lane.verifierLock && lane.verifierLock !== 'clear' ? `; verifier lock ${lane.verifierLock}` : ''}`,
    lane.observedAt,
  ];
}

function cell(value) {
  return String(value).replace(/\|/gu, '\\|').replace(/\s+/gu, ' ').trim();
}

function capitalize(value) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function renderCapabilitySection(report) {
  return [
    CAPABILITY_SECTION_BEGIN,
    '',
    `Generated ${report.generatedAt} from read-only readbacks: the environment registry, Wrangler`,
    '(live deployment, SANDBOX binding, Worker secret names only), and the lane seed token file',
    '(existence only), plus each lane\'s model roles from its QA-only models route (unknown when',
    'the lane does not serve it). Keep hand-written notes outside this section.',
    '',
    renderCapabilityTable(report).trimEnd(),
    '',
    CAPABILITY_SECTION_END,
  ].join('\n');
}

/**
 * Replace the generated section of the matrix text, keeping everything
 * outside it. Without a section, insert one after the first heading block.
 */
export function mergeCapabilitySection(existing, section) {
  if (existing === undefined || existing === '') {
    return `# Lane capability matrix (private)\n\n${section}\n`;
  }
  const span = sectionSpan(existing, CAPABILITY_SECTION_BEGIN, CAPABILITY_SECTION_END);
  if (span) return `${existing.slice(0, span.start)}${section}${existing.slice(span.end)}`;
  const lines = existing.split('\n');
  if (lines[0]?.startsWith('# ')) {
    const rest = lines.slice(1).join('\n').replace(/^\n+/u, '');
    return `${lines[0]}\n\n${section}\n\n${rest}`;
  }
  return `${section}\n\n${existing}`;
}

/** Where the one marked section sits in `text`, or null when it has none. */
function sectionSpan(text, begin, end) {
  const begins = countOccurrences(text, begin);
  if (begins !== countOccurrences(text, end) || begins > 1) throw fail('CAPABILITY_MATRIX_SECTION_INVALID');
  if (begins === 0) return null;
  const start = text.indexOf(begin);
  const stop = text.indexOf(end);
  if (stop < start) throw fail('CAPABILITY_MATRIX_SECTION_INVALID');
  return { start, end: stop + end.length };
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

/**
 * The shared notes of each lane that has some, or null when none has. Notes
 * are a row's text: a comment opener in them is written so it cannot close or
 * open a section of this file, and a control character becomes a space.
 */
export function renderNotesSection(notes) {
  const written = notes.filter((entry) => entry.notes !== null);
  if (written.length === 0) return null;
  return [
    NOTES_SECTION_BEGIN,
    ...written.flatMap(({ lane, notes: text }) => [
      '',
      `## ${capitalize(lane)}`,
      '',
      text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, ' ').replaceAll('<!--', '<\\!--').trim(),
    ]),
    '',
    NOTES_SECTION_END,
  ].join('\n');
}

/**
 * Put the notes section after the generated one, replace the one that is
 * there, or take it out when no lane has notes. Taking it out removes what
 * putting it in added, the section and the blank line before it. Text outside
 * both sections is this machine's own and stays.
 */
export function mergeNotesSection(existing, section) {
  const span = sectionSpan(existing, NOTES_SECTION_BEGIN, NOTES_SECTION_END);
  if (span) {
    if (section !== null) return `${existing.slice(0, span.start)}${section}${existing.slice(span.end)}`;
    const start = existing.slice(0, span.start).endsWith('\n\n') ? span.start - 2 : span.start;
    return `${existing.slice(0, start)}${existing.slice(span.end)}`;
  }
  if (section === null) return existing;
  const generated = sectionSpan(existing, CAPABILITY_SECTION_BEGIN, CAPABILITY_SECTION_END);
  if (!generated) throw fail('CAPABILITY_MATRIX_SECTION_INVALID');
  return `${existing.slice(0, generated.end)}\n\n${section}${existing.slice(generated.end)}`;
}

export function defaultCapabilityMatrixPath(options = {}) {
  return path.join(options.root ?? defaultEnvironmentRoot(), CAPABILITY_MATRIX_FILE);
}

/**
 * Rewrite the generated section of the private matrix atomically (0600). With
 * `sharedNotes`, the lanes' notes as the shared table holds them, the notes
 * section is rewritten too. Without it, that section stays as the file has it.
 */
export function writeCapabilityMatrix(report, options = {}) {
  const file = options.matrixPath ?? defaultCapabilityMatrixPath(options);
  let existing;
  const stat = lstatIfPresent(file);
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isFile()) throw fail('CAPABILITY_MATRIX_UNSAFE');
    existing = readFileSync(file, 'utf8');
  }
  const generated = mergeCapabilitySection(existing, renderCapabilitySection(report));
  const next = options.sharedNotes ? mergeNotesSection(generated, renderNotesSection(options.sharedNotes)) : generated;
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temporary, next, { mode: 0o600, flag: 'wx' });
  renameSync(temporary, file);
  return { path: file, created: !stat };
}

function lstatIfPresent(file) {
  try { return lstatSync(file); } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}
