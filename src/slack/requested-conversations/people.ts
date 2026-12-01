import type { WebClient } from '@slack/web-api';

import { isRecord } from '../../security/content-validation.ts';
import { slackPlatformErrorCode } from '../errors.ts';
import { slackUserKind } from '../reading/service.ts';
import type { RequesterTextSource } from '../requester-text-source.ts';

const USER_MENTION = /<@([UW][A-Z0-9]{2,30})(?:\|[^>]*)?>/g;
const SLACK_USER_ID = /^[UW][A-Z0-9]{2,30}$/;
/** Bounded like a schedule signal attribute; a longer list keeps the people that fit. */
const MAX_NAMED_PEOPLE_ATTRIBUTE = 256;

export type NamedPeopleRefusal = 'requester_required' | 'not_named' | 'too_many';

export type NamedPeopleAdmission =
  | { ok: true; requester: string; others: string[] }
  | { ok: false; code: NamedPeopleRefusal; people?: string[] };

/** The Slack users a text @-mentions, in order, once each. */
export function slackUserMentions(text: string): string[] {
  return [...new Set([...text.matchAll(USER_MENTION)].map((match) => match[1]!))];
}

/**
 * The people a person's own request @-mentions. Undefined when no person
 * typed it: another Agent's ask carries no text, and a click's or a setup's
 * text is the host's.
 */
export function peopleNamedInRequest(
  text: string | undefined,
  source: RequesterTextSource | undefined,
): string[] | undefined {
  return source === undefined && text ? slackUserMentions(text) : undefined;
}

/**
 * Admit the people a run may bring into a conversation: only those its
 * requester named (`named`). Undefined `named` means no request of theirs
 * names anyone, so nobody else is added.
 */
export function admitNamedPeople(input: {
  requesterSlackUserId: string;
  named: readonly string[] | undefined;
  people: readonly string[];
  maxOthers: number;
}): NamedPeopleAdmission {
  if (!input.named) return { ok: false, code: 'requester_required' };
  const named = new Set(input.named);
  const others = [...new Set(input.people.map(slackUserFromMention))]
    .filter((id) => id !== input.requesterSlackUserId);
  const notNamed = others.filter((id) => !named.has(id));
  if (notNamed.length) return { ok: false, code: 'not_named', people: notNamed };
  if (others.length > input.maxOthers) return { ok: false, code: 'too_many' };
  return { ok: true, requester: input.requesterSlackUserId, others };
}

export type NamedPersonRefusal = 'not_named' | 'bot' | 'deactivated' | 'outside_workspace' | 'guest' | 'not_found';

export async function refusedPeople(
  client: { users: Pick<WebClient['users'], 'info'> },
  workspaceId: string,
  people: readonly string[],
  options: { guests: 'allowed' | 'refused' },
): Promise<{ id: string; reason: NamedPersonRefusal }[]> {
  return (await Promise.all(people.map(async (id) => {
    const reason = await personRefusal(client, workspaceId, id, options);
    return reason ? [{ id, reason }] : [];
  }))).flat();
}

async function personRefusal(
  client: { users: Pick<WebClient['users'], 'info'> },
  workspaceId: string,
  id: string,
  options: { guests: 'allowed' | 'refused' },
): Promise<NamedPersonRefusal | undefined> {
  let user: unknown;
  try {
    user = (await client.users.info({ user: id })).user;
  } catch (error) {
    if (slackPlatformErrorCode(error) === 'user_not_found') return 'not_found';
    throw error;
  }
  if (!isRecord(user) || user.id !== id) return 'not_found';
  const kind = slackUserKind(user, workspaceId);
  if (kind === 'external' || user.team_id !== workspaceId) return 'outside_workspace';
  if (kind === 'app') return 'bot';
  if (kind === 'deactivated') return 'deactivated';
  if (kind === 'guest' && options.guests === 'refused') return 'guest';
  return undefined;
}

function slackUserFromMention(value: string): string {
  const trimmed = value.trim();
  return /^<@([^|>]+)(\|[^>]*)?>$/.exec(trimmed)?.[1] ?? trimmed;
}

/** Named people as one schedule signal attribute: as many, in order, as fit. */
export function serializeNamedPeople(people: readonly string[]): string {
  const ids = [...new Set(people)].filter((id) => SLACK_USER_ID.test(id));
  for (let count = ids.length; count > 0; count -= 1) {
    const serialized = JSON.stringify(ids.slice(0, count));
    if (serialized.length <= MAX_NAMED_PEOPLE_ATTRIBUTE) return serialized;
  }
  return '[]';
}

/** The named people a schedule signal carries; undefined for a malformed value. */
export function parseNamedPeople(value: string): string[] | undefined {
  if (value.length > MAX_NAMED_PEOPLE_ATTRIBUTE) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== 'string' || !SLACK_USER_ID.test(id)) ||
        new Set(parsed).size !== parsed.length) {
      return undefined;
    }
    return parsed as string[];
  } catch {
    return undefined;
  }
}
