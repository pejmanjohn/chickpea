import { escapeHtml } from '../security/html-escape.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import { CONNECTOR_LOGOS } from '../config/connector-logos.ts';
import { MODEL_PROVIDER_LOGOS } from './model-provider-logos.ts';
import {
  CONNECTOR_PRESETS,
  GOOGLE_WORKSPACE_SERVICE_PRESETS,
  MANAGED_CONNECTOR_PRESETS,
  CONNECTION_CATALOG_PRESETS,
  presetForDeployment,
} from '../config/presets.ts';
import { GOOGLE_WORKSPACE_SCOPE_OPTIONS } from '../config/api-oauth-policy.ts';
import {
  SUGGESTED_SKILL_CATEGORIES,
  SUGGESTED_SKILLS,
} from '../config/suggested-skills.ts';
import { STARTER_AGENTS } from '../config/starter-agents.ts';
import { AUTH_BRAND_HTML } from '../auth/brand.ts';
import { safeSlackLoginDestination } from '../auth/setup-handoff.ts';
import {
  CHICKPEA_FAVICON_HTML,
  CHICKPEA_MARK_HTML,
  CHICKPEA_WORDMARK_CSS,
  CHICKPEA_WORDMARK_HTML,
} from '../brand/chickpea-mark.ts';
import type { SlackSetupTransaction } from '../identity/types.ts';
import { onboardingStepIndex, onboardingSteps, type OnboardingStep, type OnboardingStepId } from './onboarding-steps.ts';
import {
  ONBOARDING_SCENE_CSS,
  onboardingSceneHtml,
  onboardingSceneId,
  onboardingScenesHtml,
  type OnboardingSceneId,
} from './onboarding-scenes.ts';
import type { SlackAppManifest } from '../slack/app-manifest.ts';
import { hostPageScriptTag } from './host-script.ts';
import { ADMIN_FONTS, fontFaceCss, JOURNEY_FONTS } from '../assets/fonts.ts';
import {
  ADMIN_UI_SCRIPT_PATH,
  ADMIN_UI_SLACK_RENDER_SCRIPT_PATH,
  ADMIN_UI_SLACK_RENDER_STYLESHEET_PATH,
  ADMIN_UI_TRIGGERS_SCRIPT_PATH,
  ADMIN_UI_WEB_CHAT_SCRIPT_PATH,
  ADMIN_UI_WEB_CHAT_STYLESHEET_PATH,
  ADMIN_UI_STYLESHEET_PATH,
  adminUiAssetUrl,
} from './ui-assets.ts';

const SLACK_LOGO_DATA_URL =
  'data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iNTQiIGhlaWdodD0iNTQiIHZpZXdCb3g9IjAgMCA1NCA1NCIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj4KPGcgY2xpcC1wYXRoPSJ1cmwoI2NsaXAwXzQxMjdfNzAxMDUpIj4KPHBhdGggZD0iTTExLjM3OSAzMy45OTkzQzExLjM3OSAzNy4xMzU4IDguODQ1MTIgMzkuNjUwNyA1LjcyNzYgMzkuNjUwN0MyLjYxMDA4IDM5LjY1MDcgMC4wNTcyMjA1IDM3LjExNjggMC4wNTcyMjA1IDMzLjk5OTNDMC4wNTcyMjA1IDMwLjg4MTcgMi41OTExIDI4LjM0NzkgNS43MDg2MiAyOC4zNDc5SDExLjM2VjMzLjk5OTNIMTEuMzc5WiIgZmlsbD0iI0UwMUU1QSIvPgo8cGF0aCBkPSJNMTQuMTk2MiAzMy45OTk3QzE0LjE5NjIgMzAuODYzMiAxNi43MzAxIDI4LjM0ODMgMTkuODQ3NiAyOC4zNDgzQzIyLjk2NTEgMjguMzQ4MyAyNS40OTkgMzAuODgyMiAyNS40OTkgMzMuOTk5N1Y0OC4xMzUzQzI1LjQ5OSA1MS4yNzE4IDIyLjk2NTEgNTMuNzg2NyAxOS44NDc2IDUzLjc4NjdDMTYuNzMwMSA1My43ODY3IDE0LjE5NjIgNTEuMjcxOCAxNC4xOTYyIDQ4LjEzNTNWMzMuOTk5N1oiIGZpbGw9IiNFMDFFNUEiLz4KPHBhdGggZD0iTTE5Ljg2NjIgMTEuMjY3M0MxNi43Mjk2IDExLjI2NzMgMTQuMjE0OCA4LjczMzQ3IDE0LjIxNDggNS42MTU5NEMxNC4yMTQ4IDIuNDk4NDIgMTYuNzQ4NiAtMC4wMzU0NTM4IDE5Ljg2NjIgLTAuMDM1NDUzOEMyMi45ODM3IC0wLjAzNTQ1MzggMjUuNTE3NSAyLjQ5ODQyIDI1LjUxNzUgNS42MTU5NFYxMS4yNjczSDE5Ljg2NjJaIiBmaWxsPSIjMzZDNUYwIi8+CjxwYXRoIGQ9Ik0xOS44NjgyIDE0LjEzMzRDMjMuMDA0NyAxNC4xMzM0IDI1LjUxOTYgMTYuNjY3MyAyNS41MTk2IDE5Ljc4NDhDMjUuNTE5NiAyMi45MDIzIDIyLjk4NTcgMjUuNDM2MiAxOS44NjgyIDI1LjQzNjJINS42NzU2NkMyLjUzOTE2IDI1LjQzNjIgMC4wMjQyNjE1IDIyLjkwMjMgMC4wMjQyNjE1IDE5Ljc4NDhDMC4wMjQyNjE1IDE2LjY2NzMgMi41NTgxNCAxNC4xMzM0IDUuNjc1NjYgMTQuMTMzNEgxOS44NjgyWiIgZmlsbD0iIzM2QzVGMCIvPgo8cGF0aCBkPSJNNDIuNTMyMyAxOS43ODUzQzQyLjUzMjMgMTYuNjQ4OCA0NS4wNjYyIDE0LjEzMzkgNDguMTgzNyAxNC4xMzM5QzUxLjMwMTIgMTQuMTMzOSA1My44MzUxIDE2LjY2NzggNTMuODM1MSAxOS43ODUzQzUzLjgzNTEgMjIuOTAyOCA1MS4zMDEyIDI1LjQzNjcgNDguMTgzNyAyNS40MzY3SDQyLjUzMjNWMTkuNzg1M1oiIGZpbGw9IiMyRUI2N0QiLz4KPHBhdGggZD0iTTM5LjcxMjYgMTkuNzkzNEMzOS43MTI2IDIyLjkyOTkgMzcuMTc4NyAyNS40NDQ4IDM0LjA2MTIgMjUuNDQ0OEMzMC45NDM2IDI1LjQ0NDggMjguNDA5OCAyMi45MTEgMjguNDA5OCAxOS43OTM0VjUuNjE5ODZDMjguNDA5OCAyLjQ4MzM2IDMwLjk0MzYgLTAuMDMxNTM5OSAzNC4wNjEyIC0wLjAzMTUzOTlDMzcuMTc4NyAtMC4wMzE1Mzk5IDM5LjcxMjYgMi40ODMzNiAzOS43MTI2IDUuNjE5ODZWMTkuNzkzNFoiIGZpbGw9IiMyRUI2N0QiLz4KPHBhdGggZD0iTTM0LjAzNzYgNDIuNDgyQzM3LjE3NDEgNDIuNDgyIDM5LjY4OSA0NS4wMTU4IDM5LjY4OSA0OC4xMzM0QzM5LjY4OSA1MS4yNTA5IDM3LjE1NTIgNTMuNzg0OCAzNC4wMzc2IDUzLjc4NDhDMzAuOTIwMSA1My43ODQ4IDI4LjM4NjIgNTEuMjUwOSAyOC4zODYyIDQ4LjEzMzRWNDIuNDgySDM0LjAzNzZaIiBmaWxsPSIjRUNCMjJFIi8+CjxwYXRoIGQ9Ik0zNC4wMzgxIDM5LjY1MDdDMzAuOTAxNiAzOS42NTA3IDI4LjM4NjcgMzcuMTE2OCAyOC4zODY3IDMzLjk5OTNDMjguMzg2NyAzMC44ODE4IDMwLjkyMDYgMjguMzQ3OSAzNC4wMzgxIDI4LjM0NzlINDguMjMwNkM1MS4zNjcxIDI4LjM0NzkgNTMuODgyIDMwLjg4MTggNTMuODgyIDMzLjk5OTNDNTMuODgyIDM3LjExNjggNTEuMzQ4MiAzOS42NTA3IDQ4LjIzMDYgMzkuNjUwN0gzNC4wMzgxWiIgZmlsbD0iI0VDQjIyRSIvPgo8L2c+CjxkZWZzPgo8Y2xpcFBhdGggaWQ9ImNsaXAwXzQxMjdfNzAxMDUiPgo8cmVjdCB3aWR0aD0iNTQiIGhlaWdodD0iNTQiIGZpbGw9IndoaXRlIi8+CjwvY2xpcFBhdGg+CjwvZGVmcz4KPC9zdmc+Cg==';

/**
 * Values the Admin application script reads at start-up. The script itself is
 * a static asset (see assets/admin-ui); it used to be inlined here, which put
 * ~250 KiB (gzip) of browser code inside the Worker's upload budget.
 */
