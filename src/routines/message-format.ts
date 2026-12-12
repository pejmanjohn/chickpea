import type {
  RoutineConfirmationDraft,
  RoutineDefinition,
  RoutineRequestProvenance,
  RoutineRun,
} from './types.ts';
import { escapeSlackControlCharacters, SLACK_MENTION_BREAK } from '../slack/message-format.ts';
import { quotableProvenance, typedInWebChat } from './provenance.ts';

/** A routine that is not active has no next run, whatever instant it last projected. */
export function routineUpcomingRunAt(
  routine: Pick<RoutineDefinition, 'state' | 'nextRunAt' | 'deletedAt'>,
): number | null {
  return routine.state === 'active' && routine.deletedAt === null ? routine.nextRunAt : null;
}

/** Host-formatted instants for tools: models must not calculate dates from epoch milliseconds. */
export function routineNextRunTime(nextRunAt: number | null, timezone: string) {
  if (nextRunAt === null) return null;
  const instant = new Date(nextRunAt);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant);
  const part = (name: string) => parts.find(({ type }) => type === name)!.value;
  return {
    isoUtc: instant.toISOString(),
    local: `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}:${part('second')} ${timezone}`,
    display: formatInstant(nextRunAt, timezone),
    timezone,
  };
}

/** Display a schedule's wall-clock input; its timezone is shown separately in previews. */
export function formatRoutineLocalDateTime(localDateTime: string): string {
  // Preview input has not passed schedule validation yet. Preserve anything
  // noncanonical so formatting cannot hide rounding or invalid calendar values.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(localDateTime)) return localDateTime;
  // Interpret the components in UTC only to format them, not to resolve an instant.
  const timestamp = Date.parse(`${localDateTime}Z`);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 16) !== localDateTime) {
    return localDateTime;
  }
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }).format(timestamp);
}

export function renderRoutineList(
  routines: readonly RoutineDefinition[],
  channelId: string,
  options: { destinationKind?: RoutineDefinition['destination']['kind'] } = {},
): string {
  const visible = routines.filter((routine) => routine.deletedAt === null);
  const heading = options.destinationKind === 'direct_thread'
    ? '**Scheduled work in this DM**'
    : `**Scheduled work for <#${channelId}>**`;
  if (visible.length === 0) {
    return `${heading}\n\nNo routines are configured here.`;
  }
  return [
    heading,
    '',
    ...visible.flatMap((routine) => [
      `- **${escapeSlackControlCharacters(routine.name)}** · ${stateLabel(routine.state)}`,
      `  **Schedule:** ${scheduleLabel(routine)}`,
      `  **Next:** ${nextLabel(routine, 'None')}`,
      `  **ID:** \`${routine.id}\``,
    ]),
    '',
    'Use `!routines show <id>` to inspect one.',
  ].join('\n');
}

/** Shown in place of a request typed in a web chat, whose words stay in that chat. */
export const WEB_CHAT_SOURCE_REQUEST = 'Asked for in a web chat in Admin. Its words stay there.';

