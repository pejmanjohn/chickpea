import FROZEN from './directory-1.0.json' with { type: 'json' };
import PLAYBOOK from './playbook.json' with { type: 'json' };

/**
 * Chickpea's playbook: how a client does each multi-step job with the 5.0
 * tools, one section per job, in the order a new workspace meets them. The
 * Markdown files beside this module are the source, and `npm run
 * playbook:build` writes playbook.json from them. The plugin's skills vendor
 * the same files, so a skill and `get_guide` cannot disagree. A section pulls
 * in a shared partial with a `<!-- include: name -->` line, as the plugin's
 * build does.
 */
export const PLAYBOOK_TOPICS = [
  'start',
  'research',
  'scope',
  'connect',
  'test-drive',
  'edit',
  'schedule',
  'roll-out',
  'check-in',
] as const;
export type PlaybookTopic = typeof PLAYBOOK_TOPICS[number];

/** One line per topic, for the list a client gets when it names none. */
export const PLAYBOOK_TOPIC_ABOUT = {
  start: 'Set up a first Agent for a chore the person names, or suggest one when asked: one proposal, then create it.',
  research: 'Find a first Agent in the person\'s own work before proposing it.',
  scope: 'Agree on an Agent\'s job and write test questions, each with what a good answer does.',
  connect: 'Connect a service, or a custom API or MCP server after inspecting it, then wait for its setup and test it.',
  'test-drive': 'Practice an Agent on its test questions, judge each answer, and fix one thing at a time.',
  edit: 'Change an Agent: its instructions, name, model, memory, skills or Channels. Turn it off, or delete it.',
  schedule: 'Make an Agent post on a schedule, after practicing its task once.',
  'roll-out': 'Share an Agent with the team: its Channels, who can change it, and an announcement the person posts.',
  'check-in': 'See how Agents are doing and how the team uses them, and turn failed real asks into tests.',
} as const satisfies Record<PlaybookTopic, string>;

/**
 * The playbook one surface serves (management/mcp-v5/surface.ts): its
 * topics, each one's line in the topic list, and the text.
 */
export interface Playbook {
  topics: readonly PlaybookTopic[];
  about: Readonly<Record<PlaybookTopic, string>>;
  sections: Readonly<Record<PlaybookTopic, string>>;
  partials: Readonly<Record<string, string>>;
}

/** The playbook as this commit's Markdown builds it. */
export const PLAYBOOK_NEXT: Playbook = {
  topics: PLAYBOOK_TOPICS,
  about: PLAYBOOK_TOPIC_ABOUT,
  sections: PLAYBOOK.sections,
  partials: PLAYBOOK.partials,
};

/**
 * The playbook the frozen surface serves, a copy of PLAYBOOK_NEXT as it
 * stood when the surface froze. Never rebuilt: the Markdown changes next only.
 */
export const PLAYBOOK_FROZEN: Playbook = FROZEN as Playbook;

const INCLUDE = /^<!-- include: ([a-z-]+) -->$/gm;

/** One section as a client reads it, its partials in place, and its title from its heading. */
export function playbookSection(
  topic: PlaybookTopic,
  reader: PlaybookReader = 'any',
  playbook: Playbook = PLAYBOOK_NEXT,
): { title: string; guide: string } {
  const guide = playbookForReader(playbook.sections[topic]
    .replace(INCLUDE, (line, name: string) => playbook.partials[name]?.trimEnd() ?? line), reader)
    .trimEnd();
  return { title: guide.slice('# '.length, guide.indexOf('\n')), guide };
}

/**
 * Who reads a section. A chat app (a client that draws cards: ChatGPT,
 * claude.ai) gets no `<!-- coding-agent -->` block, so it never sees the rules
 * for reading local files, past sessions or connected sources (maintainer
 * ruling D6: ChatGPT works only from the chat). Any other client gets every
 * block, without the fence lines.
 */
export type PlaybookReader = 'chat-app' | 'any';
const LINE_END = String.raw`[ \t]*(?:\r?\n|(?![\s\S]))`;
/** An open fence through its close and one blank line after it. A fence nobody closed runs to the end, so its block is dropped, never served. */
const CODING_AGENT_BLOCK = new RegExp(
  String.raw`^<!-- coding-agent -->${LINE_END}[\s\S]*?(?:^<!-- \/coding-agent -->${LINE_END}(?:\r?\n)?|(?![\s\S]))`,
  'gm',
);
const CODING_AGENT_FENCE = new RegExp(String.raw`^<!-- \/?coding-agent -->${LINE_END}`, 'gm');

export function playbookForReader(text: string, reader: PlaybookReader): string {
  return (reader === 'chat-app' ? text.replace(CODING_AGENT_BLOCK, '') : text).replace(CODING_AGENT_FENCE, '');
}

/** The topic a client meant, in any case and with spaces or underscores for hyphens. */
export function playbookTopic(input: string | undefined, playbook: Playbook = PLAYBOOK_NEXT): PlaybookTopic | undefined {
  const normalized = input?.trim().toLowerCase().replace(/[\s_]+/g, '-');
  return playbook.topics.find((topic) => topic === normalized);
}