export function adminUiConfig(input: {
  isCloudflare: boolean;
  usageAdminUi: boolean;
  workspaceAdminUi: boolean;
  installationOwner?: boolean;
  /** An Owner signed in as themselves, where the host offers each Agent its own Slack app. */
  agentSlackAppsOffered?: boolean;
  /**
   * Settings › Browser, where the operator connects their own Browserbase
   * project. False on a deployment serving many installations: its host
   * runs the browser.
   */
  browserSetupOffered?: boolean;
  /**
   * An Agent's Websites tab. On a deployment serving many installations,
   * only while its host's browser is on.
   */
  websiteLoginsOffered?: boolean;
  /**
   * The host's browser is off, but an Agent's saved website logins can
   * still be removed: its Websites tab shows for an Agent that has some,
   * with removing as the only action.
   */
  websiteLoginsRemoveOnly?: boolean;
  /**
   * False on a deployment serving many installations: its host runs the
   * deployment, so Admin leaves out guidance about environment variables and
   * secret bindings.
   */
  selfHosted?: boolean;
  /** True where the host offers the Plan page. */
  billingOffered?: boolean;
  /** Where the host offers "Help improve Chickpea": its privacy policy section. */
  helpImprovePrivacyUrl?: string | undefined;
  targetChip?: string | undefined;
  onboarding?: (AdminOnboardingPage & { steps: OnboardingStep[]; scenes: Record<OnboardingSceneId, string> }) | undefined;
  firstRun?: AdminFirstRun | undefined;
}): Record<string, unknown> {
  return {
    isCloudflare: input.isCloudflare,
    usageAdminUi: input.usageAdminUi,
    workspaceAdminUi: input.workspaceAdminUi,
    installationOwner: input.installationOwner === true,
    agentSlackAppsOffered: input.agentSlackAppsOffered === true,
    browserSetupOffered: input.browserSetupOffered !== false,
    websiteLoginsOffered: input.websiteLoginsOffered !== false,
    websiteLoginsRemoveOnly: input.websiteLoginsOffered === false && input.websiteLoginsRemoveOnly === true,
    selfHosted: input.selfHosted !== false,
    billingOffered: input.billingOffered === true,
    helpImproveOffered: input.helpImprovePrivacyUrl !== undefined,
    ...(input.helpImprovePrivacyUrl !== undefined ? { helpImprovePrivacyUrl: input.helpImprovePrivacyUrl } : {}),
    ...(input.targetChip ? { targetChip: input.targetChip } : {}),
    ...(input.onboarding ? { onboarding: input.onboarding } : {}),
    ...(input.firstRun ? { firstRun: input.firstRun } : {}),
    starterAgents: STARTER_AGENTS,
    connectorPresets: CONNECTOR_PRESETS.map(presetForDeployment),
    googleWorkspaceServicePresets: GOOGLE_WORKSPACE_SERVICE_PRESETS,
    managedConnectorPresets: MANAGED_CONNECTOR_PRESETS,
    connectionCatalogPresets: CONNECTION_CATALOG_PRESETS.map(presetForDeployment),
    connectorLogos: CONNECTOR_LOGOS,
    modelProviderLogos: MODEL_PROVIDER_LOGOS,
    suggestedSkillCategories: SUGGESTED_SKILL_CATEGORIES,
    suggestedSkills: SUGGESTED_SKILLS,
    googleWorkspaceScopes: GOOGLE_WORKSPACE_SCOPE_OPTIONS,
    wordmarkHtml: CHICKPEA_WORDMARK_HTML,
  };
}

/** A step in a journey page's bar: onboarding's own steps, or a journey's labels. */
type JourneyStep = Pick<OnboardingStep, 'label' | 'note'> & { id?: OnboardingStepId };

/**
 * The same step bar Admin's script paints, so the server's first paint
 * already shows every step. A skipped Connect agent step reads Skipped once
 * the journey is past it.
 */
function onboardingOrientationHtml(steps: readonly JourneyStep[], current: number, agentSkipped: boolean): string {
  const items = steps.map((step, index) => {
    const skipped = agentSkipped && step.id === 'agent' && index < current;
    const done = !skipped && index < current;
    const active = !done && !skipped && index === current;
    const className = skipped ? 'skipped' : done ? 'complete' : active ? 'active' : '';
    return `<li class="${className}"${active ? ' aria-current="step"' : ''}>${onboardingStepText(step, done ? 'Done' : skipped ? 'Skipped' : step.note)}</li>`;
  }).join('');
  return `<ol class="onboarding-orientation" role="list" aria-label="Onboarding progress">${items}</ol>`;
}

function onboardingStepText(step: JourneyStep, note: string | undefined): string {
  return `<span class="onboarding-step-label">${escapeHtml(step.label)}</span>${note ? `<span class="onboarding-step-note">${escapeHtml(note)}</span>` : ''}`;
}

function adminUiConfigJson(input: Parameters<typeof adminUiConfig>[0]): string {
  // A JSON island is inert data, but `</script` inside a string would still
  // end the element early; escaping `<` closes that off for every value.
  return JSON.stringify(adminUiConfig(input)).replace(/</g, '\\u003c');
}

/** What the Agents page's welcome needs from the server, for Owners and Admins. */
export interface AdminFirstRun {
  firstName: string | null;
  /** Null when the deployment has no public address a coding agent could reach. */
  prompt: string | null;
}

export interface AdminOnboardingPage {
  platformModelsOffered?: boolean;
  initial: Readonly<Record<string, unknown>> | null;
}

