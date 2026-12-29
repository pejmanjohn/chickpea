import * as v from 'valibot';
import { validInstallationIdentityId } from '../config/installation-scope.ts';
import { hostedSlackEventRoute } from './hosted-slack-app.ts';
import { slackSteeringCommand } from './steering-command.ts';
import { slackTimestampUnits } from './timestamp.ts';

const user = v.pipe(v.string(), v.regex(/^[UW][A-Z0-9]{1,63}$/));
const team = v.pipe(v.string(), v.regex(/^T[A-Z0-9]{1,63}$/));
const app = v.pipe(v.string(), v.regex(/^A[A-Z0-9]{1,63}$/));
const dm = v.pipe(v.string(), v.regex(/^D[A-Z0-9]{1,63}$/));
// Use integer microseconds as the source identity even on a redelivery
// with a different fraction width. Keep the signed ts for Slack replies.
const timestamp = v.pipe(v.string(), v.regex(/^[1-9]\d{9}\.\d{1,6}$/));
const text = v.pipe(v.string(), v.minLength(1), v.maxLength(4_000));

const selection = v.variant('kind', [
  v.strictObject({ kind: v.literal('ordinary'), installationId: v.string() }),
  v.strictObject({
    kind: v.literal('private'), installationId: v.string(), workspaceId: team,
    appId: app, botUserId: user, channelId: dm, senderUserId: user,
  }),
]);

// The Slack composer also wraps plain messages in rich_text. Accept a
// single unstyled text node only if it agrees exactly with the fallback.
const plainBlocks = v.strictTuple([v.strictObject({
  type: v.literal('rich_text'),
  block_id: v.exactOptional(v.pipe(v.string(), v.minLength(1), v.maxLength(255))),
  elements: v.strictTuple([v.strictObject({
    type: v.literal('rich_text_section'),
    elements: v.strictTuple([v.strictObject({ type: v.literal('text'), text })]),
  })]),
})]);

const direct = v.strictObject({
  type: v.literal('event_callback'), team_id: team, api_app_id: app,
  token: v.exactOptional(v.string()), context_team_id: v.exactOptional(team),
  context_enterprise_id: v.exactOptional(v.null()),
  event_context: v.exactOptional(v.pipe(v.string(), v.minLength(1), v.maxLength(2_048))),
  is_ext_shared_channel: v.exactOptional(v.literal(false)),
  event_id: v.pipe(v.string(), v.regex(/^Ev[A-Za-z0-9]{1,62}$/)),
  event_time: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  authorizations: v.strictTuple([v.strictObject({
    team_id: team, user_id: user, is_bot: v.literal(true), is_enterprise_install: v.literal(false),
    enterprise_id: v.exactOptional(v.null()),
  })]),
  event: v.strictObject({
    type: v.literal('message'), channel_type: v.literal('im'), channel: dm, user, text,
    team: v.exactOptional(team), client_msg_id: v.exactOptional(v.pipe(v.string(), v.uuid())),
    blocks: v.exactOptional(plainBlocks),
    ts: timestamp, event_ts: v.exactOptional(timestamp), thread_ts: v.exactOptional(timestamp),
  }),
});

export type WholeTurnSelection = v.InferOutput<typeof selection>;
export type WholeTurnIntake =
  | { kind: 'outside' }
  | { kind: 'refuse'; reason: 'selection' | 'shape' | 'scope' | 'time' | 'content' | 'error' }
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
  selected: WholeTurnSelection | undefined,
  payload: unknown,
): WholeTurnIntake {
  try {
    const binding = v.safeParse(selection, selected, { abortEarly: true });
    if (!binding.success || binding.output.installationId !== validInstallationIdentityId(installationId, 'installation')) {
      return { kind: 'refuse', reason: 'selection' };
    }
    const scope = binding.output;
    if (scope.kind === 'ordinary') return { kind: 'outside' };

    const parsed = v.safeParse(direct, payload, { abortEarly: true });
    if (!parsed.success) return { kind: 'refuse', reason: 'shape' };
    const body = parsed.output;
    const route = hostedSlackEventRoute(body);
    const { event, authorizations: [bot] } = body;
    if (route.route !== 'installation' || route.teamId !== scope.workspaceId ||
        body.api_app_id !== scope.appId || bot.user_id !== scope.botUserId ||
        event.channel !== scope.channelId || event.user !== scope.senderUserId ||
        event.user === bot.user_id || event.user === 'USLACKBOT' ||
        (event.team && event.team !== scope.workspaceId)) return { kind: 'refuse', reason: 'scope' };

    const at = slackTimestampUnits(event.ts);
    if (!at || (event.event_ts && slackTimestampUnits(event.event_ts) !== at)) return { kind: 'refuse', reason: 'time' };
    if (!event.text.trim() || (event.blocks && event.blocks[0].elements[0].elements[0].text !== event.text)) {
      return { kind: 'refuse', reason: 'content' };
    }
    const command = slackSteeringCommand(event.text, { botUserId: bot.user_id });
    if (command === 'stop') {
      const root = event.thread_ts ? slackTimestampUnits(event.thread_ts) : null;
      if (event.thread_ts && (!root || root >= at)) return { kind: 'refuse', reason: 'time' };
      return { kind: 'stop', messageMicros: String(at), threadMicros: root?.toString() ?? null };
    }
    // A resolved bot address is only meaningful on Stop. No Slack links,
    // channel references, mentions or commands become a model question.
    if (command || event.thread_ts || /[<>]/.test(event.text)) return { kind: 'refuse', reason: 'content' };
    return { kind: 'hold', messageMicros: String(at) };
  } catch {
    return { kind: 'refuse', reason: 'error' };
  }
}
