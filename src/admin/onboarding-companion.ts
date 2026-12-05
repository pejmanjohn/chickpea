import { returnAppName } from '../auth/mcp-client-name.ts';
import type { OnboardingSetup } from '../config/onboarding-setup.ts';

/**
 * The setup companion onboarding shows while the Owner works in their coding
 * agent: one row per thing the agent does with them. Every fact is the
 * signed-in viewer's own. `connections[].ref` is the public connection ID,
 * for a hidden form field only; nothing here is a token or a setup link.
 */
export interface OnboardingCompanion {
  /** Chickpea's own name for the app, or null: the page then says "your coding agent". */
  app: string | null;
  drafted: boolean;
  /**
   * `slackUrl` opens the teammate's hello thread when `slackThread` is true,
   * where a reply reaches the teammate. Otherwise it opens the Chickpea app,
   * and the page says to reply under the hello.
   */
  teammate: { name: string; handle: string | null; avatarUrl: string | null; slackUrl: string | null; slackThread: boolean } | null;
  connections: Array<{ ref: string; service: string; state: 'pending' | 'connected' | 'needs_attention' }>;
  practice: { state: 'unavailable' | 'waiting' | 'running' | 'done'; answered?: number };
  replied: boolean;
}

/** The viewer's teammate as get_agent reads it; the route passes that result through. */
export interface CompanionTeammateFacts {
  name: string;
  handle?: string | undefined;
  avatarUrl?: string | undefined;
  links?: { slack?: string | undefined } | undefined;
  connections: ReadonlyArray<{
    connectionId: string;
    name: string;
    status: 'ready' | 'waiting_for_setup' | 'needs_attention' | 'off';
  }>;
}

export interface CompanionFacts {
  /** The viewer's newest connected app, as their grant records it; null when none is connected. */
  app: { clientId: string; name: string | null } | null;
  setup: OnboardingSetup;
  /** The Agent the viewer created during onboarding; null before one exists. */
  teammate: CompanionTeammateFacts | null;
  /** Where the teammate's hello landed in the viewer's DM with Chickpea; null when unknown. */
  helloThread: { channelId: string; messageTs: string } | null;
  /**
   * The viewer's practice runs of the teammate that are still listed (an
   * hour at most), or null where this deployment serves no practice runs.
   */
  practiceRuns: ReadonlyArray<{ status: 'admitted' | 'running' | 'answered' | 'failed'; questionDigest?: string | null }> | null;
  replied: boolean;
}

const CONNECTION_STATE = {
  ready: 'connected',
  waiting_for_setup: 'pending',
  needs_attention: 'needs_attention',
} as const;

export function onboardingCompanion(facts: CompanionFacts): OnboardingCompanion {
  const { teammate } = facts;
  return {
    app: facts.app ? returnAppName(facts.app.clientId, facts.app.name ?? undefined) ?? null : null,
    drafted: facts.setup.draftedAt !== undefined || teammate !== null,
    teammate: teammate && {
      name: teammate.name,
      handle: teammate.handle ?? null,
      avatarUrl: teammate.avatarUrl ?? null,
      ...slackLink(facts.helloThread, teammate.links?.slack),
    },
    // A connection someone turned off is not one the person can finish here.
    connections: (teammate?.connections ?? []).flatMap((connection) => connection.status === 'off' ? [] : [{
      ref: connection.connectionId,
      service: connection.name,
      state: CONNECTION_STATE[connection.status],
    }]),
    practice: practiceState(facts.practiceRuns, facts.setup),
    replied: facts.replied,
  };
}

/**
 * The hello's own thread when its place is known. A permalink to the hello
 * alone opens the DM, where a new message reaches Chickpea; `thread_ts` makes
 * Slack open the thread and its reply box instead.
 */
function slackLink(
  hello: CompanionFacts['helloThread'],
  appLink: string | undefined,
): { slackUrl: string | null; slackThread: boolean } {
  if (!hello) return { slackUrl: appLink ?? null, slackThread: false };
  const channel = encodeURIComponent(hello.channelId);
  return {
    slackUrl: `https://slack.com/archives/${channel}/p${hello.messageTs.replace('.', '')}?thread_ts=${hello.messageTs}&cid=${channel}`,
    slackThread: true,
  };
}

/**
 * Listed runs say what is running now and how many answered; they vanish
 * after an hour, so `practicedAt` alone keeps the row done after that.
 * Chickpea never stores a verdict, so the count is answers, not passes. A
 * rerun after a fix asks the same question again, so the count is distinct
 * questions answered; a run with no digest counts on its own.
 */
function practiceState(
  runs: CompanionFacts['practiceRuns'],
  setup: OnboardingSetup,
): OnboardingCompanion['practice'] {
  if (runs === null) return { state: 'unavailable' };
  const answered = new Set(runs
    .filter(({ status }) => status === 'answered')
    .map(({ questionDigest }, index) => questionDigest ?? index)).size;
  const count = answered > 0 ? { answered } : {};
  if (runs.some(({ status }) => status === 'admitted' || status === 'running')) return { state: 'running', ...count };
  if (setup.practicedAt !== undefined || answered > 0) return { state: 'done', ...count };
  return { state: 'waiting' };
}