export function renderAdminPage(
  options: {
    usageAdminUi?: boolean;
    workspaceAdminUi?: boolean;
    installationOwner?: boolean;
    agentSlackAppsOffered?: boolean;
    browserSetupOffered?: boolean;
    websiteLoginsOffered?: boolean;
    websiteLoginsRemoveOnly?: boolean;
    selfHosted?: boolean;
    billingOffered?: boolean;
    helpImprovePrivacyUrl?: string | undefined;
    assetVersion?: string;
    onboarding?: AdminOnboardingPage | undefined;
    firstRun?: AdminFirstRun | undefined;
  } = {},
): string {
  // Target-aware setup and provider copy differs between the Node and
  // Cloudflare runtimes. The primary Admin chrome intentionally stays
  // product-focused and does not expose this deployment detail.
  const isCloudflare = isCloudflareTarget();
  const selfHosted = options.selfHosted !== false;
  const targetChip = !selfHosted ? undefined : isCloudflare ? 'cloudflare · workers' : 'local · node';
  const usageAdminUi = options.usageAdminUi === true;
  // Omission preserves the full Admin shell for callers and tests that do not
  // have a request principal. The authenticated route passes this explicitly.
  const workspaceAdminUi = options.workspaceAdminUi !== false;
  // Tests and fixtures render without a build; the authenticated route passes
  // the content hash so browsers never pair a new shell with a cached script.
  const assetVersion = options.assetVersion ?? 'dev';
  const onChickpeaModels = options.billingOffered === true && options.installationOwner === true &&
    options.onboarding?.platformModelsOffered !== false;
  const onboarding = options.onboarding && {
    initial: options.onboarding.initial,
    steps: onboardingSteps({ selfHosted, onChickpeaModels }),
    ...(onChickpeaModels
      ? { providerSteps: onboardingSteps({ selfHosted, onChickpeaModels: false }) } : {}),
    scenes: onboardingScenesHtml(),
  };
  const onboardingProgress = onboarding && onboardingOrientationHtml(
    onboarding.steps,
    onboardingStepIndex(onboarding.steps, onboarding.initial?.stage, onChickpeaModels),
    onboarding.initial?.connectAgentSkipped === true,
  );
  const companionApp = (onboarding?.initial?.companion as { app?: unknown } | undefined)?.app;
  const onboardingScene = onboarding && onboardingSceneHtml(
    onboardingSceneId({ stage: onboarding.initial?.stage, onChickpeaModels }),
    typeof companionApp === 'string' ? companionApp : null,
  );
  // No referrer policy: the browser default sends other sites only Admin's
  // origin, never a path. `same-origin` or `no-referrer` would also send
  // `Origin: null` on cross-origin form POSTs, such as the GitHub App manifest
  // form self-hosters submit to github.com.
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Chickpea · /admin</title>
${CHICKPEA_FAVICON_HTML}
<style>:root{${CHICKPEA_WORDMARK_CSS}}</style>
<link rel="stylesheet" href="${adminUiAssetUrl(ADMIN_UI_STYLESHEET_PATH, assetVersion)}">
<link rel="stylesheet" href="${adminUiAssetUrl(ADMIN_UI_SLACK_RENDER_STYLESHEET_PATH, assetVersion)}">
<link rel="stylesheet" href="${adminUiAssetUrl(ADMIN_UI_WEB_CHAT_STYLESHEET_PATH, assetVersion)}">${hostPageScriptTag()}
</head>
<body>
${onboarding ? `<div id="app" class="frame onboarding-frame" aria-busy="true"><main class="onboarding-shell">${onboardingScene}<div class="onboarding-shell-inner"><div class="onboarding-brand-row"><div class="onboarding-brand">${CHICKPEA_MARK_HTML}${CHICKPEA_WORDMARK_HTML}</div>${targetChip ? `<span class="onboarding-environment">${escapeHtml(targetChip)}</span>` : ''}</div>${onboardingProgress}</div></main></div>` : `<div id="app" class="frame primary-admin-shell" aria-busy="true">
  <header class="topbar">
    <div class="brand">
      ${CHICKPEA_MARK_HTML}
      ${CHICKPEA_WORDMARK_HTML}
    </div>
    <details class="topbar-menu"><summary aria-label="Menu"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"></path></svg></summary></details>
    <div class="actions actions-list"><span class="hint">Loading workspace&hellip;</span></div>
  </header>
  <div class="body">
    <nav class="rail primary-shell-sidebar" aria-label="Loading Chickpea">
      <div class="primary-shell-brand"><span class="brand-home">${CHICKPEA_MARK_HTML}${CHICKPEA_WORDMARK_HTML}</span></div>
      <div class="rail-context"><div class="rail-head"><span class="section-eyebrow">Loading workspace</span></div></div>
    </nav>
    <main class="main"><div class="main-inner"><div class="empty" role="status"><h1 class="page-title">Loading Chickpea&hellip;</h1><p class="hint">Reading your workspace configuration.</p></div></div></main>
  </div>
</div>`}
<p id="admin-status" class="sr-only" role="status" aria-live="polite"></p>
<script id="chickpea-admin-config" type="application/json">${adminUiConfigJson({
    isCloudflare, usageAdminUi, workspaceAdminUi, installationOwner: options.installationOwner === true,
    agentSlackAppsOffered: options.agentSlackAppsOffered === true,
    browserSetupOffered: options.browserSetupOffered !== false,
    websiteLoginsOffered: options.websiteLoginsOffered !== false,
    websiteLoginsRemoveOnly: options.websiteLoginsRemoveOnly === true, selfHosted,
    billingOffered: options.billingOffered === true, helpImprovePrivacyUrl: options.helpImprovePrivacyUrl,
    targetChip, onboarding, firstRun: options.firstRun,
  })}</script>
<script src="${adminUiAssetUrl(ADMIN_UI_SLACK_RENDER_SCRIPT_PATH, assetVersion)}"></script>
<script src="${adminUiAssetUrl(ADMIN_UI_WEB_CHAT_SCRIPT_PATH, assetVersion)}"></script>
<script src="${adminUiAssetUrl(ADMIN_UI_TRIGGERS_SCRIPT_PATH, assetVersion)}"></script>
<script src="${adminUiAssetUrl(ADMIN_UI_SCRIPT_PATH, assetVersion)}"></script>
</body>
</html>`;
}

type SlackAuthPurpose = 'first_owner' | 'login' | 'invitation';

interface SlackAuthWorkspace {
  teamId: string;
  teamName?: string;
}

/**
 * Shared, self-contained shell for every visible Slack identity journey,
 * including a host's own sign-in pages. Text fields are escaped; `body` is
 * trusted HTML the caller built.
 */
export function renderSlackJourneyPage(input: {
  surface: string;
  eyebrow?: string;
  title: string;
  intro?: string;
  titleSuccess?: boolean;
  status?: string;
  statusId?: string;
  body: string;
  alert?: string | undefined;
  rootAttributes?: string;
  /**
   * The step bar, under the brand row; steps before `current` show as done.
   * `current` is a step's ID, or an index, where the steps' length shows every step done.
   */
  progress?: { steps: readonly JourneyStep[]; current: OnboardingStepId | number } | undefined;
  /** The Agent a page is about: its avatar, name and handle above the title, with a small mark of where it stands. */
  agent?: SlackJourneyAgent | undefined;
  /** A success card above the eyebrow, such as the Slack workspace a person signed in to. */
  badge?: string | undefined;
  /**
   * A small link in the badge, after its text, such as one to pick a
   * different workspace. Only a same-origin path is linked; any other `href`
   * leaves the badge without it.
   */
  badgeAction?: SlackJourneyBadgeAction | undefined;
  /** Onboarding's split screen: this scene on the left, the page on the right. */
  scene?: Extract<OnboardingSceneId, 'sign-in' | 'add-to-slack'> | undefined;
}): string {
  const bar = input.progress;
  const progress = bar
    ? onboardingOrientationHtml(
      bar.steps,
      typeof bar.current === 'number' ? bar.current : bar.steps.findIndex((step) => step.id === bar.current),
      false,
    )
    : '';
  const badgeText = input.badge?.trim();
  const badge = badgeText ? slackJourneyBadgeHtml(badgeText, input.badgeAction) : '';
  const alert = input.alert
    ? `<div class="auth-alert" id="auth-error" role="alert" tabindex="-1">${escapeHtml(input.alert)}</div>`
    : '';
  // An empty status still renders its hidden live region so the setup client
  // script can surface a missing-capability message without reserving layout.
  const status = input.status !== undefined
    ? `<p class="auth-status"${input.statusId ? ` id="${escapeHtml(input.statusId)}"` : ''} role="status" aria-live="polite"${input.status ? '' : ' hidden'}>${escapeHtml(input.status)}</p>`
    : '';
  const title = input.titleSuccess
    ? `<div class="auth-title-line"><span class="auth-title-success" aria-hidden="true">&#10003;</span><h1 class="auth-title" id="auth-title">${escapeHtml(input.title)}</h1></div>`
    : `<h1 class="auth-title" id="auth-title">${escapeHtml(input.title)}</h1>`;
  const intro = input.intro
    ? `<p class="auth-intro">${escapeHtml(input.intro)}</p>`
    : '';
  const eyebrow = input.eyebrow === undefined ? '' : `<p class="auth-eyebrow">${escapeHtml(input.eyebrow)}</p>`;
  const agent = input.agent ? slackJourneyAgentHtml(input.agent) : '';
  const content = `${eyebrow}${agent}${title}${intro}${alert}${status}${input.body}`;
  const page = input.scene
    ? `<body class="auth-scened"><div class="auth-split"><div class="auth-split-brand">${AUTH_BRAND_HTML}</div>${onboardingSceneHtml(input.scene)}<main class="auth-card" aria-labelledby="auth-title">${progress}<div class="auth-body">${badge}${content}</div></main></div></body>`
    : `<body><main class="auth-card" aria-labelledby="auth-title">${AUTH_BRAND_HTML}${progress}${badge}${content}</main></body>`;
  return `<!doctype html><html lang="en" data-slack-auth-surface="${escapeHtml(input.surface)}"${input.rootAttributes ? ` ${input.rootAttributes}` : ''}><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
<title>Chickpea · ${escapeHtml(input.title)}</title>${CHICKPEA_FAVICON_HTML}${hostPageScriptTag()}
<style>
${JOURNEY_FONT_FACES_CSS}
:root{${CHICKPEA_WORDMARK_CSS}}
:root{--canvas:#f4ebd8;--card:#fffdf6;--well:#f8f1df;--ink:#3b3220;--muted:#6b5c42;--gold:#dda033;--gold-press:#b27e1f;--line:rgba(59,50,32,.16);--danger:#a83f34;--focus:#b05415;--success:#4f8a3f}*{box-sizing:border-box}html{color-scheme:light}body{margin:0;min-height:100dvh;display:grid;place-items:center;background:var(--canvas);color:var(--ink);font-family:Quicksand,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-weight:500;padding:clamp(12px,4vw,32px);overflow-wrap:anywhere}.auth-card{width:min(600px,100%);background:var(--card);border:1px solid var(--line);border-radius:22px;padding:clamp(22px,6vw,46px);box-shadow:0 14px 38px rgba(59,50,32,.1)}.auth-brand{display:flex;align-items:center;gap:10px;margin-bottom:30px}.auth-brand-mark{width:42px;height:42px;display:block}.auth-brand-name{font-weight:850;font-size:1.15rem}.auth-eyebrow{margin:0;color:var(--muted);font-size:.76rem;font-weight:850;letter-spacing:.09em;text-transform:uppercase}.auth-title-line{align-items:center;display:flex;gap:13px;margin:8px 0 10px}.auth-title{margin:8px 0 10px;font-family:"Baloo 2",Quicksand,system-ui,sans-serif;font-size:clamp(1.85rem,7vw,2.8rem);font-weight:800;line-height:1.02;letter-spacing:-.01em;text-wrap:balance}.auth-title-line .auth-title{margin:0}.auth-title-success{align-items:center;background:var(--success);border-radius:50%;color:#fff;display:inline-flex;flex:0 0 auto;font-size:1.15rem;font-weight:850;height:36px;justify-content:center;width:36px}.auth-intro,.auth-status,.auth-help{color:var(--muted);line-height:1.55}.auth-help a:not(.auth-link){color:#8a6410}.auth-status{min-height:1.5em;margin:14px 0}.auth-alert{margin:18px 0;border-left:4px solid var(--danger);border-radius:8px;background:#fff3ee;color:var(--danger);padding:12px 14px;font-weight:750;line-height:1.45}.auth-section{margin-top:24px;padding:20px;border:1px solid var(--line);border-radius:15px;background:var(--well)}.auth-section h2{margin:0 0 8px;font-size:1.08rem}label{display:block;margin:17px 0 6px;font-weight:750}label span{display:block;margin-top:2px;color:var(--muted);font-size:.78rem;font-weight:500}input,textarea{width:100%;min-height:46px;border:1px solid var(--line);border-radius:11px;background:#fff;color:var(--ink);padding:11px 12px;font:inherit}textarea{min-height:220px;resize:vertical}details{margin-top:20px;border-top:1px solid var(--line);padding-top:17px}summary{cursor:pointer;font-weight:800}.auth-actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:22px}.auth-button,.auth-link{display:inline-flex;align-items:center;justify-content:center;min-height:48px;border:0;border-radius:12px;padding:11px 17px;background:var(--gold);box-shadow:0 3px 0 var(--gold-press);color:var(--ink);font:inherit;font-weight:850;text-decoration:none;cursor:pointer}.auth-button{width:100%}.slack-provider-button{gap:12px;background:#fff;border:1px solid var(--line);box-shadow:0 1px 2px rgba(45,44,47,.04);color:#2d2c2f;font-weight:750}.slack-provider-button:hover{background:#fbfbfb;border-color:rgba(59,50,32,.32);box-shadow:0 2px 7px rgba(45,44,47,.09)}.slack-provider-logo{width:24px;height:24px}.slack-provider-button.auth-primary{background:var(--gold);border:0;box-shadow:0 3px 0 var(--gold-press);color:var(--ink);font-weight:700}.slack-provider-button.auth-primary:hover{background:#e5ac44}.auth-primary .slack-provider-logo{background-color:#fff;background-size:22px;border-radius:10px;box-shadow:0 1px 0 rgba(0,0,0,.08);height:34px;margin-left:-8px;width:34px}.auth-button.secondary,.auth-link.secondary{background:transparent;border:1px solid var(--line);box-shadow:none}.auth-button:active,.auth-link:active{transform:translateY(2px);box-shadow:none}input:focus-visible,textarea:focus-visible,summary:focus-visible,.auth-alert:focus-visible{outline:3px solid color-mix(in srgb,var(--focus) 48%,transparent);outline-offset:3px}.auth-button:focus-visible,.auth-link:focus-visible{outline:2px solid var(--gold-press);outline-offset:0}.slack-provider-button:focus-visible{outline:2px solid #656468;outline-offset:0}.auth-warning{margin-top:22px;border:1px solid rgba(168,63,52,.25);border-radius:13px;background:#fff3ee;padding:15px}.auth-warning strong{display:block;margin-bottom:5px}.auth-meta{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.83rem}.auth-manifest{max-height:280px;overflow:auto;white-space:pre-wrap;font-size:.75rem}.slack-logo-image{background:url("${SLACK_LOGO_DATA_URL}") center/contain no-repeat;display:inline-block}.setup-token-callout{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:14px;align-items:center;margin:22px 0;padding:15px 17px;border-left:3px solid var(--gold-press);border-radius:12px;background:var(--well)}.setup-token-callout strong{display:block;margin-bottom:3px}.setup-token-callout p{margin:0;color:var(--muted);font-size:.86rem;line-height:1.45}.setup-slack-link{display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:9px 13px;border:1px solid var(--line);border-radius:11px;background:var(--card);color:var(--ink);font-weight:800;text-decoration:none;white-space:nowrap}.setup-slack-logo{width:22px;height:22px}.setup-token-note{display:flex;gap:8px;align-items:flex-start;margin:13px 0 0;color:var(--muted);font-size:.8rem;line-height:1.45}.setup-manual-choice p{margin-bottom:14px}html[data-slack-auth-surface="setup"][data-slack-setup-state="awaiting_app_creation"] .auth-card,html[data-slack-auth-surface="owner-complete"] .auth-card{padding-block:56px}html[data-slack-auth-surface="setup"][data-slack-setup-state="awaiting_app_creation"] .auth-brand,html[data-slack-auth-surface="owner-complete"] .auth-brand{margin-bottom:38px}html[data-slack-auth-surface="setup"][data-slack-setup-state="awaiting_app_creation"] .auth-title,html[data-slack-auth-surface="owner-complete"] .auth-title{margin:14px 0 0}html[data-slack-auth-surface="setup"][data-slack-setup-state="awaiting_app_creation"] .auth-title-line{margin:14px 0 0}html[data-slack-auth-surface="setup"][data-slack-setup-state="awaiting_app_creation"] .auth-title-line .auth-title{margin:0}html[data-slack-auth-surface="setup"][data-slack-setup-state="awaiting_app_creation"] .auth-intro{margin:18px 0 0}html[data-slack-auth-surface="setup"][data-slack-setup-state="awaiting_app_creation"] .auth-intro+form{margin-top:28px}html[data-slack-auth-surface="setup"][data-slack-setup-state="awaiting_app_creation"] form+details{margin-top:30px}html[data-slack-auth-surface="owner-complete"] .auth-actions{margin-top:32px}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}@media(max-width:440px){body{padding:8px}.auth-card{border-radius:14px;padding:21px 16px}html[data-slack-auth-surface="setup"][data-slack-setup-state="awaiting_app_creation"] .auth-card,html[data-slack-auth-surface="owner-complete"] .auth-card{padding-block:32px}.auth-actions{display:grid}.auth-link,.auth-button{width:100%}.auth-section{padding:16px 13px}.setup-token-callout{grid-template-columns:1fr}.setup-slack-link{width:100%;justify-content:center}}
.brand-wordmark{aspect-ratio:2106/518;background-color:currentColor;display:block;flex:0 0 auto;height:36px;-webkit-print-color-adjust:exact;print-color-adjust:exact;-webkit-mask:var(--chickpea-wordmark-image) center/contain no-repeat;mask:var(--chickpea-wordmark-image) center/contain no-repeat}@media(forced-colors:active){.brand-wordmark{background-color:CanvasText;forced-color-adjust:none}}
${progress || input.scene ? ONBOARDING_SCENE_CSS : ''}${progress ? SLACK_JOURNEY_PROGRESS_CSS : ''}${badge ? SLACK_JOURNEY_BADGE_CSS : ''}${input.scene ? SLACK_JOURNEY_SCENE_CSS : ''}${input.surface === AGENT_SLACK_APP_SURFACE ? AGENT_SLACK_APP_CSS : ''}</style></head>${page}</html>`;
}

