import * as v from 'valibot';
import { validInstallationIdentityId } from '../config/installation-scope.ts';
import { hostedSlackEventRoute } from './hosted-slack-app.ts';
import { slackSteeringCommand } from './interaction-intent.ts';
import { slackTimestampUnits } from './thread-context.ts';

const user = v.pipe(v.string(), v.regex(/^[UW][A-Z0-9]{1,63}$/));
const team = v.pipe(v.string(), v.regex(/^T[A-Z0-9]{1,63}$/));
const app = v.pipe(v.string(), v.regex(/^A[A-Z0-9]{1,63}$/));
const dm = v.pipe(v.string(), v.regex(/^D[A-Z0-9]{1,63}$/));
const timestamp = v.pipe(v.string(), v.regex(/^\d{1,12}\.\d{1,6}$/));

const selection = v.variant('kind', [
  v.strictObject({ kind: v.literal('ordinary'), installationId: v.string() }),
  v.strictObject({
    kind: v.literal('private'), installationId: v.string(), workspaceId: team,
    appId: app, botUserId: user, channelId: dm, senderUserId: user,
  }),
]);

// A dedicated test installation. Every additional field, including blocks,
// attachments, edits and bot metadata, needs an explicit intake decision.
const direct = v.strictObject({
  type: v.literal('event_callback'), team_id: team, api_app_id: app,
  token: v.exactOptional(v.string()), context_team_id: v.exactOptional(team),
  is_ext_shared_channel: v.exactOptional(v.literal(false)),
  event_id: v.pipe(v.string(), v.regex(/^Ev[A-Za-z0-9]{1,62}$/)),
  event_time: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  authorizations: v.strictTuple([v.strictObject({
    team_id: team, user_id: user, is_bot: v.literal(true), is_enterprise_install: v.literal(false),
  })]),
  event: v.strictObject({
    type: v.literal('message'), channel_type: v.literal('im'), channel: dm, user,
    text: v.pipe(v.string(), v.minLength(1), v.maxLength(4_000)),
    ts: timestamp, event_ts: v.exactOptional(timestamp), thread_ts: v.exactOptional(timestamp),
  }),
});

type Intake =
  | { kind: 'outside' }
  | { kind: 'refuse' }
  | { kind: 'hold'; messageMicros: string }
  | { kind: 'stop'; messageMicros: string; threadMicros: string | null };

/**
 * Disabled pilot. Classify an already verified hosted event before the
 * Worker drops the receiving authorization and shared-channel flag. The
 * host handles lifecycle and access changes separately. Only the host can
 * supply the active installation and its selection, never the request.
 *
 * This grants no authority. The owner must recheck the member and Agent,
 * deduplicate within the original installation, workspace and DM, and
 * match Stop to a still-held older turn before acting. Neither an error
 * nor an unsupported private message can select ordinary admission.
 */
export function classifyWholeTurnIntake(
  installationId: string,
  selected: v.InferOutput<typeof selection> | undefined,
  payload: unknown,
): Intake {
  const refuse = { kind: 'refuse' } as const;
  try {
    const scope = v.parse(selection, selected);
    if (scope.installationId !== validInstallationIdentityId(installationId, 'installation')) return refuse;
    if (scope.kind === 'ordinary') return { kind: 'outside' };

    const body = v.parse(direct, payload);
    const route = hostedSlackEventRoute(body);
    const { event, authorizations: [bot] } = body;
    if (route.route !== 'installation' || route.teamId !== scope.workspaceId ||
        body.api_app_id !== scope.appId || bot.user_id !== scope.botUserId ||
        event.channel !== scope.channelId || event.user !== scope.senderUserId ||
        event.user === bot.user_id || event.user === 'USLACKBOT' || !event.text.trim()) return refuse;

    const at = slackTimestampUnits(event.ts);
    if (!at || (event.event_ts && slackTimestampUnits(event.event_ts) !== at)) return refuse;
    const command = slackSteeringCommand(event.text, { botUserId: bot.user_id });
    if (command === 'stop') {
      const root = event.thread_ts ? slackTimestampUnits(event.thread_ts) : null;
      if (event.thread_ts && (!root || root >= at)) return refuse;
      return { kind: 'stop', messageMicros: String(at), threadMicros: root?.toString() ?? null };
    }
    if (command || event.thread_ts || /<[@!]/.test(event.text)) return refuse;
    return { kind: 'hold', messageMicros: String(at) };
  } catch {
    return refuse;
  }
}