export function renderRoutineDetail(
  routine: RoutineDefinition,
  runs: readonly RoutineRun[],
  provenance: RoutineRequestProvenance | null = null,
  userGroupHandles: ReadonlyMap<string, string> = new Map(),
): string {
  const next = nextLabel(routine, 'none');
  const recent = runs.slice(0, 5);
  return [
    '**Routine details**',
    `**${escapeSlackControlCharacters(routine.name)}** · ${stateLabel(routine.state)}`,
    '',
    `**Description:** ${escapeSlackControlCharacters(routine.description || routine.taskText)}`,
    `**${routine.triggerKind === 'once' ? 'Scheduled for' : 'Schedule'}:** ${scheduleLabel(routine)}`,
    `**Next occurrence:** ${next}`,
    `**Task:** ${escapeSlackControlCharacters(routine.taskText)}`,
    `**Output:** ${outputPolicyLabel(routine.outputPolicy)}`,
    `**ID:** \`${routine.id}\``,
    '',
    provenance && typedInWebChat(provenance)
      ? `**Source request:** ${WEB_CHAT_SOURCE_REQUEST}`
      : provenance?.requestText && !quotableProvenance(provenance)?.requestText
        ? '**Source request:** Private.'
        : provenance?.requestText
        ? `**Source request:** ${escapeSlackControlCharacters(nameUserGroups(provenance.requestText, userGroupHandles))}`
        : '**Source request:** None kept for this revision.',
    '**Authority:** Current Channel access, connections, Agent, repositories, and credentials are resolved again for every run.',
    '',
    recent.length > 0 ? '**Recent occurrences**' : '**Recent occurrences:** None',
    ...recent.map((run) =>
      `- ${formatInstant(run.scheduledFor, routine.timezone)} · ${stateLabel(run.status)}${run.publicError ? ` · ${escapeSlackControlCharacters(run.publicError)}` : ''}`,
    ),
  ].join('\n');
}

export function renderRoutineDeletionConfirmation(input: {
  draft: Extract<RoutineConfirmationDraft, { action: 'delete' }>;
  token: string;
}): string {
  return [
    '⚠️ **Delete routine?**',
    `**ID:** \`${input.draft.routineId}\``,
    'Its saved task body will be scrubbed. Body-free run and audit metadata remain for up to 365 days, while Flue may retain its separate execution history.',
    `Confirm with \`!routines confirm ${input.token}\` or cancel with \`!routines cancel ${input.token}\`.`,
  ].join('\n');
}

export function renderRoutineSaved(
  routine: RoutineDefinition,
  input: { action: 'create' | 'edit'; timezoneDefaulted?: boolean },
): string {
  const scheduleLines = routine.triggerKind === 'once'
    ? [
        `**Scheduled for:** ${formatInstantFromRoutine(routine)}${input.timezoneDefaulted ? ' · Timezone selected from your Slack profile, or UTC when unavailable' : ''}`,
      ]
    : [
        `**Schedule:** ${scheduleLabel(routine)}${input.timezoneDefaulted ? ' · Timezone selected from your Slack profile, or UTC when unavailable' : ''}`,
        `**Next runs:** ${routine.reservationWindows.slice(0, 3).map((item) => formatInstant(item.windowStart, routine.timezone)).join(' · ')}`,
      ];
  return [
    `${input.action === 'create' ? '✅ **Routine created**' : '✏️ **Routine updated**'}`,
    `**${escapeSlackControlCharacters(routine.name)}** · ${stateLabel(routine.state)}`,
    '',
    ...scheduleLines,
    `**Task:** ${escapeSlackControlCharacters(routine.taskText)}`,
    `**Output:** ${outputPolicyLabel(routine.outputPolicy)}`,
    `**ID:** \`${routine.id}\``,
  ].join('\n');
}

export function renderRoutineHelp(): string {
  return [
    '**Routine controls**',
    '`!routines` or `!routines <#channel>`',
    '`!routines show <id>`',
    '`!routines pause|resume|disable|run|clone|delete <id>`',
    '`!routines confirm|cancel <token>` — only after a delete request',
    '',
    '**Conversational Agent authoring**',
    '“Every weekday at 9am Pacific, summarize new support requests and post the digest here.”',
    '“Tomorrow at 2pm PT, post the launch report here.”',
    'Natural-language creation, editing, and management go through the Agent, which inspects current scheduled work and uses the normal management safeguards. Use the exact ID commands above when you want the deterministic control surface.',
    'You can also use an exact IANA timezone such as `America/Los_Angeles`.',
    'Recurring schedules must be at least five minutes apart.',
    '',
    '**How routines run**',
    'The saved task can request the same actions as a live tag in its Channel. Current membership, Agent, connections, repositories, credentials, policy, and resource limits are rechecked for each run.',
  ].join('\n');
}