/** The journey surface of an Agent's own Slack app; only its pages get the styles below. */
export const AGENT_SLACK_APP_SURFACE = 'agent-slack-app';

export interface SlackJourneyAgent {
  name: string;
  handle: string;
  /** A missing avatar shows the name's first letter. */
  avatarUrl?: string | undefined;
  mark?: 'wait' | 'warn' | 'ok' | undefined;
}

function slackJourneyAgentHtml(agent: SlackJourneyAgent): string {
  const initial = escapeHtml([...agent.name.trim()][0]?.toUpperCase() ?? '?');
  const image = agent.avatarUrl
    ? `<img src="${escapeHtml(agent.avatarUrl)}" alt="" width="48" height="48">`
    : `<span class="journey-agent-initial">${initial}</span>`;
  const mark = agent.mark
    ? `<span class="journey-agent-mark journey-agent-mark-${agent.mark}" aria-hidden="true">${agent.mark === 'ok' ? '&#10003;' : agent.mark === 'warn' ? '!' : ''}</span>`
    : '';
  return `<div class="journey-agent"><span class="journey-agent-avatar">${image}${mark}</span><span class="journey-agent-names"><span class="journey-agent-name">${escapeHtml(agent.name)}</span><span class="journey-agent-handle">@${escapeHtml(agent.handle)}</span></span></div>`;
}

// An Agent app page: a smaller title, a button sized to its label on a wide
// screen, the Agent's row, the status lines of a hand-off and the line under
// the actions that says what happens next.
const AGENT_SLACK_APP_CSS = '.auth-card{width:min(560px,100%)}.auth-brand{margin-bottom:26px}.auth-brand-mark{height:34px;width:34px}.auth-brand .brand-wordmark{height:27px}.onboarding-orientation{margin:0 0 28px}.auth-title{font-size:clamp(1.75rem,5.2vw,2.2rem);line-height:1.08;margin:0 0 10px}.auth-intro{font-size:1.0625rem;margin:0}.auth-intro strong{color:var(--ink);font-weight:700}' +
  '.auth-actions{align-items:center;gap:12px 20px;margin-top:26px}.auth-actions form{margin:0}.auth-button,.auth-link{width:auto;gap:10px}.auth-text-link{background:none;border:0;color:#8a6410;cursor:pointer;font:inherit;font-weight:700;padding:0;text-decoration:underline;text-underline-offset:3px}' +
  '.auth-button .slack-provider-logo,.auth-link .slack-provider-logo{background-color:#fff;background-size:20px;border-radius:9px;box-shadow:0 1px 0 rgba(0,0,0,.08);flex:none;height:30px;margin-left:-6px;width:30px}' +
  '.journey-agent{align-items:center;display:flex;gap:12px;margin:0 0 16px}.journey-agent-avatar{flex:none;height:48px;position:relative;width:48px}.journey-agent-avatar img,.journey-agent-initial{border-radius:14px;display:block;height:48px;width:48px}.journey-agent-initial{align-items:center;background:var(--well);color:var(--muted);display:flex;font-weight:800;font-size:1.25rem;justify-content:center}' +
  '.journey-agent-mark{align-items:center;border:2.5px solid var(--card);border-radius:50%;bottom:-6px;color:#fff;display:flex;font-size:.7rem;font-weight:800;height:22px;justify-content:center;position:absolute;right:-6px;width:22px}.journey-agent-mark-ok{background:#6fa25b}.journey-agent-mark-warn{background:var(--gold);color:#3a2a08}.journey-agent-mark-wait{background:var(--card)}.journey-agent-mark-wait::after{animation:journey-spin .8s linear infinite;box-sizing:border-box;border:2.5px solid rgba(221,160,51,.35);border-radius:50%;border-top-color:#8a6410;content:"";height:12px;width:12px}' +
  '.journey-agent-names{min-width:0}.journey-agent-name{display:block;font-weight:700;line-height:1.2}.journey-agent-handle{color:var(--muted);display:block;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.8125rem;font-weight:600}' +
  '.journey-steps{background:var(--well);border-radius:14px;display:grid;gap:10px;list-style:none;margin:24px 0 0;padding:14px 16px}.journey-steps li{align-items:center;display:flex;font-weight:700;gap:12px}.journey-steps li::before{border-radius:50%;box-sizing:border-box;content:"";flex:none;height:18px;width:18px}.journey-steps .todo{color:#9f8f72}.journey-steps .todo::before{border:2px solid rgba(59,50,32,.18)}.journey-steps .done::before{background:#6fa25b url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 16 16%27%3E%3Cpath d=%27M4.5 8.2 7 10.5l4.5-5%27 fill=%27none%27 stroke=%27%23fff%27 stroke-width=%272%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27/%3E%3C/svg%3E") center/14px no-repeat}.journey-steps .now::before{animation:journey-spin .8s linear infinite;border:2.5px solid rgba(221,160,51,.35);border-top-color:#8a6410}' +
  '.journey-next{align-items:flex-start;color:var(--muted);display:flex;font-size:.9rem;gap:10px;line-height:1.45;margin:14px 0 0}.journey-next::before{background:rgba(221,160,51,.18);border-radius:50%;color:#8a6410;content:"\\2192";flex:none;font-size:.75rem;font-weight:800;height:18px;line-height:18px;margin-top:1px;text-align:center;width:18px}' +
  '.journey-later{animation:journey-reveal 0s 4s both}@keyframes journey-reveal{from{visibility:hidden}to{visibility:visible}}' +
  '@keyframes journey-spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.journey-agent-mark-wait::after,.journey-steps .now::before{animation:none}}@media(max-width:440px){.auth-actions{display:grid;justify-items:center}.auth-actions>#agent-app-press,.auth-actions>.auth-link{justify-self:stretch}.auth-button,.auth-link{width:100%}}\n';

interface SlackJourneyBadgeAction {
  href: string;
  label: string;
}

// The URL parser reads `\` as `/` and drops tabs and newlines, so `/\host` and
// `/<tab>/host` leave the origin just as `//host` does.
const SAME_ORIGIN_PATH = /^\/(?![/\\])[^\s\\]*$/;

function slackJourneyBadgeHtml(text: string, action: SlackJourneyBadgeAction | undefined): string {
  const label = action?.label.trim();
  const content = action && label && SAME_ORIGIN_PATH.test(action.href)
    ? `<p class="auth-badge-line"><span class="auth-badge-name">${escapeHtml(text)}</span><a class="auth-badge-action" href="${escapeHtml(action.href)}">${escapeHtml(label)}</a></p>`
    : `<p>${escapeHtml(text)}</p>`;
  return `<div class="auth-badge"><span class="auth-badge-logo slack-logo-image" aria-hidden="true"></span>${content}<span class="auth-badge-check" aria-hidden="true">&#10003;</span></div>`;
}

const JOURNEY_FONT_FACES_CSS = fontFaceCss(JOURNEY_FONTS);

// The journey shell's own layout around the shared scene and step bar
// (ONBOARDING_SCENE_CSS), and the signed-in card Admin's stylesheet also draws.
const SLACK_JOURNEY_PROGRESS_CSS = '.onboarding-orientation{margin:0 0 30px}\n';
// Beside a badge link, the name gives way first, truncating down to about 6em;
// only then does the link wrap under it. Containment keeps the unwrapped name
// from widening the plain card past a phone's screen.
const SLACK_JOURNEY_BADGE_CSS = '.auth-badge{align-items:center;background:#e7f1e3;border-radius:16px;display:flex;gap:14px;margin:0 0 26px;padding:14px 16px}.auth-badge p{color:#36592a;flex:1;font-weight:700;margin:0}.auth-badge-logo{background-color:#fff;background-size:22px;border-radius:11px;box-shadow:0 1px 0 rgba(0,0,0,.08);flex:none;height:42px;width:42px}.auth-badge-check{align-items:center;background:#6fa25b;border-radius:50%;color:#fff;display:inline-flex;flex:none;font-size:.85rem;height:28px;justify-content:center;width:28px}' +
  '.auth-badge-line{align-items:baseline;column-gap:12px;contain:inline-size;display:flex;flex-wrap:wrap;min-width:0}.auth-badge-name{flex:1 1 6em;max-width:max-content;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.auth-badge-action{border-radius:4px;color:#3d6d31;flex:none;font-size:.875rem;font-weight:600;margin:-4px 0;max-width:100%;overflow:hidden;padding:4px 0;text-decoration:none;text-overflow:ellipsis;white-space:nowrap}.auth-badge-action:hover,.auth-badge-action:focus-visible{text-decoration:underline;text-underline-offset:3px}.auth-badge-action:focus-visible{outline:2px solid #36592a;outline-offset:2px}\n';
