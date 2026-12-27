import { NamedError } from '../core-error.ts';
import { encodeBase64Url } from '../security/base64url.ts';
import { trimmedNonEmpty } from '../security/content-validation.ts';
import {
  hostedGithubApp,
  forgetHostedGithubBindings,
  hostedGithubBindings,
  reportHostedGithubInstallationGone,
  type HostedGithubBinding,
} from './hosted-github.ts';
import { requireInstallationAdmitted } from './installation-admission.ts';
import { deploymentServesManyInstallations, installationScopeOf } from './installation-scope.ts';
import type { SettingsStore } from './settings-store.ts';

export const GITHUB_API_BASE = 'https://api.github.com';
/**
 * These GitHub hosts are reserved for the GitHub App integration: no custom
 * API connection may name one, so a pasted credential never reaches them
 * outside the App's repository scoping, token and hosted write budget.
 * `uploads.github.com` (release assets) is reserved but not routed: neither
 * the repository connectors nor container egress forward it, so no App token
 * is ever attached to it and it never spends the write budget.
 */
const GITHUB_APP_MANAGED_HOSTS = ['api.github.com', 'github.com', 'uploads.github.com'] as const;

const GITHUB_APP_MANAGED_HOST_SET = new Set<string>(GITHUB_APP_MANAGED_HOSTS);

export function isGithubAppManagedHost(host: string): boolean {
  return GITHUB_APP_MANAGED_HOST_SET.has(host.trim().toLowerCase().replace(/\.+$/, ''));
}

