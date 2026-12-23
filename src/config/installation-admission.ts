/**
 * Whether an installation of a deployment serving many may start work now.
 *
 * The host's registry decides: an active installation is admitted, and a
 * suspended, revoked, uninstalled or deleted one is refused. The host's own
 * boundaries (Slack ingress, Admin, sign-in, its cron) refuse first. Core
 * asks again where tenant work starts or continues, at every top-level agent
 * operation and every model step, so a turn queued before a suspension, a
 * resumed attempt, or the next step of a running one stops within about 30
 * seconds. Nothing is mirrored into the tenant store: a restored store must
 * never bring back a stale answer.
 *
 * Standalone never asks. A deployment serving many installations that has no
 * check configured refuses, as the model resolver does, and says so loudly:
 * the host installs one once, at module scope, and proves it is there.
 */
import { subscriptionProviders } from '../sandbox/native/engine-spec.ts';
import { nativeEnginesConfigured, type EngineRoute } from '../sandbox/native/engine-routes.ts';
import type { PlatformEnv } from './state-backend.ts';
import { errorChainIncludes } from './error-chain.ts';
import {
  deploymentServesManyInstallations,
  InstallationContextError,
  installationScopeOf,
  requireInstallationScope,
} from './installation-scope.ts';

export type InstallationAdmission = 'admitted' | 'refused';

/** The host's answer for one installation, from its registry. */
export type InstallationAdmissionCheck = (installationId: string) => Promise<InstallationAdmission>;

/** The installation is not admitted to start work: suspended, ended, or unknown. */
export class InstallationNotAdmittedError extends Error {
  readonly name = 'InstallationNotAdmittedError';
  readonly code = 'installation_not_admitted';
  constructor() {
    super('This installation is not admitted to start work (installation_not_admitted).');
  }
}

/** How long one answer serves an installation in this isolate. */
export const INSTALLATION_ADMISSION_TTL_MS = 30_000;
const MAX_CACHED_INSTALLATIONS = 1_024;
const LOG_INTERVAL_MS = 60_000;

/** A deployment serving many installations has no admission check installed. */
export class InstallationAdmissionNotConfiguredError extends Error {
  readonly name = 'InstallationAdmissionNotConfiguredError';
  constructor() {
    super('This deployment serves many installations and has no admission check configured.');
  }
}

interface CachedAdmission {
  readonly answer: InstallationAdmission;
  /** When this answer was cached: it serves until the TTL passes. */
  readonly at: number;
}

let check: InstallationAdmissionCheck | undefined;
let clock: () => number = Date.now;
const answers = new Map<string, CachedAdmission>();
const pending = new Map<string, Promise<InstallationAdmission>>();
const loggedAt = new Map<string, number>();

/** The composition seam: the host's registry check, installed once at module scope. */
export function configureInstallationAdmission(next: InstallationAdmissionCheck | undefined): void {
  check = next;
  answers.clear();
  pending.clear();
}

/** Whether a host installed its check, for a readiness probe or a boot check inside any isolate. */
export function installationAdmissionConfigured(): boolean {
  return check !== undefined;
}

/**
 * Refuses, on a deployment serving many installations, to run anything while
 * no check is installed, so the misconfiguration fails loudly (Core's cron
 * throws every tick) rather than quietly refusing every installation's work.
 */
export function requireInstallationAdmissionConfigured(env: Record<string, unknown> | undefined): void {
  if (!check && deploymentServesManyInstallations(env)) {
    logAtMostEachMinute('admission_check_missing', 'error');
    throw new InstallationAdmissionNotConfiguredError();
  }
}

/**
 * The installation's admission, cached per isolate for 30 seconds. When the
 * check cannot be read, work is refused and the refusal is logged. The host's
 * ingress boundaries cannot protect a queued, resumed, or already-running
 * operation, so an unavailable registry must never become authorization.
 * The refusal is cached like an answer, so an outage costs one failed read per
 * installation per 30 seconds.
 */
export async function installationAdmission(installationId: string): Promise<InstallationAdmission> {
  if (!check) {
    logAtMostEachMinute('admission_check_missing', 'error');
    return 'refused';
  }
  const cached = answers.get(installationId);
  if (cached && clock() - cached.at < INSTALLATION_ADMISSION_TTL_MS) return cached.answer;
  const inFlight = pending.get(installationId);
  if (inFlight) return inFlight;
  const read = readAdmission(check, installationId);
  pending.set(installationId, read);
  try {
    return await read;
  } finally {
    if (pending.get(installationId) === read) pending.delete(installationId);
  }
}

/** Throws InstallationNotAdmittedError unless the installation is admitted. */
export async function requireInstallationAdmitted(installationId: string): Promise<void> {
  if (await installationAdmission(installationId) !== 'admitted') throw new InstallationNotAdmittedError();
}

/**
 * Whether the installation an env serves is refused new work: never on
 * standalone, and by the check on a deployment serving many installations,
 * where an env that names no installation is a wiring error and throws.
 */
