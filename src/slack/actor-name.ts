import { CACHE_TTL_MS, seedContextName } from './context-names.ts';
import { boundedDisplayName } from './message-text.ts';
import { memberContextNames } from './transport/shared.ts';
import type { SlackMember } from './transport/types.ts';
import type { NormalizedSlackTurn } from './types.ts';

type Actor = Pick<NormalizedSlackTurn, 'workspaceId' | 'userId' | 'eventId'>;
export type ActorName = Omit<Actor, 'eventId'> & { name: string; at: number };

// A turn may be serialized before hand-off. Match only its own Slack lookup.
// Never attach a profile to a stored turn or an admission timing record.
const names = new Map<string, ActorName>();
const key = (actor: Actor) => JSON.stringify([actor.workspaceId, actor.eventId, actor.userId]);

export function noteActor(actor: Actor, member: SlackMember, at: number) {
  const name = boundedDisplayName(memberContextNames.get(member));
  if (!name || member.id !== actor.userId) return;
  if (names.size >= 256) names.delete(names.keys().next().value!);
  names.set(key(actor), { workspaceId: actor.workspaceId, userId: actor.userId, name, at });
}

export function carriedActor(actor: Actor, now = Date.now()) {
  const entry = names.get(key(actor));
  if (entry && entry.at <= now && now - entry.at < CACHE_TTL_MS) return entry;
}

export function seedActor(entry: ActorName, threadKey: string, now = Date.now()) {
  const { workspaceId, userId, name, at } = entry;
  if (typeof workspaceId !== 'string' || !workspaceId || !threadKey.startsWith(workspaceId + ':') ||
      typeof userId !== 'string' || !userId || typeof name !== 'string' || !name ||
      boundedDisplayName(name) !== name || !Number.isFinite(at) || at > now || now - at >= CACHE_TTL_MS) return;
  seedContextName(workspaceId, userId, name, at);
}