function nextLabel(routine: RoutineDefinition, none: string): string {
  const nextRunAt = routineUpcomingRunAt(routine);
  return nextRunAt === null ? none : formatInstant(nextRunAt, routine.timezone);
}

const USER_GROUP_MENTION = /<!subteam\^([^<>|\n]+)(?:\|([^<>\n]*))?>/g;

/** A user-group mention reads as its inert @name, as in Agent replies: an Agent's handle, else the token's label. */
function nameUserGroups(text: string, userGroupHandles: ReadonlyMap<string, string>): string {
  return text.replace(USER_GROUP_MENTION, (_token, id: string, label: string | undefined) =>
    `@${SLACK_MENTION_BREAK}${userGroupHandles.get(id) ?? (label?.replace(/^@+/, '').trim() || 'user-group')}`);
}

function scheduleLabel(routine: RoutineDefinition): string {
  return routine.triggerKind === 'once'
    ? formatInstantFromRoutine(routine)
    : humanRecurringSchedule(routine.scheduleInput, routine.timezone);
}

function humanRecurringSchedule(expression: string, timezone: string): string {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return `\`${expression}\` · ${timezone}`;
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;
  const zone = timezoneLabel(timezone);
  if (dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    const step = /^\*\/(\d+)$/.exec(minute ?? '');
    if (step && hour === '*') return `Every ${Number(step[1])} minutes · ${zone}`;
    if (/^\d+$/.test(minute ?? '') && hour === '*') {
      return Number(minute) === 0
        ? `Every hour · ${zone}`
        : `Hourly at :${String(minute).padStart(2, '0')} · ${zone}`;
    }
  }
  if (/^\d+$/.test(minute ?? '') && /^\d+$/.test(hour ?? '') && dayOfMonth === '*' && month === '*') {
    const at = formatClock(Number(hour), Number(minute));
    if (dayOfWeek === '*') return `Every day at ${at} ${zone}`;
    if (dayOfWeek === '1-5') return `Weekdays at ${at} ${zone}`;
    if (dayOfWeek === '0,6' || dayOfWeek === '6,0') return `Weekends at ${at} ${zone}`;
    if (/^[0-6]$/.test(dayOfWeek ?? '')) return `Every ${weekdayName(Number(dayOfWeek))} at ${at} ${zone}`;
  }
  return `\`${expression}\` · ${zone} (\`${timezone}\`)`;
}

function formatClock(hour: number, minute: number): string {
  const suffix = hour >= 12 ? 'PM' : 'AM';
  const displayHour = hour % 12 || 12;
  return `${displayHour}:${String(minute).padStart(2, '0')} ${suffix}`;
}

function weekdayName(day: number): string {
  return ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][day] ?? String(day);
}

function timezoneLabel(timezone: string): string {
  const common: Record<string, string> = {
    'America/Los_Angeles': 'Pacific',
    'America/Denver': 'Mountain',
    'America/Chicago': 'Central',
    'America/New_York': 'Eastern',
    UTC: 'UTC',
  };
  return common[timezone] ?? timezone;
}

function stateLabel(state: string): string {
  return state.length === 0 ? state : `${state[0]!.toUpperCase()}${state.slice(1).replaceAll('_', ' ')}`;
}

function outputPolicyLabel(policy: RoutineDefinition['outputPolicy']): string {
  return policy === 'post_on_change' ? 'Only when the result changes' : 'Every successful result';
}

function formatInstantFromRoutine(routine: RoutineDefinition): string {
  const timestamp = routine.nextRunAt ?? routine.reservationWindows[0]?.windowStart;
  return timestamp === undefined ? `\`${routine.scheduleInput}\` (${routine.timezone})` : formatInstant(timestamp, routine.timezone);
}

function formatInstant(timestamp: number, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(timestamp);
  } catch {
    return new Date(timestamp).toISOString();
  }
}
