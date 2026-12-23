import { DEFAULT_AGENT_AVATAR_FILES } from '../slack/agent-presence/default-avatar-pool.generated.ts';
import { CARD_ASSET_PATHS } from '../mcp-cards/published.ts';
import { FONT_ASSET_PATHS } from './fonts.ts';

export const ONBOARDING_ASSET_FILES = [
  'ready.webp', 'allow.webp', 'bot-token.webp', 'create-review.webp',
  'create-workspace.webp', 'events.webp', 'reinstall.webp',
  'signing-secret.webp', 'events-retry.webp',
  ...['hello', 'moving-in', 'setup', 'coding', 'coding-done', 'chat', 'celebrate'].map((pose) => `pose-${pose}.webp`),
  'team.webp',
] as const;

// The Admin application ships as static assets rather than inline markup so
// the Cloudflare Worker's size budget holds server code only.
export const ADMIN_UI_SCRIPT_PATH = 'admin-ui/admin.js';
export const ADMIN_UI_STYLESHEET_PATH = 'admin-ui/admin.css';
/** Draws web chat messages the way Slack does. Loaded before the application script, which will call it. */
export const ADMIN_UI_SLACK_RENDER_SCRIPT_PATH = 'admin-ui/slack-render.js';
export const ADMIN_UI_SLACK_RENDER_STYLESHEET_PATH = 'admin-ui/slack-render.css';
/** The chat panel docked beside an Agent's page. Loaded after the renderer it draws with and before the application script that attaches it. */
export const ADMIN_UI_WEB_CHAT_SCRIPT_PATH = 'admin-ui/web-chat.js';
export const ADMIN_UI_WEB_CHAT_STYLESHEET_PATH = 'admin-ui/web-chat.css';
/** The Triggers tab of an Agent's page. Loaded before the application script that draws it. */
export const ADMIN_UI_TRIGGERS_SCRIPT_PATH = 'admin-ui/triggers.js';
export const ADMIN_UI_ASSET_PATHS = [
  ADMIN_UI_SCRIPT_PATH,
  ADMIN_UI_STYLESHEET_PATH,
  ADMIN_UI_SLACK_RENDER_SCRIPT_PATH,
  ADMIN_UI_SLACK_RENDER_STYLESHEET_PATH,
  ADMIN_UI_WEB_CHAT_SCRIPT_PATH,
  ADMIN_UI_WEB_CHAT_STYLESHEET_PATH,
  ADMIN_UI_TRIGGERS_SCRIPT_PATH,
] as const;

// Only these public files may be read through the Node HTTP adapter. Never
// turn a request pathname into an unrestricted filesystem path.
export const PUBLIC_ASSET_PATHS = [
  ...ADMIN_UI_ASSET_PATHS,
  // Every published card, read by the MCP server (management/mcp-v5/cards.ts).
  ...CARD_ASSET_PATHS,
  'chickpea-mark-128.png', 'chickpea-favicon-32.png', 'chickpea-wordmark-512.png',
  'bot-avatar.png',
  ...DEFAULT_AGENT_AVATAR_FILES.map((file) => `chickpea-avatars/agent-defaults/${file}`),
  ...ONBOARDING_ASSET_FILES.map((file) => `onboarding/${file}`),
  ...FONT_ASSET_PATHS,
  ...[
    'bugsnag', 'exa', 'fireflies', 'gamma', 'granola', 'incident-io', 'lunarcrush',
    'google-search-console', 'google-analytics', 'google-ads',
    'honeycomb', 'motherduck', 'statsig', 'amplitude',
    'clay', 'close', 'customer-io', 'mercury', 'plain', 'pylon',
    'pandadoc', 'fathom', 'otter', 'read-ai',
    'attio', 'apollo',
    'googlebigquery', 'mailchimp', 'pipedrive', 'quickbooks',
    'cal', 'webex', 'canva',
    'adzviser', 'supermetrics', 'windsor-ai',
    'trello',
    'zoom',
    'reddit_ads',
  ].map((name) => `connectors/${name}.png`),
];
const publicPaths = new Set(PUBLIC_ASSET_PATHS);

export function isPublicAssetPath(path: string): boolean {
  return publicPaths.has(path);
}