// Strict owner/repo shapes. These feed URL prefixes in the egress allow-list,
// so anything URL-normalization could collapse (dot segments) or reinterpret
// (metacharacters) must be impossible: `Acme/..` would otherwise normalize
// `https://api.github.com/repos/Acme/..` down to `/repos` and match EVERY
// repository. GitHub logins are alphanumeric+hyphen; repo names allow
// [A-Za-z0-9._-] but never `.` or `..` alone.
export const GITHUB_OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})?$/;
const GITHUB_REPO_NAME_PATTERN = /^(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;

export function isValidRepositoryFullName(fullName: string): boolean {
  const slash = fullName.indexOf('/');
  if (slash <= 0 || slash !== fullName.lastIndexOf('/')) return false;
  return (
    GITHUB_OWNER_PATTERN.test(fullName.slice(0, slash)) &&
    GITHUB_REPO_NAME_PATTERN.test(fullName.slice(slash + 1))
  );
}

type RepositoryGrantShape = {
  installationId: number | null;
  accountLogin: string;
  fullName: string;
  allRepos?: boolean | undefined;
};

/**
 * The one repository-grant invariant: a grant names exactly one repository, or
 * (`allRepos: true`) every repository of one account with an empty fullName.
 * The runtime filter drops anything else, so every write path must refuse it.
 * Runtime policy-only copies carry no installation id, so it is checked only
 * when `requireInstallation` is set (configured grants from Admin/management).
 */
export function isValidRepositoryGrantShape(
  grant: RepositoryGrantShape,
  options: { requireInstallation?: boolean } = {},
): boolean {
  if (!GITHUB_OWNER_PATTERN.test(grant.accountLogin)) return false;
  if (grant.allRepos === true) {
    return grant.fullName === '' &&
      (!options.requireInstallation || grant.installationId !== null);
  }
  return isValidRepositoryFullName(grant.fullName);
}

export const REPOSITORY_GRANT_SHAPE_MESSAGE =
  'Each repository grant must name one repository (fullName "owner/repo", allRepos omitted or false) ' +
  'or every repository of one account: for all repositories of an account, set fullName to "" ' +
  'and keep installationId and accountLogin.';

export const GITHUB_SETTING_KEYS = {
  appId: 'github.app.id',
  appSlug: 'github.app.slug',
  privateKey: 'github.app.private_key',
  webhookSecret: 'github.app.webhook_secret',
  // The App's bot account ({appId, slug, id}) that workspace commits are
  // authored as. Cached because the bot user id never changes for an App.
  botUser: 'github.app.bot_user',
  // Single-use CSRF state for the manifest setup flow; listed here so a
  // disconnect clears any half-finished setup handshake too.
  setupState: 'github.setup_state',
} as const;

export type GithubConnection =
  | { mode: 'none' }
  | {
      mode: 'app';
      appId: string;
      appSlug?: string;
      privateKeyPem: string;
      /** Only on a deployment serving many installations: the platform App, scoped to one installation. */
      platform?: GithubPlatformScope;
    };

/**
 * The installation a platform App connection serves and the GitHub accounts
 * it may mint for: its active bindings, from the host. Only
 * getGithubConnection creates one; every mint, listing and repository lookup
 * refuses a scope it did not create.
 */
export interface GithubPlatformScope {
  readonly installationId: string;
  readonly botUserId: number;
  readonly bindings: readonly HostedGithubBinding[];
}

/** A GitHub installation this connection may not use: unbound, not admitted, or a deployment serving many without its platform scope. */
export class GithubInstallationNotMintableError extends NamedError {
  readonly code = 'github_installation_not_mintable';
  constructor() {
    super('This GitHub installation is not available to this installation (github_installation_not_mintable).');
  }
}

const issuedPlatformScopes = new WeakSet<GithubPlatformScope>();

interface GithubInstallation {
  id: number;
  accountLogin: string;
  accountType: string;
}

interface GithubRepository {
  fullName: string;
  private: boolean;
  defaultBranch: string;
}

interface GithubRepositoryPage {
  repositories: GithubRepository[];
  totalCount: number;
  /** True when the page cap stopped enumeration before the account's full repository list. */
  truncated: boolean;
}

interface GithubManifestConversion {
  id: number;
  slug: string;
  privateKeyPem: string;
  // Absent when the created App has no webhook (e.g. a localhost dev install
  // whose manifest omitted hook_attributes). GitHub returns null in that case.
  webhookSecret?: string;
}

interface GithubSetupState {
  state: string;
  mintedAt: number;
  membershipId: string;
}

const GITHUB_SETUP_STATE_TTL_MS = 15 * 60 * 1_000;

export async function saveGithubSetupState(
  settings: SettingsStore,
  input: GithubSetupState,
): Promise<void> {
  const membershipIdValid = input.membershipId === input.membershipId.trim() &&
    input.membershipId.length > 0 &&
    input.membershipId.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(input.membershipId);
  if (!/^[a-f0-9]{32}$/.test(input.state) || !Number.isSafeInteger(input.mintedAt) ||
      !membershipIdValid) {
    throw new Error('GitHub setup state is invalid.');
  }
  await settings.setSetting(GITHUB_SETTING_KEYS.setupState, JSON.stringify({
    version: 2,
    ...input,
  }));
}

export async function consumeGithubSetupState(
  settings: SettingsStore,
  candidate: string,
  now = Date.now(),
): Promise<GithubSetupState | undefined> {
  const stored = await settings.getSetting(GITHUB_SETTING_KEYS.setupState);
  if (!stored) return undefined;
  const parsed = parseGithubSetupState(stored);
  if (!parsed || parsed.state !== candidate) return undefined;
  const consumed = await settings.applySettingsPatch({
    expected: { key: GITHUB_SETTING_KEYS.setupState, value: stored },
    delete: [GITHUB_SETTING_KEYS.setupState],
  });
  if (!consumed) return undefined;
  if (now < parsed.mintedAt || now - parsed.mintedAt >= GITHUB_SETUP_STATE_TTL_MS) {
    return undefined;
  }
  return parsed;
}

function parseGithubSetupState(raw: string): GithubSetupState | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 2 || typeof parsed.state !== 'string' ||
        typeof parsed.mintedAt !== 'number' ||
        typeof parsed.membershipId !== 'string') {
      return undefined;
    }
    return {
      state: parsed.state,
      mintedAt: parsed.mintedAt,
      membershipId: parsed.membershipId,
    };
  } catch {
    // Pre-membership setup states carried durable global authority without a
    // live actor to recheck. Invalidate them across the upgrade boundary.
    return undefined;
  }
}

type FetchImpl = typeof fetch;

interface CachedInstallationToken {
  token: string;
  expiresAt: string;
  validUntilMs: number;
}

const INSTALLATION_TOKEN_EARLY_EXPIRY_MS = 5 * 60 * 1_000;
const INSTALLATION_TOKEN_REQUEST_TIMEOUT_MS = 10_000;
const installationTokenCache = new Map<string, CachedInstallationToken>();
const installationTokenInflight = new Map<
  string,
  Promise<{ token: string; expiresAt: string }>
>();

const GITHUB_HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'chickpea',
} as const;