export async function installationRefusesWork(env: Record<string, unknown> | undefined): Promise<boolean> {
  if (!deploymentServesManyInstallations(env)) return false;
  const scope = installationScopeOf(env);
  if (!scope) {
    throw new InstallationContextError(
      'installation_context_missing',
      'This deployment serves many installations and the work names none.',
    );
  }
  return await installationAdmission(scope.installationId) !== 'admitted';
}

/**
 * Whether an error is a refusal by the admission check, however it travelled:
 * thrown directly, or carried in the text of a Flue submission's failure.
 */
export function isInstallationRefusal(error: unknown): boolean {
  return errorChainIncludes(error, (link) => link instanceof InstallationNotAdmittedError ||
    [link.message, link.type].some((text) => typeof text === 'string' && text.includes('installation_not_admitted')));
}

async function readAdmission(
  current: InstallationAdmissionCheck,
  installationId: string,
): Promise<InstallationAdmission> {
  let answer: InstallationAdmission;
  try {
    answer = await current(installationId) === 'admitted' ? 'admitted' : 'refused';
  } catch {
    logAtMostEachMinute('admission_check_unavailable', 'warn');
    answer = 'refused';
  }
  // A check replaced while this read was in flight does not answer for it.
  if (check !== current) return answer;
  answers.delete(installationId);
  answers.set(installationId, { answer, at: clock() });
  if (answers.size > MAX_CACHED_INSTALLATIONS) {
    const oldest = answers.keys().next();
    if (!oldest.done) answers.delete(oldest.value);
  }
  return answer;
}

/** Content-free: names no installation. */
function logAtMostEachMinute(event: string, level: 'error' | 'warn'): void {
  const at = clock();
  if (at - (loggedAt.get(event) ?? Number.NEGATIVE_INFINITY) < LOG_INTERVAL_MS) return;
  loggedAt.set(event, at);
  console[level](JSON.stringify({ component: 'installation_admission', event }));
}

export function resetInstallationAdmissionForTests(options: { now?: () => number } = {}): void {
  configureInstallationAdmission(undefined);
  configureWorkspaceSubscriptionEnrollment(undefined);
  clock = options.now ?? Date.now;
  loggedAt.clear();
}

type Provider = typeof subscriptionProviders[number];
export const subscriptionEngines = { anthropic: 'claude-code', openai: 'codex' } as const satisfies Record<Provider, EngineRoute['engine']>;
export type WorkspaceSubscriptionReader = (installationId: string, provider: Provider) => Promise<boolean>;

let reader: WorkspaceSubscriptionReader | undefined;
const ENROLLMENT_TIMEOUT_MS = 3_000;
const UNANSWERED_ENROLLMENT_TTL_MS = 5_000;
// Age never runs backwards. The raw clock must still reach the read start.
let enrollmentHighWater = -Infinity;
const decisions = new Map<string, { enabled: boolean; at: number; ttl: number }>();
const reads = new Map<string, Promise<boolean>>();

/** Installed once by the composing host in each isolate, independently of admission. */
export function configureWorkspaceSubscriptionEnrollment(next: WorkspaceSubscriptionReader | undefined) {
  reader = next;
  enrollmentHighWater = -Infinity;
  decisions.clear();
  reads.clear();
}

export function workspaceSubscriptionEnrollmentConfigured(): boolean {
  return reader !== undefined;
}

async function readEnrollment(current: WorkspaceSubscriptionReader, installationId: string, provider: Provider) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), ENROLLMENT_TIMEOUT_MS);
  });
  try {
    const answer = await Promise.race([Promise.resolve().then(() => current(installationId, provider)), timeout]);
    if (typeof answer === 'boolean') return answer;
  } catch {
    // A failed, late or malformed answer is never authorization.
  } finally {
    clearTimeout(timer);
  }
  logAtMostEachMinute('workspace_subscription_enrollment_unavailable', 'warn');
  return undefined;
}

function cachedDecision(key: string) {
  const entry = decisions.get(key);
  const now = clock();
  enrollmentHighWater = Math.max(enrollmentHighWater, now);
  if (entry && enrollmentHighWater - entry.at < entry.ttl) return now >= entry.at && entry.enabled;
}

export function enrollmentRetryAfter(env: PlatformEnv, provider: Provider) {
  const id = requireInstallationScope(env)?.installationId;
  const entry = id && decisions.get(id + '/' + provider);
  if (entry && entry.ttl === UNANSWERED_ENROLLMENT_TTL_MS) {
    return Math.max(0, entry.at + entry.ttl - Math.max(clock(), enrollmentHighWater));
  }
}

/** Only call for the requested subscription, never for every provider in a selection batch. */
export function workspaceSubscriptionEnabled(env: PlatformEnv | undefined, provider: Provider): Promise<boolean> {
  return enrollmentDecision(env, provider, 'run');
}

// A delayed rejection can outlive the enrollment that authorized its send.
// Share pending confirmations and declines, but never reuse a positive.
export function confirmClaudeEnrollment(env: PlatformEnv) {
  return enrollmentDecision(env, 'anthropic', 'retire');
}