const SLACK_JOURNEY_SCENE_CSS = 'body.auth-scened{background:var(--card);display:block;padding:0;place-items:normal}.auth-split{display:grid;grid-template-columns:minmax(0,44fr) minmax(0,56fr);grid-template-rows:auto 1fr;min-height:100dvh}.auth-split-brand{grid-column:2;grid-row:1;padding:34px clamp(28px,5vw,72px) 0}.auth-split-brand .auth-brand{margin:0;min-height:52px}.auth-split>.auth-card{background:transparent;border:0;border-radius:0;box-shadow:none;display:flex;flex-direction:column;grid-column:2;grid-row:2;padding:48px clamp(28px,5vw,72px) 48px;width:auto}.auth-split .onboarding-orientation{margin:0;max-width:620px}.auth-body{margin:auto 0;max-width:620px;padding:24px 0}.auth-scened .auth-eyebrow{color:#8a6410;font-size:.78rem;font-weight:700;letter-spacing:.12em}.auth-scened .auth-title{font-size:clamp(2.25rem,3.6vw,3.3rem);margin:10px 0 14px}.auth-scened .auth-intro{font-size:1.1875rem;max-width:34em}.auth-scened .auth-button{border-radius:16px;font-size:1.0625rem;font-weight:700;min-height:56px;padding:12px 24px;width:auto}.auth-scened .auth-actions,.auth-scened form{margin-top:30px}' +
  '.onboarding-scene{grid-column:1;grid-row:1/3}' +
  '@media(max-width:720px){.auth-split{grid-template-columns:minmax(0,1fr);grid-template-rows:auto auto 1fr}.auth-split-brand{grid-column:1;grid-row:1;padding:14px 20px 0;position:relative;z-index:2}.auth-split-brand .auth-brand{min-height:0}.auth-split-brand .brand-wordmark{height:28px}.auth-split-brand .auth-brand-mark{height:34px;width:34px}.auth-split>.auth-card{grid-column:1;grid-row:3;padding:18px 20px 40px}.auth-body{margin:0;padding:22px 0 0}.auth-scened .auth-title{font-size:2.125rem}.auth-scened .auth-intro{font-size:1.0625rem}.auth-scened .auth-button{width:100%}.auth-badge{margin-bottom:20px;padding:12px 14px}}\n';