export function normalizePrivateKeyPem(pem: string): string {
  if (pemBody(pem, 'PRIVATE KEY')) {
    return pem;
  }
  const pkcs1 = pemBody(pem, 'RSA PRIVATE KEY');
  if (!pkcs1) {
    throw new Error('Invalid RSA private key PEM');
  }
  return armorPem('PRIVATE KEY', pkcs1ToPkcs8(pkcs1));
}

export async function mintAppJwt(input: {
  appId: string | number;
  privateKeyPem: string;
  nowSec: number;
}): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('WebCrypto is unavailable');
  }
  const pkcs8 = pemBody(normalizePrivateKeyPem(input.privateKeyPem), 'PRIVATE KEY');
  if (!pkcs8) {
    throw new Error('Invalid PKCS#8 private key PEM');
  }
  const key = await subtle.importKey(
    'pkcs8',
    copiedArrayBuffer(pkcs8),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const header = base64UrlJson({ alg: 'RS256', typ: 'JWT' });
  const payload = base64UrlJson({
    iat: input.nowSec - 60,
    exp: input.nowSec + 540,
    iss: String(input.appId),
  });
  const signingInput = `${header}.${payload}`;
  const signature = await subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${encodeBase64Url(new Uint8Array(signature))}`;
}

/**
 * The deployment's GitHub App connection. On a deployment serving many
 * installations, decided from `env` and from the deployment's own variables
 * so a caller that omits `env` still gets it, the connection is the host's
 * platform App scoped to `env`'s installation and its active bindings, or
 * none; it never reads the tenant's `github.app.*` settings or the
 * deployment's GITHUB_APP_* variables. Standalone reads those, as before.
 */
export async function getGithubConnection(
  settings: SettingsStore,
  env?: Record<string, unknown>,
): Promise<GithubConnection> {
  if (deploymentServesManyInstallations(env)) return hostedGithubConnection(env);
  const [storedAppId, storedAppSlug, storedPrivateKey] = await settings.getSettings([
    GITHUB_SETTING_KEYS.appId,
    GITHUB_SETTING_KEYS.appSlug,
    GITHUB_SETTING_KEYS.privateKey,
  ]);
  const appId = trimmedNonEmpty(process.env.GITHUB_APP_ID) ?? trimmedNonEmpty(storedAppId);
  const privateKey =
    trimmedNonEmpty(process.env.GITHUB_APP_PRIVATE_KEY) ?? trimmedNonEmpty(storedPrivateKey);
  if (appId && privateKey) {
    const appSlug = trimmedNonEmpty(storedAppSlug);
    return {
      mode: 'app',
      appId,
      ...(appSlug ? { appSlug } : {}),
      // Deliberately NOT normalized here: connection discovery backs the
      // status route, and a malformed stored key must yield a recoverable
      // "installations unavailable" state, not a 500 that hides the
      // disconnect controls. mintAppJwt normalizes (and throws) at use time.
      privateKeyPem: privateKey,
    };
  }
  return { mode: 'none' };
}

/**
 * `getGithubConnection`, with an installation's bound accounts read from the
 * host now. An account connected in the last 30 seconds may be missing from
 * the list this isolate cached, so whatever would tell a person an account
 * is not connected reads it here.
 */
export async function freshGithubConnection(
  settings: SettingsStore,
  env?: Record<string, unknown>,
): Promise<GithubConnection> {
  const scope = deploymentServesManyInstallations(env) ? installationScopeOf(env) : undefined;
  if (scope) forgetHostedGithubBindings(scope.installationId);
  return getGithubConnection(settings, env);
}

async function hostedGithubConnection(env: Record<string, unknown> | undefined): Promise<GithubConnection> {
  const scope = installationScopeOf(env);
  if (!scope) return { mode: 'none' };
  const app = await hostedGithubApp();
  if (!app) return { mode: 'none' };
  const bindings = (await hostedGithubBindings(scope.installationId)).filter((binding) => binding.status === 'active');
  if (!bindings.length) return { mode: 'none' };
  const platform: GithubPlatformScope = Object.freeze({
    installationId: scope.installationId,
    botUserId: app.botUserId,
    bindings: Object.freeze(bindings),
  });
  issuedPlatformScopes.add(platform);
  return { mode: 'app', appId: app.appId, appSlug: app.appSlug, privateKeyPem: app.privateKeyPem, platform };
}

/**
 * The connection's platform scope when it serves one installation of many,
 * undefined on standalone. Refuses a scope getGithubConnection did not
 * create, and a deployment serving many installations without one (a
 * standalone-shaped connection there would mint for any installation ID).
 */
function platformScopeOf(app: Extract<GithubConnection, { mode: 'app' }>): GithubPlatformScope | undefined {
  if (app.platform) {
    if (!issuedPlatformScopes.has(app.platform)) throw new GithubInstallationNotMintableError();
    return app.platform;
  }
  if (deploymentServesManyInstallations()) throw new GithubInstallationNotMintableError();
  return undefined;
}

const sameGithubLogin = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

/**
 * The one place a repository grant's installation for minting comes from.
 * Standalone: the grant's own installation ID. Serving many installations:
 * the installation's active binding for the grant's account, whatever ID the
 * grant stores, or none.
 */
export function mintableInstallation(
  conn: GithubConnection,
  grant: { accountLogin: string; installationId: number | null; fullName?: string; allRepos?: boolean | undefined },
): number | undefined {
  if (conn.mode !== 'app') return undefined;
  let platform: GithubPlatformScope | undefined;
  try {
    platform = platformScopeOf(conn);
  } catch {
    return undefined;
  }
  if (!platform) return grant.installationId ?? undefined;
  // A repository outside the grant's own account is never this binding's, even
  // though GitHub would refuse the token there anyway.
  if (grant.allRepos !== true && grant.fullName !== undefined &&
      !sameGithubLogin(grant.fullName.split('/')[0] ?? '', grant.accountLogin)) {
    return undefined;
  }
  return platform.bindings.find((binding) => sameGithubLogin(binding.accountLogin, grant.accountLogin))
    ?.githubInstallationId;
}

/** Whether this connection may use a GitHub installation ID: always on standalone, an active binding of its own otherwise. */
export function connectionHoldsInstallation(conn: GithubConnection, installationId: number): boolean {
  if (conn.mode !== 'app') return false;
  try {
    const platform = platformScopeOf(conn);
    return !platform || platform.bindings.some((binding) => binding.githubInstallationId === installationId);
  } catch {
    return false;
  }
}

/** Refuses a mint for an installation this connection does not hold, or for an installation the host no longer admits. */
async function admitInstallationMint(
  app: Extract<GithubConnection, { mode: 'app' }>,
  installationId: number,
): Promise<GithubPlatformScope | undefined> {
  const platform = platformScopeOf(app);
  if (!platform) return undefined;
  if (!platform.bindings.some((binding) => binding.githubInstallationId === installationId)) {
    throw new GithubInstallationNotMintableError();
  }
  await requireInstallationAdmitted(platform.installationId);
  return platform;
}

export interface GithubAppBotUser {
  appId: string;
  slug: string;
  id: number;
}

interface CachedGithubAppBotUser extends GithubAppBotUser {
  resolvedAt: number;
}

const BOT_USER_REFRESH_AFTER_MS = 24 * 60 * 60 * 1_000;
const BOT_USER_RETRY_AFTER_MS = 10 * 60 * 1_000;
const botUserRetryAfter = new Map<string, number>();

/**
 * The connected App's bot account, cached with the connection and refreshed
 * daily so a renamed App is picked up. The slug comes from GET /app; the bot
 * user id is public (GET /users/<slug>[bot]). A failed refresh keeps the
 * cached account; with none, the result is undefined and GitHub is retried at
 * most every ten minutes per isolate. On a deployment serving many
 * installations the platform App's bot comes from the host, and no tenant
 * setting is read or written.
 */
export async function resolveGithubAppBotUser(
  settings: SettingsStore,
  fetchImpl: FetchImpl = fetch,
  env?: Record<string, unknown>,
): Promise<GithubAppBotUser | undefined> {
  const connection = await getGithubConnection(settings, env);
  if (connection.mode !== 'app') return undefined;
  const platform = platformScopeOf(connection);
  if (platform) {
    return connection.appSlug ? { appId: connection.appId, slug: connection.appSlug, id: platform.botUserId } : undefined;
  }
  const stored = parseBotUser(await settings.getSetting(GITHUB_SETTING_KEYS.botUser));
  const cached = stored?.appId === connection.appId
    ? { appId: stored.appId, slug: stored.slug, id: stored.id }
    : undefined;
  const now = Date.now();
  if (cached && stored && now - stored.resolvedAt < BOT_USER_REFRESH_AFTER_MS) return cached;
  if ((botUserRetryAfter.get(connection.appId) ?? 0) > now) return cached;
  try {
    const appResponse = await githubFetch(
      `${GITHUB_API_BASE}/app`,
      { headers: githubHeaders(`Bearer ${await currentAppJwt(connection)}`) },
      fetchImpl,
    );
    const app: unknown = await appResponse.json();
    if (!isRecord(app) || typeof app.slug !== 'string' || app.slug === '') {
      throw new Error('GitHub App response was invalid');
    }
    const login = `${app.slug}[bot]`;
    const userResponse = await githubFetch(
      `${GITHUB_API_BASE}/users/${encodeURIComponent(login)}`,
      { headers: githubHeaders() },
      fetchImpl,
    );
    const user: unknown = await userResponse.json();
    if (
      !isRecord(user) ||
      typeof user.id !== 'number' ||
      !Number.isSafeInteger(user.id) ||
      user.id < 1 ||
      typeof user.login !== 'string' ||
      user.login.toLowerCase() !== login.toLowerCase()
    ) {
      throw new Error('GitHub App bot user response was invalid');
    }
    const botUser: GithubAppBotUser = { appId: connection.appId, slug: app.slug, id: user.id };
    await settings.setSetting(
      GITHUB_SETTING_KEYS.botUser,
      JSON.stringify({ ...botUser, resolvedAt: now } satisfies CachedGithubAppBotUser),
    );
    botUserRetryAfter.delete(connection.appId);
    return botUser;
  } catch {
    botUserRetryAfter.set(connection.appId, now + BOT_USER_RETRY_AFTER_MS);
    return cached;
  }
}

/** Test seam: forget failed bot-user lookups. */
export function resetGithubAppBotUserRetryForTests(): void {
  botUserRetryAfter.clear();
}

function parseBotUser(raw: string | undefined): CachedGithubAppBotUser | undefined {
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      isRecord(value) &&
      typeof value.appId === 'string' &&
      typeof value.slug === 'string' &&
      typeof value.id === 'number' &&
      Number.isSafeInteger(value.id)
    ) {
      const resolvedAt = typeof value.resolvedAt === 'number' ? value.resolvedAt : 0;
      return { appId: value.appId, slug: value.slug, id: value.id, resolvedAt };
    }
  } catch {
    // A corrupt cache entry resolves again.
  }
  return undefined;
}

/**
 * The App's installations. Serving many installations, only the
 * installation's own bindings, without asking GitHub: the App's full list
 * names every installation's accounts.
 */
export async function listInstallations(
  conn: GithubConnection,
  fetchImpl: FetchImpl = fetch,
): Promise<GithubInstallation[]> {
  const app = requireAppConnection(conn);
  const platform = platformScopeOf(app);
  if (platform) {
    return platform.bindings.map((binding) => ({
      id: binding.githubInstallationId,
      accountLogin: binding.accountLogin,
      accountType: binding.accountType,
    }));
  }
  const jwt = await currentAppJwt(app);
  const installations: GithubInstallation[] = [];
  for (let page = 1; page <= 3; page += 1) {
    const response = await githubFetch(
      `${GITHUB_API_BASE}/app/installations?per_page=100&page=${page}`,
      { headers: githubHeaders(`Bearer ${jwt}`) },
      fetchImpl,
    );
    const raw = await response.json();
    if (!Array.isArray(raw)) {
      throw new Error('GitHub installations response was invalid');
    }
    const pageInstallations = raw.map(parseInstallation);
    installations.push(...pageInstallations);
    if (pageInstallations.length < 100) break;
  }
  return installations;
}

/**
 * Resolve the App installation that can access one exact repository.
 * A 404 is deliberately returned as null: GitHub uses the same status for a
 * missing repository and one the App cannot access, and callers must not claim
 * a more specific cause. Other failures retain githubErrorStatus metadata.
 * Serving many installations, only the installation's own binding for the
 * repository's owner, and only while GitHub resolves the repository to it
 * (a repository transferred elsewhere resolves to null).
 */
export async function getRepositoryInstallation(
  conn: GithubConnection,
  fullName: string,
  fetchImpl: FetchImpl = fetch,
): Promise<GithubInstallation | null> {
  const app = requireAppConnection(conn);
  if (!isValidRepositoryFullName(fullName)) {
    throw new Error('Invalid GitHub repository');
  }
  const [owner, repo] = fullName.split('/') as [string, string];
  const platform = platformScopeOf(app);
  const bound = platform?.bindings.find((binding) => sameGithubLogin(binding.accountLogin, owner));
  if (platform && !bound) return null;
  if (platform) await requireInstallationAdmitted(platform.installationId);
  const jwt = await currentAppJwt(app);
  try {
    const response = await githubFetch(
      `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`,
      { headers: githubHeaders(`Bearer ${jwt}`) },
      fetchImpl,
    );
    const installation = parseInstallation(await response.json());
    return bound && installation.id !== bound.githubInstallationId ? null : installation;
  } catch (error) {
    if (githubErrorStatus(error) === 404) return null;
    throw error;
  }
}

export async function listInstallationRepos(
  conn: GithubConnection,
  installationId: number,
  opts: { q?: string; page?: number } = {},
  fetchImpl: FetchImpl = fetch,
): Promise<GithubRepositoryPage> {
  const app = requireAppConnection(conn);
  const firstPage = opts.page ?? 1;
  if (!Number.isInteger(firstPage) || firstPage < 1) {
    throw new Error('Invalid GitHub repository page');
  }
  if (!Number.isSafeInteger(installationId) || installationId < 1) {
    throw new Error('Invalid GitHub installation id');
  }
  let appTotalCount: number | undefined;
  // Listing needs only repository metadata — never mint a broader token for
  // an admin-console enumeration than the endpoint requires.
  const { token } = await createInstallationToken(
    app,
    installationId,
    { permissions: { metadata: 'read' } },
    fetchImpl,
  );

  const repositories: GithubRepository[] = [];
  // A filtered search must reach past the first pages: the q filter applies
  // AFTER fetching, so a shallow cap would make repositories beyond it
  // unfindable even by exact name. Unfiltered listings stay shallow.
  const maxPages = opts.q?.trim() ? 10 : 3;
  let lastPageFull = false;
  for (let offset = 0; offset < maxPages; offset += 1) {
    const page = firstPage + offset;
    const query = new URLSearchParams({ per_page: '100', page: String(page) });
    const response = await githubFetch(
      `${GITHUB_API_BASE}/installation/repositories?${query.toString()}`,
      { headers: githubHeaders(`Bearer ${token}`) },
      fetchImpl,
    );
    const raw: unknown = await response.json();
    if (!isRecord(raw) || !Array.isArray(raw.repositories)) {
      throw new Error('GitHub installation repositories response was invalid');
    }
    const rawRepositories = raw.repositories;
    if (typeof raw.total_count === 'number' && Number.isFinite(raw.total_count)) {
      appTotalCount = raw.total_count;
    }
    repositories.push(...rawRepositories.map(parseRepository));
    lastPageFull = rawRepositories.length >= 100;
    if (rawRepositories.length < 100) break;
    if (appTotalCount !== undefined && repositories.length >= appTotalCount) {
      lastPageFull = false;
      break;
    }
  }

  const query = opts.q?.trim().toLowerCase();
  return {
    repositories: query
      ? repositories.filter((repository) => repository.fullName.toLowerCase().includes(query))
      : repositories,
    totalCount: appTotalCount ?? repositories.length,
    // Callers surface this so a repo beyond the cap reads as "not shown",
    // never as "does not exist".
    truncated: lastPageFull,
  };
}

export async function createInstallationToken(
  conn: GithubConnection,
  installationId: number,
  options: {
    repositories?: string[];
    permissions?: Record<string, string>;
  },
  fetchImpl: FetchImpl = fetch,
): Promise<{ token: string; expiresAt: string }> {
  const app = requireAppConnection(conn);
  if (!Number.isSafeInteger(installationId) || installationId < 1) {
    throw new Error('Invalid GitHub installation id');
  }
  const platform = await admitInstallationMint(app, installationId);
  const jwt = await currentAppJwt(app);
  let response: Response;
  try {
    response = await githubFetch(
      `${GITHUB_API_BASE}/app/installations/${installationId}/access_tokens`,
      {
        method: 'POST',
        headers: githubHeaders(`Bearer ${jwt}`, true),
        body: JSON.stringify(options),
        signal: AbortSignal.timeout(INSTALLATION_TOKEN_REQUEST_TIMEOUT_MS),
      },
      fetchImpl,
    );
  } catch (error) {
    // GitHub no longer knows a bound installation: the host re-reads GitHub and ends the binding if so.
    if (platform && githubErrorStatus(error) === 404) {
      await reportHostedGithubInstallationGone(platform.installationId, installationId);
    }
    throw error;
  }
  const raw: unknown = await response.json();
  if (!isRecord(raw) || typeof raw.token !== 'string' || typeof raw.expires_at !== 'string') {
    throw new Error('GitHub installation token response was invalid');
  }
  return { token: raw.token, expiresAt: raw.expires_at };
}

/**
 * Runtime-only token cache. Keeping it outside createInstallationToken avoids
 * reusing an admin enumeration token (minted with different permissions) for
 * an agent turn. The cache key follows GitHub's repository down-scope and the
 * permissions asked for, so a practice run's read-only token and a Slack
 * turn's write token are never shared; an omitted repository set
 * intentionally collapses all installation-wide requests.
 * Serving many installations, the mint gate runs before the cache, and the
 * key carries the installation served, so an unbound GitHub installation
 * never reaches a cached token.
 */
export async function getCachedInstallationToken(
  conn: GithubConnection,
  installationId: number,
  options: {
    repositories?: string[];
    permissions?: Record<string, string>;
  },
  fetchImpl: FetchImpl = fetch,
): Promise<{ token: string; expiresAt: string }> {
  const app = requireAppConnection(conn);
  const platform = await admitInstallationMint(app, installationId);
  const nowMs = Date.now();
  for (const [key, entry] of installationTokenCache) {
    if (nowMs >= entry.validUntilMs) installationTokenCache.delete(key);
  }
  const cacheKey = installationTokenCacheKey(
    app.appId,
    platform?.installationId,
    installationId,
    options.repositories,
    options.permissions,
  );
  const cached = installationTokenCache.get(cacheKey);
  if (cached) {
    return { token: cached.token, expiresAt: cached.expiresAt };
  }

  const inflight = installationTokenInflight.get(cacheKey);
  if (inflight) return inflight;

  const mint = (async () => {
    const result = await createInstallationToken(app, installationId, options, fetchImpl);
    const expiresAtMs = Date.parse(result.expiresAt);
    const validUntilMs = expiresAtMs - INSTALLATION_TOKEN_EARLY_EXPIRY_MS;
    if (Number.isFinite(validUntilMs) && validUntilMs > Date.now()) {
      installationTokenCache.set(cacheKey, { ...result, validUntilMs });
    }
    return result;
  })();
  installationTokenInflight.set(cacheKey, mint);
  try {
    return await mint;
  } finally {
    if (installationTokenInflight.get(cacheKey) === mint) {
      installationTokenInflight.delete(cacheKey);
    }
  }
}

export async function exchangeGithubAppManifest(
  code: string,
  fetchImpl: FetchImpl = fetch,
): Promise<GithubManifestConversion> {
  // A deployment serving many installations uses the host's platform App; no tenant creates its own.
  if (deploymentServesManyInstallations()) throw new GithubInstallationNotMintableError();
  const response = await githubFetch(
    `${GITHUB_API_BASE}/app-manifests/${encodeURIComponent(code)}/conversions`,
    { method: 'POST', headers: githubHeaders() },
    fetchImpl,
  );
  const raw: unknown = await response.json();
  if (
    !isRecord(raw) ||
    typeof raw.id !== 'number' ||
    !Number.isSafeInteger(raw.id) ||
    typeof raw.slug !== 'string' ||
    typeof raw.pem !== 'string'
  ) {
    throw new Error('GitHub App manifest conversion response was invalid');
  }
  // webhook_secret is null when the App has no webhook (localhost dev). Only
  // carry it through when GitHub actually returned one.
  return {
    id: raw.id,
    slug: raw.slug,
    privateKeyPem: raw.pem,
    ...(typeof raw.webhook_secret === 'string' ? { webhookSecret: raw.webhook_secret } : {}),
  };
}

function requireAppConnection(
  conn: GithubConnection,
): Extract<GithubConnection, { mode: 'app' }> {
  if (conn.mode !== 'app') {
    throw new Error('GitHub App is not configured');
  }
  return conn;
}

function installationTokenCacheKey(
  appId: string,
  scope: string | undefined,
  installationId: number,
  repositories: string[] | undefined,
  permissions: Record<string, string> | undefined,
): string {
  const repositorySet =
    repositories === undefined ? null : [...new Set(repositories)].sort();
  const permissionSet =
    permissions === undefined ? null : Object.entries(permissions).sort(([left], [right]) => left.localeCompare(right));
  return JSON.stringify(['app', appId, scope ?? null, installationId, repositorySet, permissionSet]);
}

async function currentAppJwt(
  conn: Extract<GithubConnection, { mode: 'app' }>,
): Promise<string> {
  return mintAppJwt({
    appId: conn.appId,
    privateKeyPem: conn.privateKeyPem,
    nowSec: Math.floor(Date.now() / 1_000),
  });
}

async function githubFetch(
  url: string,
  init: RequestInit,
  fetchImpl: FetchImpl,
): Promise<Response> {
  // Every GitHub call gets a deadline: a stalled response must not leave the
  // admin status, picker, or setup callback pending indefinitely.
  const signal =
    init.signal ??
    (typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(INSTALLATION_TOKEN_REQUEST_TIMEOUT_MS)
      : undefined);
  const response = await fetchImpl(url, { ...init, ...(signal ? { signal } : {}) });
  if (!response.ok) {
    const error: Error & { status?: number; rateLimited?: boolean } = new Error(
      `GitHub API request failed with status ${response.status}`,
    );
    // Carried so callers can distinguish a validation rejection (422 — e.g. a
    // stale repository name) from outages they must not retry-amplify.
    error.status = response.status;
    error.rateLimited =
      response.status === 429 ||
      response.headers.get('retry-after') !== null ||
      response.headers.get('x-ratelimit-remaining') === '0';
    throw error;
  }
  return response;
}

export function githubErrorStatus(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const status = (error as Error & { status?: unknown }).status;
  return typeof status === 'number' ? status : undefined;
}

export function githubErrorIsRateLimited(error: unknown): boolean {
  return error instanceof Error &&
    (error as Error & { rateLimited?: unknown }).rateLimited === true;
}

function githubHeaders(authorization?: string, json = false): Headers {
  const headers = new Headers(GITHUB_HEADERS);
  if (authorization) headers.set('Authorization', authorization);
  if (json) headers.set('Content-Type', 'application/json');
  return headers;
}

function parseInstallation(raw: unknown): GithubInstallation {
  if (
    !isRecord(raw) ||
    typeof raw.id !== 'number' ||
    !Number.isSafeInteger(raw.id) ||
    !isRecord(raw.account) ||
    typeof raw.account.login !== 'string' ||
    typeof raw.account.type !== 'string'
  ) {
    throw new Error('GitHub installation response entry was invalid');
  }
  return {
    id: raw.id,
    accountLogin: raw.account.login,
    accountType: raw.account.type,
  };
}

function parseRepository(raw: unknown): GithubRepository {
  if (
    !isRecord(raw) ||
    typeof raw.full_name !== 'string' ||
    typeof raw.private !== 'boolean' ||
    typeof raw.default_branch !== 'string'
  ) {
    throw new Error('GitHub repository response entry was invalid');
  }
  return {
    fullName: raw.full_name,
    private: raw.private,
    defaultBranch: raw.default_branch,
  };
}

function pemBody(pem: string, label: string): Uint8Array | null {
  const match = pem.match(
    new RegExp(`-----BEGIN ${label}-----([\\s\\S]*?)-----END ${label}-----`),
  );
  if (!match?.[1]) return null;
  const base64 = match[1].replace(/\s+/g, '');
  if (!base64) return null;
  try {
    return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = Uint8Array.of(0x02, 0x01, 0x00);
  const algorithm = derSequence(
    Uint8Array.of(0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01),
    Uint8Array.of(0x05, 0x00),
  );
  const privateKey = concatBytes(Uint8Array.of(0x04), derLength(pkcs1.length), pkcs1);
  return derSequence(version, algorithm, privateKey);
}

function derSequence(...parts: Uint8Array[]): Uint8Array {
  const body = concatBytes(...parts);
  return concatBytes(Uint8Array.of(0x30), derLength(body.length), body);
}

function derLength(length: number): Uint8Array {
  if (length < 0x80) return Uint8Array.of(length);
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function armorPem(label: string, bytes: Uint8Array): string {
  const base64 = base64Bytes(bytes);
  const lines = base64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function base64UrlJson(value: object): string {
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function base64Bytes(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function copiedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}