async function enrollmentDecision(env: PlatformEnv | undefined, provider: Provider, purpose: 'run' | 'retire') {
  const current = reader;
  if (!current || !subscriptionProviders.includes(provider)) return false;
  let installationId: string | undefined;
  try { installationId = requireInstallationScope(env)?.installationId; }
  catch { return false; }
  if (!installationId) return false;
  const key = installationId + '/' + provider + (purpose === 'retire' ? '/retire' : '');
  const cached = cachedDecision(key);
  if (cached !== undefined) return cached;
  const pendingRead = reads.get(key);
  if (pendingRead) return pendingRead;
  const nowAtRead = clock();
  const start = Math.max(nowAtRead, enrollmentHighWater);
  // A clock correction must not extend the deadline for removing a sign-in.
  const deadline = (purpose === 'retire' ? nowAtRead : start) + ENROLLMENT_TIMEOUT_MS;
  const read = readEnrollment(current, installationId, provider).then(answer => {
    // Replacing the reader invalidates even a pending read by the same function.
    if (reads.get(key) !== read) return false;
    reads.delete(key);
    decisions.delete(key);
    // Timers can run late. A positive decision ages from before the host read.
    const now = clock();
    enrollmentHighWater = Math.max(enrollmentHighWater, now);
    const enabled = answer === true && now >= start && enrollmentHighWater < deadline;
    if (enabled && purpose === 'retire') return true;
    const ttl = enabled || answer === false ? INSTALLATION_ADMISSION_TTL_MS : UNANSWERED_ENROLLMENT_TTL_MS;
    decisions.set(key, { enabled, at: enabled ? start : enrollmentHighWater, ttl });
    if (decisions.size > MAX_CACHED_INSTALLATIONS * subscriptionProviders.length) {
      const oldest = decisions.keys().next();
      if (!oldest.done) decisions.delete(oldest.value);
    }
    return enabled;
  });
  reads.set(key, read);
  return read;
}

interface EngineEnrollment {
  routes: readonly EngineRoute[];
}
export function engineEnrollment(env: PlatformEnv | undefined): EngineEnrollment | undefined {
  try {
    if (!deploymentServesManyInstallations(env)) return;
    // Synchronous consumers never start a read or inherit another request's scope.
    const id = requireInstallationScope(env)?.installationId;
    const routes: EngineRoute[] = [];
    if (id && reader) for (const provider of subscriptionProviders) {
      if (cachedDecision(id + '/' + provider)) routes.push({ engine: subscriptionEngines[provider] });
    }
    return { routes };
  } catch {
    return { routes: [] };
  }
}

export function engineEnrolled(env: PlatformEnv | undefined, subject: Partial<EngineRoute> = {}) {
  if (!env) return false;
  const enrollment = engineEnrollment(env);
  return !enrollment || enrollment.routes.some(route =>
    (subject.engine === undefined || subject.engine === route.engine));
}

type EngineEnv = PlatformEnv & { ENGINE: import('../sandbox/native/engine-routes.ts').EngineNamespace };

// Revocation must still reach the original object after its route disappears.
export function engineBound(env: unknown): env is EngineEnv {
  const platform = env as PlatformEnv | undefined;
  if (deploymentServesManyInstallations(platform) && !installationScopeOf(platform)) return false;
  const binding = platform?.ENGINE as Partial<EngineEnv['ENGINE']> | undefined;
  return typeof binding?.get === 'function' && typeof binding.idFromName === 'function';
}

export function enginesConfigured(env: unknown): env is EngineEnv {
  const enrollment = engineEnrollment(env as PlatformEnv | undefined);
  return enrollment ? !!enrollment.routes.length && engineBound(env) : nativeEnginesConfigured(env);
}

// Like engineEnrollment, treat an invalid tenancy declaration as no route.
export function standaloneEngineDeployment(env: unknown): boolean {
  try { return !deploymentServesManyInstallations(env as PlatformEnv | undefined); }
  catch { return false; }
}

// Enrollment describes capability only. A hosted operation must not even
// read the staged native input or look up a scheduled engine occurrence.
export function standaloneEnginesConfigured(env: unknown): env is EngineEnv {
  return standaloneEngineDeployment(env) && nativeEnginesConfigured(env);
}

// The state owner binds its own database. No request or serialized funding
// record can select the installation of a synchronous store or schedule read.
const scopes = new WeakMap<object, PlatformEnv>();
export function bindEngineEnv<T extends object>(key: T, env: PlatformEnv | undefined): T {
  if (env && deploymentServesManyInstallations(env)) {
    const current = scopes.get(key);
    if (current && installationScopeOf(current)?.installationId !== installationScopeOf(env)?.installationId) {
      throw new InstallationContextError('installation_context_mismatch', 'Wrong engine installation.');
    }
    scopes.set(key, env);
  }
  return key;
}
export function engineEnv(key: object) { return scopes.get(key); }