/** Complete a same-origin POST before navigating across the strict form-action CSP boundary. */
export function renderSlackAuthorizationHandoffPage(
  authorizationUrl: string,
  gatewayOrigin?: string,
): string {
  const target = new URL(authorizationUrl);
  const slackAuthorization = target.origin === 'https://slack.com' &&
    (target.pathname === '/oauth/v2/authorize' || target.pathname === '/openid/connect/authorize');
  // Only deployment configuration may opt into the shared-app claim handoff.
  const gatewayAuthorization = target.origin === gatewayOrigin &&
    /^\/install\/[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(target.pathname) && !target.search;
  if (target.protocol !== 'https:' || (!slackAuthorization && !gatewayAuthorization) ||
      target.username || target.password || target.hash) {
    throw new TypeError('Slack authorization URL is invalid.');
  }
  const safeTarget = escapeHtml(target.toString());
  const script = gatewayAuthorization ? '/admin/setup/gateway-continue.js' : '/auth/slack/continue.js';
  return renderSlackJourneyPage({
    surface: 'authorization-handoff',
    eyebrow: 'Secure Slack handoff',
    title: 'Opening Slack…',
    intro: 'Chickpea prepared a fresh, short-lived Slack authorization request.',
    status: 'If Slack does not open automatically, use the button below.',
    body: `<div class="auth-actions"><a class="auth-link" data-slack-authorization-link href="${safeTarget}" rel="noreferrer">Continue to Slack</a></div><script src="${script}" defer></script>`,
  });
}

export function renderSlackSignInPage(destination: string, workspaceName?: string): string {
  const safeDestination = safeSlackLoginDestination(destination);
  return renderSlackJourneyPage({
    surface: 'sign-in',
    eyebrow: 'Chickpea control plane',
    title: 'Welcome back',
    intro: workspaceName
      ? `Sign in with your Slack account for ${workspaceName}.`
      : 'Sign in with the Slack account you use with Chickpea in this workspace.',
    body: `<form method="post" action="/auth/slack/oidc/start"><input type="hidden" name="purpose" value="login"><input type="hidden" name="destination" value="${escapeHtml(safeDestination)}"><button class="auth-button slack-provider-button" type="submit"><span class="slack-provider-logo slack-logo-image" aria-hidden="true"></span>Continue with Slack</button></form>`,
  });
}

export function renderSlackAccessDeniedPage(input: {
  purpose: Exclude<SlackAuthPurpose, 'invitation'>;
  destination: string;
  reason: string;
  workspace?: SlackAuthWorkspace;
}): string {
  const safeDestination = safeSlackLoginDestination(input.destination);
  const workspace = slackWorkspaceLabel(input.workspace);
  const firstOwner = input.purpose === 'first_owner';
  const cancelled = input.reason === 'provider_denied';
  const expired = input.reason === 'expired_state';
  const title = cancelled ? 'Slack sign-in was cancelled'
    : expired ? 'Slack sign-in expired'
      : 'That Slack account cannot access Chickpea';
  const intro = firstOwner
    ? `Use the same active Slack member who installed Chickpea in ${workspace}.`
    : `First interact with a Chickpea Agent in ${workspace}, then sign in with that same active Slack member.`;
  const capability = firstOwner
    ? '<input data-slack-setup-capability type="hidden" name="capability">'
    : '';
  const setupScript = firstOwner ? '<script src="/admin/setup/client.js" defer></script>' : '';
  return renderSlackJourneyPage({
    surface: 'access-denied',
    eyebrow: firstOwner ? 'First Owner setup' : 'Access not granted',
    title,
    intro,
    status: firstOwner
      ? 'No Chickpea account or role was created.'
      : 'No Chickpea account or role was created. If access was suspended or removed, ask an Owner to restore it.',
    alert: cancelled || expired ? undefined : 'This Slack identity does not match the required Chickpea access.',
    body: `<form method="post" action="/auth/slack/oidc/start"><input type="hidden" name="purpose" value="${input.purpose}">${capability}<input type="hidden" name="destination" value="${escapeHtml(safeDestination)}"><button class="auth-button" type="submit">Try another Slack account</button></form>${setupScript}`,
  });
}

export function renderSlackOwnerCompletePage(destination: string): string {
  const safeDestination = safeSlackLoginDestination(destination);
  return renderSlackJourneyPage({
    surface: 'owner-complete',
    eyebrow: 'Setup complete',
    title: '🎉 Installation successful',
    body: `<div class="auth-actions"><a class="auth-link" href="${escapeHtml(safeDestination)}">Open Chickpea</a></div>`,
  });
}

export function renderSlackInvitationPage(workspace: SlackAuthWorkspace): string {
  const label = slackWorkspaceLabel(workspace);
  return renderSlackJourneyPage({
    surface: 'invitation', eyebrow: 'Chickpea invitation', title: 'Join Chickpea',
    intro: `Continue with the invited Slack account in ${label}.`,
    status: 'Checking this invitation…',
    statusId: 'invitation-status',
    rootAttributes: 'data-invitation-state="ready"',
    body: '<form id="invitation-form" method="post" action="/auth/slack/oidc/start"><input type="hidden" name="purpose" value="invitation"><input id="invitation-locator" type="hidden" name="invitation"><button class="auth-button" id="invitation-submit" type="submit" disabled>Continue with Slack</button></form><script src="/auth/slack/invite/client.js" defer></script>',
  });
}

export function renderSlackInvitationMismatchPage(workspace?: SlackAuthWorkspace): string {
  return renderSlackJourneyPage({
    surface: 'invitation-mismatch', eyebrow: 'Invitation identity mismatch',
    title: 'That Slack account cannot use this invitation',
    intro: `Choose the invited account in ${slackWorkspaceLabel(workspace)}. This page does not reveal who was invited.`,
    status: 'No Chickpea access was granted.',
    rootAttributes: 'data-invitation-state="mismatch"',
    body: '<div class="auth-actions"><a class="auth-link" href="/auth/slack/invite">Try another Slack account</a></div><script src="/auth/slack/invite/client.js" defer></script>',
  });
}

export function renderSlackInvitationCompletePage(destination: string): string {
  const safeDestination = safeSlackLoginDestination(destination);
  return renderSlackJourneyPage({
    surface: 'invitation-complete', eyebrow: 'Invitation accepted', title: 'You’re in',
    intro: 'Your exact Slack identity is now linked to this Chickpea workspace.',
    status: 'Opening the Team page…',
    rootAttributes: `data-invitation-state="complete" data-destination="${escapeHtml(safeDestination)}"`,
    body: `<noscript><a class="auth-link" href="${escapeHtml(safeDestination)}">Open Chickpea</a></noscript><script src="/auth/slack/invite/client.js" defer></script>`,
  });
}

export function renderSlackInvitationUnavailablePage(): string {
  return renderSlackJourneyPage({
    surface: 'invitation-unavailable', eyebrow: 'Invitation unavailable',
    title: 'This invitation is no longer available',
    intro: 'Use a Chickpea Agent in Slack, then sign in with the same full member account. If access was removed, ask an Owner to restore it.',
    status: 'No access was granted.', rootAttributes: 'data-invitation-state="unavailable"',
    body: '<script src="/auth/slack/invite/client.js" defer></script>',
  });
}

/** Guided app adoption; the shared install flow verifies Events after credentials exist. */
export function renderSlackManualSetupPage(input: {
  setup?: SlackSetupTransaction;
  state?: SlackSetupTransaction['state'];
  destination: string;
  manifest: SlackAppManifest;
  manifestPrefillUrl: string;
  error?: string;
}): string {
  const state = input.setup?.state ?? input.state ?? 'capability_required';
  const destination = safeSlackLoginDestination(input.destination);
  const hidden = `<input data-slack-setup-capability type="hidden" name="capability"><input type="hidden" name="destination" value="${escapeHtml(destination)}">`;
  const manifestJson = escapeHtml(JSON.stringify(input.manifest, null, 2));
  const initialStep = input.error ? 'credentials' : 'create';
  const alert = input.error
    ? `<div class="onboarding-error" role="alert" tabindex="-1"><p class="field-error">${escapeHtml(slackSetupPageMessage(input.error))}</p><p class="hint">For your safety, every secret field has been cleared.</p></div>`
    : '';
  const capabilityPanel = `<section class="onboarding-panel" data-manual-step-panel="create"><p class="onboarding-eyebrow">Connect Slack</p><h1 class="onboarding-title" tabindex="-1">Resume manual setup</h1><p class="onboarding-lede" id="slack-setup-status">Reading the private setup capability from this browser tab.</p><form id="slack-setup-open-form" method="post" action="/admin/setup/manual"><input type="hidden" name="action" value="open">${hidden}<button class="btn btn-primary" type="submit">Continue manual setup</button></form></section>`;
  const createPanelHidden = initialStep === 'create' ? '' : ' hidden';
  const userGroupPrerequisite = `<aside class="onboarding-prerequisite" role="note" aria-label="Agent handle permissions"><h2 class="onboarding-prerequisite-title">Before creating Agent @handles</h2><p>The manifest already requests <code>usergroups:read</code> and <code>usergroups:write</code>. Slack also requires a paid plan and a separate workspace permission that a manifest cannot change.</p><p>In the intended Slack workspace, ask an Owner or Admin to open <strong>Roles &amp; permissions → Account types → Create and edit user groups</strong>, allow <strong>Members</strong>, and save. This permits workspace members, not just Chickpea, to manage user groups. If your organization locks this setting, ask an Org Owner.</p></aside>`;
  const createPanel = `<section class="onboarding-panel" data-manual-step-panel="create"${createPanelHidden}><p class="onboarding-eyebrow">Connect Slack</p><h1 class="onboarding-title" tabindex="-1">Create Chickpea</h1><p class="onboarding-lede">Slack opens in a new tab. Come back here after Chickpea is created.</p><p class="onboarding-lede" id="slack-setup-status" role="status" aria-live="polite" hidden></p>${userGroupPrerequisite}<div class="onboarding-instructions">${manualSlackInstruction(1, 'Choose your workspace, then click Next.', '', 'create-workspace', 'onboarding-shot-viewport', 'Slack Create from manifest screen with the workspace picker and Next button')}${manualSlackInstruction(2, 'Review Chickpea, then click Create and Install.', '', 'create-review', 'onboarding-shot-viewport', 'Slack app review screen showing Chickpea permissions and Create and Install')}</div><div class="onboarding-guide-actions"><button class="btn btn-ghost" type="button" data-manual-step-target="credentials">Already created the app? Add its credentials</button><a class="btn btn-primary" href="${escapeHtml(input.manifestPrefillUrl)}" target="_blank" rel="noreferrer" data-manual-step-target="finish"><span class="onboarding-slack-logo slack-logo-image" aria-hidden="true"></span>Create Chickpea in Slack <span aria-hidden="true">↗</span></a></div></section>`;
  const finishPanel = `<section class="onboarding-panel" data-manual-step-panel="finish" hidden><p class="onboarding-eyebrow">Connect Slack</p><h1 class="onboarding-title" tabindex="-1">Finish creating Chickpea</h1><p class="onboarding-lede">Two quick actions in the Slack tab you just opened.</p><div class="onboarding-instructions">${manualSlackInstruction(1, 'Review the permissions, then click Allow.', '', 'allow', 'onboarding-shot-focused', 'Slack permission approval screen with the Allow button')}${manualSlackInstruction(2, 'When Slack says Chickpea is ready, click Go to App Settings.', '', 'ready', 'onboarding-shot-ready', 'Slack Chickpea is ready dialog with the Go to App Settings button')}</div><div class="onboarding-guide-actions"><button class="btn btn-ghost" type="button" data-manual-step-target="create">Back</button><button class="btn btn-primary" type="button" data-manual-step-target="credentials">Next: Add app credentials</button></div></section>`;
  const credentialsPanel = `<section class="onboarding-panel" data-manual-step-panel="credentials"${initialStep === 'credentials' ? '' : ' hidden'}><p class="onboarding-eyebrow">Connect Slack</p><h1 class="onboarding-title" tabindex="-1">Add app credentials</h1><p class="onboarding-lede">Paste these values once. Chickpea validates the app, encrypts its credentials, and then uses Slack OAuth for the bot token and installer identity. You’ll verify the Events URL after Slack installation.</p><a class="btn btn-ghost onboarding-inline-recovery" href="https://api.slack.com/apps" target="_blank" rel="noreferrer">Lost the Slack tab? Open your apps <span aria-hidden="true">↗</span></a><form class="onboarding-credential-form" method="post" action="/admin/setup/manual"><input type="hidden" name="action" value="adopt">${hidden}<section class="onboarding-credential"><h2 class="onboarding-instruction-title"><span class="onboarding-instruction-number">1</span><span>In Basic Information, copy the app credentials.</span></h2><div class="onboarding-credential-grid"><div class="onboarding-shot onboarding-shot-secret"><img src="/onboarding/signing-secret.webp" alt="Slack Basic Information showing the Signing Secret" loading="lazy" decoding="async"></div><div class="onboarding-credential-help"><label class="field" for="manual-app-id"><span class="field-label">App ID</span><input class="input mono" id="manual-app-id" name="appId" type="text" autocomplete="off" maxlength="64" required></label><label class="field" for="manual-client-id"><span class="field-label">Client ID</span><input class="input mono" id="manual-client-id" name="clientId" type="text" autocomplete="off" maxlength="256" required></label><label class="field" for="manual-client-secret"><span class="field-label">Client Secret</span><input class="input mono" id="manual-client-secret" name="clientSecret" type="password" autocomplete="off" maxlength="4096" required></label><label class="field" for="manual-signing-secret"><span class="field-label">Signing Secret</span><span class="onboarding-credential-subtext">Use Signing Secret — not Client Secret.</span><input class="input mono" id="manual-signing-secret" name="signingSecret" type="password" autocomplete="off" maxlength="4096" required></label></div></div></section><section class="onboarding-credential"><h2 class="onboarding-instruction-title"><span class="onboarding-instruction-number">2</span><span>Export the app manifest as JSON and paste it here.</span></h2><label class="field" for="manual-manifest"><span class="field-label">Exported app manifest (JSON)</span><textarea class="input mono" id="manual-manifest" name="observedManifest" maxlength="7500" required>${manifestJson}</textarea></label></section>${alert}<div class="onboarding-guide-actions"><button class="btn btn-ghost" type="button" data-manual-step-target="finish">Back</button><button class="btn btn-primary" type="submit">Validate and continue</button></div></form></section>`;
  const panels = state === 'capability_required'
    ? capabilityPanel
    : state === 'awaiting_app_creation'
      ? `${createPanel}${finishPanel}${credentialsPanel}`
      : `<section class="onboarding-panel" data-manual-step-panel="create"><p class="onboarding-eyebrow">Manual setup</p><h1 class="onboarding-title" tabindex="-1">Continue shared setup</h1><p class="onboarding-lede">The app is ready. Continue with the encrypted Slack installation and Owner verification.</p><div class="onboarding-actions"><a class="btn btn-primary" href="/admin/setup">Continue setup</a></div></section>`;
  return `<!doctype html><html lang="en" data-slack-manual-setup-state="${escapeHtml(state)}" data-slack-setup-state="${escapeHtml(state)}" data-manual-initial-step="${initialStep}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Chickpea · Manual Slack setup</title>${CHICKPEA_FAVICON_HTML}<style>${SLACK_MANUAL_SETUP_CSS}</style></head><body><main class="onboarding-shell"><div class="onboarding-shell-inner"><div class="onboarding-brand-row">${AUTH_BRAND_HTML}<span class="onboarding-environment">private setup</span></div>${onboardingOrientationHtml(onboardingSteps({ selfHosted: true, onChickpeaModels: false }), 0, false)}<div class="onboarding-stage" aria-live="polite">${panels}</div></div></main><script src="/admin/setup/manual/client.js" defer></script></body></html>`;
}

function manualSlackInstruction(
  number: number,
  title: string,
  note: string,
  imageName: string,
  imageClass: string,
  alt: string,
): string {
  return `<section class="onboarding-instruction"><h2 class="onboarding-instruction-title"><span class="onboarding-instruction-number">${number}</span><span>${escapeHtml(title)}</span></h2>${note ? `<p class="onboarding-instruction-note">${escapeHtml(note)}</p>` : ''}<div class="onboarding-shot ${escapeHtml(imageClass)}"><img src="/onboarding/${escapeHtml(imageName)}.webp" alt="${escapeHtml(alt)}" loading="lazy" decoding="async"></div></section>`;
}

const SLACK_MANUAL_SETUP_CSS = `
${fontFaceCss(ADMIN_FONTS)}
:root{${CHICKPEA_WORDMARK_CSS}}
:root{--bg:#fffdf6;--canvas:#f4ebd8;--well:#f8f1df;--line:rgba(59,50,32,.1);--line-strong:rgba(59,50,32,.16);--text:#3b3220;--text-2:#6b5c42;--text-3:#9f8f72;--ember:#dda033;--ember-deep:#8a6410;--ember-tint:rgba(221,160,51,.18);--ember-press:#b27e1f;--danger:#b5473a;--font:Quicksand,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;--display:"Baloo 2",var(--font);--mono:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace}*{box-sizing:border-box}html{color-scheme:light;background:var(--canvas)}body{margin:0;background:var(--canvas);color:var(--text);font-family:var(--font)}button,input,textarea{font:inherit}.onboarding-shell{isolation:isolate;min-height:100dvh;width:100%}.onboarding-shell-inner{margin:0 auto;max-width:1500px;padding:24px 28px 64px;width:100%}.onboarding-brand-row{align-items:center;display:flex;gap:20px;justify-content:space-between}.auth-brand{align-items:center;display:flex;gap:11px}.auth-brand-mark{height:36px;width:36px}.auth-brand-name{font-family:var(--display);font-size:1.625rem;font-weight:700}.onboarding-environment{color:var(--text-3);font-family:var(--mono);font-size:.8125rem}
${ONBOARDING_SCENE_CSS}
.onboarding-orientation{margin:30px auto 0;width:100%}.onboarding-stage{display:grid;min-height:590px;padding-top:32px;place-items:start center}.onboarding-panel{background:var(--bg);border-radius:28px;box-shadow:0 4px 0 rgba(59,50,32,.11);padding:42px 44px;width:min(82%,1280px)}.onboarding-eyebrow{color:var(--ember-deep);font-family:var(--mono);font-size:.75rem;font-weight:700;letter-spacing:.09em;margin:0 0 12px;text-transform:uppercase}.onboarding-title{color:var(--text);font-family:var(--display);font-size:clamp(2.25rem,3.4vw,2.875rem);font-weight:700;letter-spacing:-.025em;line-height:1;margin:0;max-width:24ch;text-wrap:balance}.onboarding-lede{color:var(--text-2);font-size:1.125rem;line-height:1.5;margin:14px 0 0;max-width:58ch}.onboarding-instructions{display:grid;gap:32px;margin-top:32px}.onboarding-instruction{display:grid;gap:13px}.onboarding-instruction-title{align-items:center;color:var(--text);display:grid;font-size:1.125rem;font-weight:700;gap:12px;grid-template-columns:36px minmax(0,1fr);line-height:1.35;margin:0}.onboarding-instruction-number{background:#faedca;border-radius:50%;color:var(--ember-deep);display:grid;font-family:var(--mono);font-size:.875rem;font-weight:700;height:36px;place-items:center;width:36px}.onboarding-instruction-note{color:var(--text-2);font-size:.9375rem;line-height:1.45;margin:-3px 0 0 48px}.onboarding-shot{background:white;border:1px solid var(--line-strong);border-radius:16px;box-shadow:0 2px 0 rgba(59,50,32,.07);overflow:hidden}.onboarding-shot img{display:block;height:auto;width:100%}.onboarding-shot-viewport{height:380px}.onboarding-shot-viewport img{height:100%;object-fit:cover;object-position:center bottom}.onboarding-shot-focused{margin-left:53px;width:min(700px,calc(100% - 53px))}.onboarding-shot-ready{margin-left:53px;width:min(760px,calc(100% - 53px))}.onboarding-shot-wide{margin-left:53px;width:min(920px,calc(100% - 53px))}.onboarding-shot-events{aspect-ratio:1.25;position:relative}.onboarding-shot-events img{height:auto;left:0;position:absolute;top:-7%;width:100%}.onboarding-guide-actions{align-items:center;border-top:1px solid var(--line);display:flex;gap:16px;justify-content:space-between;margin-top:36px;padding-top:22px}.btn{align-items:center;border:0;border-radius:12px;color:var(--text);cursor:pointer;display:inline-flex;font-weight:700;justify-content:center;min-height:46px;padding:10px 17px;text-decoration:none}.btn-primary{background:var(--ember);box-shadow:0 3px 0 var(--ember-press)}.btn-ghost{background:transparent;border:1px solid var(--line-strong)}.slack-logo-image{background:url("${SLACK_LOGO_DATA_URL}") center/contain no-repeat;display:inline-block}.onboarding-slack-logo{height:23px;margin-right:7px;width:23px}.onboarding-inline-recovery{margin-top:10px}.onboarding-credential-form{display:grid;gap:32px;margin-top:32px}.onboarding-credential{display:grid;gap:13px}.onboarding-credential-grid{align-items:start;display:grid;gap:26px;grid-template-columns:minmax(0,1fr) minmax(0,1fr)}.onboarding-credential-help{display:grid;gap:9px}.field{display:grid;gap:7px}.field-label{font-weight:700}.input{background:var(--well);border:1px solid var(--line-strong);border-radius:11px;color:var(--text);min-height:48px;padding:11px 12px;width:100%}textarea.input{min-height:230px;resize:vertical}.mono{font-family:var(--mono)}.onboarding-credential-subtext,.hint{color:var(--text-3);font-size:.8125rem}.onboarding-shot-secret{width:min(420px,100%)}.onboarding-error{background:#fff3ee;border-left:4px solid var(--danger);border-radius:8px;padding:12px 14px}.field-error{color:var(--danger);font-weight:700;margin:0 0 4px}.onboarding-actions{display:flex;gap:10px;margin-top:30px}[hidden]{display:none!important}:focus-visible{outline:3px solid rgba(176,84,21,.48);outline-offset:3px}
.onboarding-prerequisite{background:var(--well);border:1px solid var(--line-strong);border-radius:14px;margin-top:24px;padding:18px 20px}.onboarding-prerequisite-title{font-size:1rem;margin:0 0 10px}.onboarding-prerequisite p{color:var(--text-2);font-size:.9375rem;line-height:1.5;margin:10px 0 0}.onboarding-prerequisite code{font-family:var(--mono);font-size:.875em}
.brand-wordmark{aspect-ratio:2106/518;background-color:currentColor;display:block;flex:0 0 auto;height:31px;-webkit-print-color-adjust:exact;print-color-adjust:exact;-webkit-mask:var(--chickpea-wordmark-image) center/contain no-repeat;mask:var(--chickpea-wordmark-image) center/contain no-repeat}@media(forced-colors:active){.brand-wordmark{background-color:CanvasText;forced-color-adjust:none}}
@media(max-width:720px){.onboarding-shell-inner{padding:20px 16px 45px}.onboarding-environment{display:none}.onboarding-orientation{margin-top:24px}.onboarding-stage{min-height:520px;padding-top:28px}.onboarding-panel{border-radius:22px;padding:30px 22px;width:100%}.onboarding-title{font-size:2.125rem}.onboarding-lede{font-size:1.0625rem}.onboarding-shot-viewport{height:250px}.onboarding-shot-focused,.onboarding-shot-ready,.onboarding-shot-wide{margin-left:0;width:100%}.onboarding-credential-grid{grid-template-columns:1fr}.onboarding-guide-actions{align-items:stretch;flex-direction:column-reverse}.onboarding-guide-actions .btn{width:100%}}
`;

export function renderSlackSetupPage(input: {
  setup?: SlackSetupTransaction;
  state?: SlackSetupTransaction['state'];
  destination: string;
  manifest: SlackAppManifest;
  notice?: string;
  error?: string;
  gatewayState?: 'disconnected' | 'pending' | 'connected' | 'error';
}): string {
  const state = input.setup?.state ?? input.state ?? 'capability_required';
  const destination = safeSlackLoginDestination(input.destination);
  const notice = input.notice ? slackSetupPageMessage(input.notice) : undefined;
  const error = input.error ? slackSetupPageMessage(input.error) : undefined;
  const hidden = `<input data-slack-setup-capability type="hidden" name="capability"><input type="hidden" name="destination" value="${escapeHtml(destination)}">`;
  const manifestJson = escapeHtml(JSON.stringify(input.manifest, null, 2));
  let title = 'Resume private setup';
  let intro = 'Chickpea keeps this seven-day setup checkpoint without turning the setup link into a user session.';
  let body = '';
  if (state === 'capability_required') {
    body = `<form id="slack-setup-open-form" method="post" action="/admin/setup"><input type="hidden" name="action" value="open">${hidden}${input.notice ? `<input type="hidden" name="notice" value="${escapeHtml(input.notice)}">` : ''}<button class="auth-button" data-primary-action="resume-private" type="submit">Continue private setup</button></form>`;
  } else if (state === 'awaiting_app_creation') {
    title = input.gatewayState === 'connected' ? 'Slack is connected' : 'Add Chickpea to Slack';
    intro = input.gatewayState === 'connected'
      ? 'Your Slack workspace is ready. Continue to finish installing Chickpea.'
      : 'The recommended install uses Chickpea’s shared Slack app. Your deployment keeps its own data and never receives a Slack bot token.';
    const primary = input.gatewayState === 'connected'
      ? `<form method="post" action="/auth/slack/oidc/start">${hidden}<input type="hidden" name="purpose" value="first_owner"><button class="auth-button slack-provider-button" data-primary-action="gateway-owner" type="submit"><span class="slack-provider-logo slack-logo-image" aria-hidden="true"></span>Continue with Slack</button></form>`
      : input.gatewayState === 'pending' || input.gatewayState === 'error'
        ? `${input.gatewayState === 'error' ? '<p class="auth-help" role="status">We couldn’t check Slack installation. Your authorization is saved. Try checking again.</p>' : ''}<form method="post" action="/admin/setup"><input type="hidden" name="action" value="gateway_refresh">${hidden}<button class="auth-button" data-primary-action="gateway-refresh" type="submit">Check Slack installation</button></form><form method="post" action="/admin/setup"><input type="hidden" name="action" value="gateway_resume">${hidden}<button class="auth-button secondary" data-secondary-action="gateway-resume" type="submit">Open Slack authorization again</button></form>`
        : `<form method="post" action="/admin/setup"><input type="hidden" name="action" value="gateway_begin">${hidden}<button class="auth-button slack-provider-button" data-primary-action="gateway-install" type="submit"><span class="slack-provider-logo slack-logo-image" aria-hidden="true"></span>Add to Slack</button></form>`;
    const customerOwnedFallback = `<details class="setup-manual-choice" data-secondary-action="customer-owned-app"><summary>Use your own Slack app instead</summary><p class="auth-help">For isolated or regulated deployments, create a customer-owned app with a short-lived Slack configuration token.</p><aside class="setup-token-callout"><div><strong>Generate an App Configuration token in Slack</strong><p>Under Your App Configuration Tokens, choose Generate Token and select your workspace.</p></div><a class="setup-slack-link" href="https://api.slack.com/apps#:~:text=Your%20App%20Configuration%20Tokens" target="_blank" rel="noreferrer"><span class="setup-slack-logo slack-logo-image" aria-hidden="true"></span>Open Slack <span class="sr-only">(opens in a new tab)</span></a></aside><form method="post" action="/admin/setup"><input type="hidden" name="action" value="create">${hidden}<label for="configuration-token">Slack configuration access token<span>Paste the xoxe.xoxp- token here.</span></label><input id="configuration-token" type="password" name="configurationToken" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" maxlength="512" placeholder="xoxe.xoxp-…" required><p class="auth-help">Slack also shows a refresh token beginning xoxe-. Chickpea does not need it.</p><button class="auth-button secondary" data-primary-action="create-app" type="submit">Create my Slack app</button></form><p class="auth-help"><a class="auth-link secondary" href="/admin/setup/manual">Can’t create an app configuration token? Use guided manual setup.</a></p></details>`;
    body = `${primary}${input.gatewayState === 'connected' ? '' : customerOwnedFallback}`;
  } else if (state === 'app_creation_pending') {
    title = 'Check the interrupted creation';
    intro = 'Slack may have created the app even though Chickpea did not receive a final response.';
    body = `<form method="post" action="/admin/setup"><input type="hidden" name="action" value="inspect">${hidden}<button class="auth-button" data-primary-action="inspect-creation" type="submit">Inspect saved attempt</button></form>`;
  } else if (state === 'ambiguous_external_effect') {
    title = 'Choose the existing Slack app';
    intro = 'Inspect Slack before restarting. Automatically creating again could produce a duplicate app.';
    body = `<form method="post" action="/admin/setup"><input type="hidden" name="action" value="inspect">${hidden}<button class="auth-button" data-primary-action="inspect-ambiguity" type="submit">Inspect saved attempt</button></form><details data-secondary-action="manual-adoption"><summary>Adopt the matching app or restart</summary><p class="auth-help">Use the manual adoption fields from the exact manifest, or restart only after confirming Slack did not create the app.</p><pre class="auth-manifest">${manifestJson}</pre><form method="post" action="/admin/setup"><input type="hidden" name="action" value="restart">${hidden}<button class="auth-button secondary" type="submit">I inspected Slack; restart creation</button></form></details>`;
  } else if (state === 'app_created') {
    title = 'Install Chickpea in Slack';
    intro = 'Slack decides whether this member may install directly or must request workspace approval.';
    body = `<form method="post" action="/auth/slack/install/start">${hidden}<button class="auth-button" data-primary-action="install-app" type="submit">Continue to Slack</button></form>`;
  } else if (state === 'approval_pending') {
    title = 'Slack approval is pending';
    intro = 'This private setup remains open for seven days. After approval, use a fresh short-lived authorization.';
    body = `<form method="post" action="/auth/slack/install/resume">${hidden}<button class="auth-button" data-primary-action="resume-approval" type="submit">Resume Slack installation</button></form>`;
  } else if (state === 'bot_install_pending') {
    title = 'Verify Slack Events';
    intro = 'Chickpea has the bot grant and is waiting for Slack’s signed Events challenge for this exact app and workspace.';
    const eventsUrl = input.setup?.appId
      ? `https://api.slack.com/apps/${encodeURIComponent(input.setup.appId)}/event-subscriptions`
      : 'https://api.slack.com/apps';
    body = `<div class="auth-warning" role="note"><strong>If Slack has not delivered the challenge</strong>Open Event Subscriptions, click Retry beside Request URL, then click Save Changes.</div><div class="auth-actions"><a class="auth-link secondary" href="${escapeHtml(eventsUrl)}" target="_blank" rel="noreferrer">Open Event Subscriptions</a></div><form method="post" action="/auth/slack/install/finalize">${hidden}<button class="auth-button" data-primary-action="verify-events" type="submit">Check signed Events verification</button></form>`;
  } else if (state === 'bot_installed') {
    title = 'Become the first Owner';
    intro = 'Sign in as the same Slack member who installed the app. Installation alone does not grant Chickpea access.';
    body = `<form method="post" action="/auth/slack/oidc/start"><input type="hidden" name="purpose" value="first_owner">${hidden}<button class="auth-button slack-provider-button" data-primary-action="claim-owner" type="submit"><span class="slack-provider-logo slack-logo-image" aria-hidden="true"></span>Sign in with Slack</button></form>`;
  } else if (state === 'install_failed') {
    title = 'Installation could not be verified';
    intro = 'The inactive bot credential was discarded. The private setup state is preserved for inspection.';
    body = '<p class="auth-help">Create a fresh deployment setup link before attempting another installation.</p>';
  } else {
    title = 'Slack setup is complete';
    intro = 'The setup capability no longer grants any action.';
    body = `<div class="auth-actions"><a class="auth-link" href="${escapeHtml(destination)}">Open Chickpea</a></div>`;
  }
  const eyebrow = state === 'awaiting_app_creation'
    ? 'Slack setup'
    : 'Private Slack setup';
  return renderSlackJourneyPage({
    surface: 'setup', eyebrow, title, intro,
    ...(state === 'awaiting_app_creation' && input.gatewayState === 'connected'
      ? { titleSuccess: true }
      : {}),
    status: state === 'awaiting_app_creation' ? '' : slackSetupPageMessage(state),
    statusId: 'slack-setup-status',
    alert: error ?? notice,
    rootAttributes: `data-slack-setup-state="${escapeHtml(state)}"`,
    body: `${body}<script src="/admin/setup/client.js" defer></script>`,
  });
}

export function renderSlackSetupHttpsRequiredPage(input: { loopback: boolean }): string {
  const subject = input.loopback ? 'this computer' : 'this server';
  return renderSlackJourneyPage({
    surface: 'setup',
    eyebrow: 'Slack setup',
    title: 'Connect Slack using HTTPS',
    intro: `This version of Chickpea needs a public HTTPS address for Slack setup and delivery. Chickpea can keep running on ${subject}.`,
    body: '<section class="auth-section"><h2>Give Chickpea an HTTPS address</h2><p class="auth-help">Choose a stable public HTTPS origin through a reverse proxy or tunnel. Generate a private setup link for that origin, then save <code>SLACK_TAG_PUBLIC_URL</code> and the generated setup values in Chickpea’s runtime configuration. Restart Chickpea and open the new private setup link.</p></section>',
  });
}

function slackSetupPageMessage(code: string): string {
  switch (code) {
    case 'gateway_claim_expired': return 'The previous Slack authorization has ended. Choose Add to Slack to try again.';
    case 'capability_required': return 'Reading the private setup capability from this browser tab.';
    case 'awaiting_app_creation': return 'Slack app creation is the only required action now.';
    case 'app_creation_pending': return 'The external result is unknown; no automatic retry will run.';
    case 'ambiguous_external_effect': return 'Inspect Slack, then adopt the matching app or explicitly restart.';
    case 'app_created': return 'App credentials are encrypted. Bot installation is next.';
    case 'approval_pending': return 'No Chickpea role was granted to the requester or approver.';
    case 'bot_install_pending': return 'The candidate remains inactive until signed Events proof succeeds.';
    case 'bot_installed': return 'The installer must now prove the same Slack identity.';
    case 'install_failed': return 'No inactive credential was promoted.';
    case 'consumed': return 'The setup capability has been consumed.';
    case 'waiting_events': return 'Chickpea is waiting for Slack to deliver its signed Events challenge.';
    case 'denied': return 'Slack did not approve this installation. Start a fresh request when ready.';
    case 'cancelled': return 'Slack installation was cancelled. The durable setup can be resumed.';
    case 'expired': return 'The Slack request expired. Resume with a fresh authorization.';
    case 'setup_expired': return 'This private setup link expired. Create a new deployment setup link.';
    case 'setup_conflict': return 'Setup changed in another tab. Reload to inspect the current stage.';
    case 'invalid_configuration_token': return 'Slack rejected the configuration token. Generate a fresh token and retry.';
    case 'invalid_manifest': return 'The Slack app contract does not match this deployment.';
    case 'gateway_not_configured': return 'Chickpea’s shared Slack app is not ready yet. Your deployment and setup link are safe. Retry after the service is configured, or use your own Slack app below.';
    case 'gateway_unreachable': return 'Chickpea’s shared Slack service could not be reached. Your deployment and setup link are safe. Retry Add to Slack, or use your own Slack app below.';
    case 'gateway_redirect_rejected': return 'The shared Slack service returned an unsafe redirect, so Chickpea stopped setup without changing anything. Retry, or use your own Slack app below.';
    case 'gateway_rejected': return 'The shared Slack service could not start this installation. Nothing changed. Retry Add to Slack, or use your own Slack app below.';
    case 'rate_limited': return 'Too many setup attempts. Wait for the retry window before continuing.';
    default: return 'Slack setup could not continue. No secret or role was changed.';
  }
}

function slackWorkspaceLabel(workspace?: SlackAuthWorkspace): string {
  if (!workspace) return 'the connected Slack workspace';
  return workspace.teamName ? `${workspace.teamName} (${workspace.teamId})`
    : `the connected Slack workspace (${workspace.teamId})`;
}

export function renderSlackRecoveryPage(options: {
  stage?: 'token' | 'credentials' | 'waiting_events' | 'complete';
  expectedAppId?: string;
  expectedTeamId?: string;
  error?: string;
} = {}): string {
  const stage = options.stage ?? 'token';
  if (stage === 'complete') {
    return renderSlackJourneyPage({
      surface: 'recovery', title: 'Slack connection repaired', eyebrow: 'Recovery complete',
      intro: 'Recovery did not sign anyone in, bind an identity, or change a Chickpea role.',
      status: 'An existing Owner can now use normal Sign in with Slack.', alert: options.error,
      body: '<div class="auth-actions"><a class="auth-link" href="/auth/slack/sign-in?destination=%2Fadmin">Continue to Sign in with Slack</a></div>',
    });
  }
  if (stage === 'waiting_events') {
    return renderSlackJourneyPage({
      surface: 'recovery', title: 'Verify the Events URL', eyebrow: 'Credential repair',
      intro: 'In Slack app settings, retry and save Event Subscriptions for this unchanged app. Then return here to finish the revision-bound verification.',
      status: 'The replacement credential remains inactive until signed Events proof succeeds.',
      alert: options.error,
      body: '<form method="post" action="/admin/recovery"><input type="hidden" name="action" value="finalize"><button class="auth-button" type="submit">Verify and promote repair</button></form>',
    });
  }
  if (stage === 'credentials') {
    return renderSlackJourneyPage({
      surface: 'recovery', title: 'Repair Slack credentials', eyebrow: '15-minute recovery session',
      intro: `Enter credentials for the unchanged Slack app ${options.expectedAppId ?? ''} in workspace ${options.expectedTeamId ?? ''}. Values are write-only and encrypted before persistence.`,
      status: 'The current credential stays active unless this replacement passes OAuth and signed Events verification.',
      alert: options.error,
      body: `<form method="post" action="/admin/recovery">
        <input type="hidden" name="action" value="stage">
        <label for="app-id">Slack app ID</label><input id="app-id" name="appId" required maxlength="64" autocomplete="off" value="${escapeHtml(options.expectedAppId ?? '')}">
        <label for="team-id">Slack team ID</label><input id="team-id" name="teamId" required maxlength="64" autocomplete="off" value="${escapeHtml(options.expectedTeamId ?? '')}">
        <label for="client-id">Client ID</label><input id="client-id" name="clientId" required maxlength="256" autocomplete="off">
        <label for="client-secret">Client secret</label><input id="client-secret" name="clientSecret" type="password" required maxlength="4096" autocomplete="off">
        <label for="signing-secret">Signing secret</label><input id="signing-secret" name="signingSecret" type="password" required maxlength="4096" autocomplete="off">
        <label for="configuration-token">Configuration token <span>only if deployment URLs changed</span></label><input id="configuration-token" name="configurationToken" type="password" maxlength="512" autocomplete="off" aria-describedby="configuration-token-help">
        <p id="configuration-token-help" class="auth-help">A short-lived token is used only in this request to update the unchanged app's OAuth and Events URLs. It is never stored.</p>
        <button class="auth-button" type="submit">Encrypt credentials and authorize Slack</button>
      </form>`,
    });
  }
  return renderSlackJourneyPage({
    surface: 'recovery', title: 'Repair the Slack connection', eyebrow: 'Deployment recovery',
    intro: 'This hidden path repairs only the existing Slack app and workspace. It cannot create an Owner, change a role, or issue a Chickpea session.',
    status: 'A valid token opens one browser-bound 15-minute repair session.', alert: options.error,
    body: `<form method="post" action="/admin/recovery">
      <input type="hidden" name="action" value="begin">
      <label for="recovery-token">Deployment recovery token</label>
      <input id="recovery-token" name="recoveryToken" type="password" autocomplete="off" required maxlength="512" ${options.error ? 'aria-describedby="auth-error"' : ''}>
      <button class="auth-button" type="submit">Start 15-minute repair</button>
    </form>`,
  });
}
