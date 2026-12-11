/**
 * Agent recipes (docs/design/agent-recipes.md): the document an operator
 * writes, its checks, the pure compile that turns one published document and
 * one member's answers into the Agent Create makes and the setup that waits on
 * it, the digests that bind a review to that result, and the connection facts
 * Chickpea enforces for a catalog service. Nothing here is mounted on the
 * management MCP, a route, Admin, or storage: the host imports it, and Core's
 * recipe routes run it again at Create.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';

import { reservedAgentIdentityField } from '../config/agent-id.ts';
import { SKILL_DESCRIPTION_MAX_LENGTH, skillsWriteProblem } from '../config/agent-write-rules.ts';
import { isMcpToolReviewRequired } from '../config/mcp-access.ts';
import { resolveConnectorCatalogPreset, type ConnectorCatalogPreset } from '../config/presets.ts';
import { MANAGED_CONNECTOR_CATALOG } from '../connections/catalog/index.ts';
import { ROUTINE_LIMITS } from '../routines/limits.ts';
import { normalizeRoutineSchedule, parseRoutineSchedule } from '../routines/schedule.ts';
import { validateRoutineDefinition } from '../routines/validation.ts';
import { hasCredentialLikeContent, hasDisallowedControlCharacter, isRecord } from '../security/content-validation.ts';
import { DEFAULT_AGENT_AVATAR_NAMES } from '../slack/agent-presence/default-avatar-pool.ts';
import { normalizeAgentHandle } from '../slack/agent-presence/handles.ts';
import { createAgentInputSchema } from './mcp-v5/schemas.ts';
import { zSkillName } from './schemas.ts';

export const AGENT_RECIPE_LIMITS = {
  documentBytes: 256 * 1024,
  answersBytes: 16 * 1024,
  answerCharacters: 200,
  titleCharacters: 80,
  descriptionCharacters: 300,
  doesCharacters: 160,
  does: 5,
  schedules: 5,
  connections: 5,
  questions: 12,
  samples: 4,
  blocksPerSample: 6,
  chartSeries: 2,
  chartValues: 14,
  tableColumns: 6,
  tableRows: 8,
} as const;

// Text the note leaves uncapped gets a cap here; the document cap bounds the rest.
const LABEL_CHARACTERS = 120;
const HINT_CHARACTERS = 300;
const OPTIONS_PER_CHOICE = 20;
const SAMPLE_TEXT_CHARACTERS = 2_000;
const SAMPLE_CELL_CHARACTERS = 200;
const CHANNEL_NAME_CHARACTERS = 80;
/** create_agent's limits (mcp-v5 `createAgentInputSchema`), counted as zod counts them. */
const AGENT_NAME_UNITS = 240;
const AGENT_DESCRIPTION_UNITS = 500;
const AGENT_TEXT_UNITS = 100_000;
const AGENT_SKILLS = 100;

const RECIPE_ID = /^[a-z][a-z0-9_]{0,39}$/;
/** Short enough that `<id>_time` is still a placeholder name. */
const SCHEDULE_ID = /^[a-z][a-z0-9_]{0,34}$/;
const PLACEHOLDER_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const PLACEHOLDER_TOKEN = /\{\{([a-z][a-z0-9_]{0,39})\}\}/g;
const BUILT_IN_PLACEHOLDERS = ['workspace_name', 'channel_name', 'agent_name'] as const;
const SCHEDULE_TIME_SUFFIX = '_time';
const CATALOG_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CLOCK_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
/** A time answer: `HH:MM`, and ` D` (0 is Sunday) when the schedule runs on one weekday. */
const TIME_ANSWER = /^([01]\d|2[0-3]):([0-5]\d)(?: ([0-6]))?$/;
/** A cron a time question can set: one minute and one hour, every day or on one weekday. */
const TIMED_CRON = /^([1-5]?\d) (1?\d|2[0-3]) \* \* (\*|[0-6])$/;
const CHANNEL_ID = /^[CG][A-Z0-9]{2,30}$/;
/** The fixed text a workspace name that fails the value rules becomes. */
const WORKSPACE_FALLBACK = 'your workspace';
/**
 * Compile checks each cron as the routine store will, over a fixed year, so
 * the result depends on its inputs alone. The store checks again from the
 * real time when a schedule starts.
 */
const CRON_CHECK_FROM = Date.UTC(2026, 0, 1);

/** `@` at the start of a word, by the reply path's own rule (src/slack/message-format.ts). */
const WORD_INITIAL_AT = /(?<![\p{L}\p{N}]_*)@/u;
const WORD_INITIAL_AT_GLOBAL = /(?<![\p{L}\p{N}]_*)@/gu;
const LINE_BREAK = /[\n\r\u2028\u2029]/;
const ANY_CONTROL = /\p{Cc}/u;
const C1_CONTROL = /[\u0080-\u009F]/;
/**
 * Invisible formatting: every format character and every default-ignorable
 * code point, which covers the bidirectional controls, zero-width spaces, tag
 * characters, variation selectors and fillers. Joined emoji need the
 * zero-width joiner and variation selector 16, so those two pass.
 */
const INVISIBLE_FORMAT = /(?![\u200D\uFE0F])[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const EMOJI_JOINERS = /[\u200D\uFE0F]/g;
/** Half of a surrogate pair: not text, and not the same bytes in every encoder. */
const LONE_SURROGATE = /\p{Cs}/u;
const TIME_ZONE_UNITS = 128;
/** Slack user, channel, team, enterprise, bot, user-group, app and file IDs: a type letter, then upper-case letters and digits. */
const SLACK_ID = /\b(?=[A-Z0-9]*\d)[UWCGDTEBSAF][A-Z0-9]{8,12}\b/;
const INSTALLATION_ID = /\binst_[A-Za-z0-9_-]{4,}/;
/** Common prefixes of ad, commerce, and payment credentials that `hasCredentialLikeContent` does not cover. */
const AD_COMMERCE_PAYMENT_KEYS = [
  /\b[spr]k_(?:live|test)_[A-Za-z0-9]{8,}/, // Stripe secret, publishable, restricted
  /\bwhsec_[A-Za-z0-9]{8,}/, // Stripe webhook signing secret
  /\bshp(?:at|ca|pa|ss|ua)_[A-Fa-f0-9]{16,}/, // Shopify
  /\bsq0(?:atp|csp|idp)-[A-Za-z0-9_-]{8,}/, // Square
  /\bEAA[A-Za-z0-9]{20,}/, // Meta and Square access tokens
  /\bya29\.[A-Za-z0-9_-]{20,}/, // Google OAuth access token, as Google Ads uses
  /\b1\/\/0[A-Za-z0-9_-]{20,}/, // Google OAuth refresh token
  /\bAtz[ar]\|[A-Za-z0-9_-]{8,}/, // Amazon (Login with Amazon, Amazon Ads)
  /\baccess_token\$(?:production|sandbox)\$/, // PayPal and Braintree
];

// The document.

export type AgentRecipeProblemCode =
  | 'shape'
  | 'too_large'
  | 'too_long'
  | 'required'
  | 'not_one_line'
  | 'control_character'
  | 'invisible_character'
  | 'sensitive_content'
  | 'angle_bracket'
  | 'mention'
  | 'placeholder_not_allowed'
  | 'malformed_placeholder'
  | 'unknown_placeholder'
  | 'unused_question'
  | 'reserved_placeholder'
  | 'duplicate_id'
  | 'duplicate_target'
  | 'unknown_reference'
  | 'not_in_catalog'
  | 'handle_not_canonical'
  | 'cron_invalid'
  | 'time_target'
  | 'default_invalid'
  | 'sample_shape'
  | 'forms_mention';

/** One thing wrong with a document. Every problem is an error: a document with any can be saved as a draft, never published or compiled. */
export interface AgentRecipeProblem {
  /** Where, as dotted keys and indexes from the document's root, such as `questions.2.target.name`. */
  path: string;
  code: AgentRecipeProblemCode;
  message: string;
}

type TextIssue = { code: AgentRecipeProblemCode; message: string };

interface TextRule {
  /** A line holds no line break and no other control character. */
  shape: 'line' | 'prose';
  max: number;
  /** Code points, UTF-16 units (as zod's own `max` and create_agent count), or UTF-8 bytes. */
  measure: 'characters' | 'units' | 'bytes';
  placeholders: boolean;
  /** At least one character that is not whitespace. */
  required: boolean;
}

function measured(value: string, measure: TextRule['measure']): number {
  if (measure === 'bytes') return Buffer.byteLength(value, 'utf8');
  return measure === 'units' ? value.length : [...value].length;
}

/** The value without the two invisible characters it may hold, so neither hides an emptiness or splits a pattern. */
function withoutEmojiJoiners(value: string): string {
  return value.replace(EMOJI_JOINERS, '');
}

function contentIssue(value: string): TextIssue | undefined {
  if (hasDisallowedControlCharacter(value) || C1_CONTROL.test(value)) {
    return { code: 'control_character', message: 'Holds a control character.' };
  }
  if (LONE_SURROGATE.test(value)) {
    return { code: 'control_character', message: 'Holds half of a surrogate pair.' };
  }
  if (INVISIBLE_FORMAT.test(value)) {
    return { code: 'invisible_character', message: 'Holds an invisible formatting character.' };
  }
  if (isSensitive(value)) {
    return { code: 'sensitive_content', message: 'Holds a credential, a Slack ID, an installation ID, or a key.' };
  }
  return undefined;
}

function isSensitive(written: string): boolean {
  const value = withoutEmojiJoiners(written);
  return hasCredentialLikeContent(value) || SLACK_ID.test(value) || INSTALLATION_ID.test(value) ||
    AD_COMMERCE_PAYMENT_KEYS.some((pattern) => pattern.test(value));
}

function textIssues(value: string, rule: TextRule): TextIssue[] {
  const issues: TextIssue[] = [];
  if (rule.required && !withoutEmojiJoiners(value).trim()) issues.push({ code: 'required', message: 'Write something here.' });
  if (measured(value, rule.measure) > rule.max) {
    issues.push({ code: 'too_long', message: `Holds more than ${rule.max} ${rule.measure === 'units' ? 'characters' : rule.measure}.` });
  }
  if (rule.shape === 'line' && LINE_BREAK.test(value)) {
    issues.push({ code: 'not_one_line', message: 'Must be one line.' });
  } else if (rule.shape === 'line' && ANY_CONTROL.test(value)) {
    issues.push({ code: 'control_character', message: 'Holds a control character.' });
  }
  const content = contentIssue(value);
  if (content && !issues.some(({ code }) => code === content.code)) issues.push(content);
  if (!rule.placeholders && value.includes('{{')) {
    issues.push({ code: 'placeholder_not_allowed', message: 'This field takes no placeholders.' });
  } else if (rule.placeholders && value.replace(PLACEHOLDER_TOKEN, '\u0000').includes('{{')) {
    issues.push({ code: 'malformed_placeholder', message: 'Write a placeholder as {{name}}: lower-case letters, digits and underscores.' });
  }
  return issues;
}

function zText(rule: Partial<TextRule> & Pick<TextRule, 'max'>) {
  const full: TextRule = { shape: 'line', measure: 'characters', placeholders: false, required: true, ...rule };
  return z.string().superRefine((value, ctx) => {
    for (const { code, message } of textIssues(value, full)) ctx.addIssue({ code: 'custom', message, params: { problem: code } });
  });
}

/**
 * Why a value that compile substitutes cannot stand: a text answer, a choice
 * option's value, a text question's default, the Agent's name when
 * `{{agent_name}}` uses it, the workspace name, and the Channel name. A
 * refusal, never a rewrite.
 */
export type AgentRecipeValueRefusal =
  | 'required'
  | 'too_long'
  | 'not_one_line'
  | 'control_character'
  | 'invisible_character'
  | 'placeholder'
  | 'angle_bracket'
  | 'mention'
  | 'sensitive';

/** `slack` false skips the `<`, `>` and `@` rules, for an Agent name no placeholder substitutes. */
function valueRefusal(value: string, maxCharacters: number, slack = true): AgentRecipeValueRefusal | undefined {
  if (!withoutEmojiJoiners(value).trim()) return 'required';
  if ([...value].length > maxCharacters) return 'too_long';
  if (LINE_BREAK.test(value)) return 'not_one_line';
  if (ANY_CONTROL.test(value) || LONE_SURROGATE.test(value)) return 'control_character';
  if (INVISIBLE_FORMAT.test(value)) return 'invisible_character';
  if (value.includes('{{')) return 'placeholder';
  if (slack && /[<>]/.test(value)) return 'angle_bracket';
  if (slack && WORD_INITIAL_AT.test(value)) return 'mention';
  if (isSensitive(value)) return 'sensitive';
  return undefined;
}

const VALUE_REFUSAL_PROBLEM: Readonly<Record<AgentRecipeValueRefusal, AgentRecipeProblemCode>> = {
  required: 'required',
  too_long: 'too_long',
  not_one_line: 'not_one_line',
  control_character: 'control_character',
  invisible_character: 'invisible_character',
  placeholder: 'placeholder_not_allowed',
  angle_bracket: 'angle_bracket',
  mention: 'mention',
  sensitive: 'sensitive_content',
};

/** A value compile substitutes, as the document states it: already trimmed. */
const zSubstitutedValue = z.string().superRefine((value, ctx) => {
  const refusal = value === value.trim() ? valueRefusal(value, AGENT_RECIPE_LIMITS.answerCharacters) : 'required';
  if (refusal) {
    ctx.addIssue({
      code: 'custom',
      message: refusal === 'required'
        ? 'Write a value with no space at either end.'
        : `A substituted value cannot hold this (${refusal}).`,
      params: { problem: VALUE_REFUSAL_PROBLEM[refusal] },
    });
  }
});

const zId = z.string().regex(RECIPE_ID, 'Use lower-case letters, digits and underscores, starting with a letter.');
const zScheduleId = z.string().regex(SCHEDULE_ID, 'Use at most 35 lower-case letters, digits and underscores, starting with a letter.');
const zFinite = z.number();
const zTone = z.enum(['neutral', 'good', 'bad']);
/** Sample text is synthetic and shown as written: it takes no placeholders. */
const sampleLine = (max: number) => zText({ max });

const zAgentSetup = z.strictObject({
  name: zText({ max: AGENT_NAME_UNITS, measure: 'units' }),
  description: zText({ max: AGENT_DESCRIPTION_UNITS, measure: 'units' }).exactOptional(),
  instructions: zText({ shape: 'prose', max: AGENT_TEXT_UNITS, measure: 'units', placeholders: true }),
  skills: z.array(z.strictObject({
    name: zSkillName,
    // create_agent's write rules need a description (`skillsWriteProblem`), so the document does too.
    description: zText({ shape: 'prose', max: SKILL_DESCRIPTION_MAX_LENGTH, measure: 'units' }),
    body: zText({ shape: 'prose', max: AGENT_TEXT_UNITS, measure: 'units', placeholders: true }),
  })).max(AGENT_SKILLS),
});

const zSchedule = z.strictObject({
  id: zScheduleId,
  name: zText({ max: ROUTINE_LIMITS.maxNameCodePoints }).superRefine((value, ctx) => {
    if (Buffer.byteLength(value, 'utf8') > ROUTINE_LIMITS.maxNameBytes) {
      ctx.addIssue({ code: 'custom', message: `Holds more than ${ROUTINE_LIMITS.maxNameBytes} bytes.`, params: { problem: 'too_long' } });
    }
  }),
  task: zText({ shape: 'prose', max: ROUTINE_LIMITS.maxTaskBytes, measure: 'bytes', placeholders: true }),
  cron: z.string().max(200),
  post: z.enum(['always', 'when_changed']),
  services: z.array(z.string().max(64)).max(AGENT_RECIPE_LIMITS.connections),
});

const zCover = z.strictObject({
  title: zText({ max: AGENT_RECIPE_LIMITS.titleCharacters }),
  description: zText({ shape: 'prose', max: AGENT_RECIPE_LIMITS.descriptionCharacters }),
  does: z.array(zText({ max: AGENT_RECIPE_LIMITS.doesCharacters })).min(1).max(AGENT_RECIPE_LIMITS.does),
});

const zConnection = z.strictObject({
  service: z.string().regex(CATALOG_ID, 'Name a catalog service by its ID.'),
  required: z.boolean(),
});

const zPlaceholder = z.strictObject({
  to: z.literal('placeholder'),
  name: z.string().regex(PLACEHOLDER_NAME, 'Use lower-case letters, digits and underscores, starting with a letter.'),
});
const questionBase = {
  id: zId,
  label: zText({ max: LABEL_CHARACTERS }),
  hint: zText({ max: HINT_CHARACTERS }).exactOptional(),
};
const zQuestion = z.discriminatedUnion('kind', [
  z.strictObject({ ...questionBase, kind: z.literal('text'), default: zSubstitutedValue.exactOptional(), target: zPlaceholder }),
  z.strictObject({
    ...questionBase,
    kind: z.literal('number'),
    min: zFinite,
    max: zFinite,
    step: z.number().positive().exactOptional(),
    unit: z.enum(['currency', 'percent']).exactOptional(),
    default: zFinite,
    target: zPlaceholder,
  }),
  z.strictObject({
    ...questionBase,
    kind: z.literal('choice'),
    options: z.array(z.strictObject({ id: zId, label: zText({ max: LABEL_CHARACTERS }), value: zSubstitutedValue }))
      .min(2).max(OPTIONS_PER_CHOICE),
    default: z.string(),
    target: zPlaceholder,
  }),
  z.strictObject({
    ...questionBase,
    kind: z.literal('time'),
    default: z.strictObject({
      time: z.string().regex(CLOCK_TIME, 'Write a 24-hour HH:MM time.'),
      weekday: z.number().int().min(0).max(6).exactOptional(),
    }),
    target: z.strictObject({ to: z.literal('schedule.time'), scheduleId: zScheduleId }),
  }),
  z.strictObject({
    ...questionBase,
    kind: z.literal('toggle'),
    default: z.boolean(),
    target: z.discriminatedUnion('to', [
      z.strictObject({ to: z.literal('schedule.on'), scheduleId: zScheduleId }),
      z.strictObject({ to: z.literal('skill.on'), skill: zSkillName }),
    ]),
  }),
]);

const zSampleBlock = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), text: zText({ shape: 'prose', max: SAMPLE_TEXT_CHARACTERS }) }),
  z.strictObject({
    kind: z.literal('fields'),
    fields: z.array(z.strictObject({
      label: sampleLine(LABEL_CHARACTERS),
      value: sampleLine(SAMPLE_CELL_CHARACTERS),
      change: sampleLine(LABEL_CHARACTERS).exactOptional(),
      tone: zTone.exactOptional(),
    })).min(1).max(8),
  }),
  z.strictObject({
    kind: z.literal('table'),
    columns: z.array(sampleLine(LABEL_CHARACTERS)).min(1).max(AGENT_RECIPE_LIMITS.tableColumns),
    rows: z.array(z.array(sampleLine(SAMPLE_CELL_CHARACTERS))).min(1).max(AGENT_RECIPE_LIMITS.tableRows),
  }),
  z.strictObject({
    kind: z.literal('chart'),
    title: sampleLine(LABEL_CHARACTERS),
    labels: z.array(sampleLine(LABEL_CHARACTERS)).min(1).max(AGENT_RECIPE_LIMITS.chartValues),
    series: z.array(z.strictObject({
      name: sampleLine(LABEL_CHARACTERS),
      draw: z.enum(['bar', 'line']),
      values: z.array(zFinite).min(1).max(AGENT_RECIPE_LIMITS.chartValues),
    })).min(1).max(AGENT_RECIPE_LIMITS.chartSeries),
  }),
  z.strictObject({
    kind: z.literal('approval'),
    title: sampleLine(LABEL_CHARACTERS),
    rows: z.array(z.strictObject({ label: sampleLine(LABEL_CHARACTERS), value: sampleLine(SAMPLE_CELL_CHARACTERS) })).max(8),
    actions: z.array(sampleLine(40)).min(1).max(3),
  }),
]);

const zSample = z.strictObject({
  id: zId,
  scheduleId: zScheduleId.exactOptional(),
  blocks: z.array(zSampleBlock).min(1).max(AGENT_RECIPE_LIMITS.blocksPerSample),
});

/**
 * The recipe document. Every object is strict, so it has no field for a model,
 * a disabled Agent, an edit policy, an MCP or API connection, a repository,
 * an imported skill, a recipient, a personal note, a Channel, a time zone, or
 * a byline. The semantic rules are in `validateAgentRecipe`.
 */
export const agentRecipeSchema = z.strictObject({
  schemaVersion: z.literal(1),
  agent: zAgentSetup,
  handle: z.string().max(80).refine((handle) => normalizeAgentHandle(handle) === handle, {
    message: 'Write the handle as Slack keeps it: lower-case letters, digits, hyphens and underscores.',
    params: { problem: 'handle_not_canonical' },
  }),
  avatar: z.enum(DEFAULT_AGENT_AVATAR_NAMES),
  schedules: z.array(zSchedule).max(AGENT_RECIPE_LIMITS.schedules),
  cover: zCover,
  connections: z.array(zConnection).max(AGENT_RECIPE_LIMITS.connections),
  questions: z.array(zQuestion).max(AGENT_RECIPE_LIMITS.questions),
  samples: z.array(zSample).max(AGENT_RECIPE_LIMITS.samples),
});

export type AgentRecipe = z.infer<typeof agentRecipeSchema>;
export type AgentSetup = AgentRecipe['agent'];
export type Schedule = AgentRecipe['schedules'][number];
export type Cover = AgentRecipe['cover'];
export type Connection = AgentRecipe['connections'][number];
export type Question = AgentRecipe['questions'][number];
export type Placeholder = z.infer<typeof zPlaceholder>;
export type Sample = AgentRecipe['samples'][number];
export type SampleBlock = Sample['blocks'][number];
export type Tone = z.infer<typeof zTone>;
export type AvatarName = AgentRecipe['avatar'];

export type AgentRecipeValidation =
  | { valid: true; document: AgentRecipe }
  | { valid: false; problems: AgentRecipeProblem[] };

/** Every check on a document that needs no answers. Runs at every door: save, publish, serve, and Create. */
export function validateAgentRecipe(value: unknown): AgentRecipeValidation {
  let encoded: string | undefined;
  try {
    encoded = canonical(value);
  } catch {
    return { valid: false, problems: [{ path: '', code: 'shape', message: 'The document is not JSON.' }] };
  }
  if (Buffer.byteLength(encoded ?? '', 'utf8') > AGENT_RECIPE_LIMITS.documentBytes) {
    return {
      valid: false,
      problems: [{ path: '', code: 'too_large', message: `The document is larger than ${AGENT_RECIPE_LIMITS.documentBytes} bytes as canonical JSON.` }],
    };
  }
  const parsed = agentRecipeSchema.safeParse(value);
  if (!parsed.success) {
    return {
      valid: false,
      problems: parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        code: problemCodeOf(issue),
        message: issue.message,
      })),
    };
  }
  const problems = documentProblems(parsed.data);
  return problems.length ? { valid: false, problems } : { valid: true, document: parsed.data };
}

function problemCodeOf(issue: z.core.$ZodIssue): AgentRecipeProblemCode {
  const problem = issue.code === 'custom' ? (issue.params as { problem?: AgentRecipeProblemCode } | undefined)?.problem : undefined;
  if (problem) return problem;
  return issue.code === 'too_big' && issue.origin === 'string' ? 'too_long' : 'shape';
}

/** Where placeholders may appear: the texts that compile substitutes. Each reaches Slack through the Agent. */
interface TemplateText {
  path: string;
  text: string;
}

function templateTexts(document: AgentRecipe): TemplateText[] {
  return [
    { path: 'agent.instructions', text: document.agent.instructions },
    ...document.agent.skills.map((skill, index) => ({ path: `agent.skills.${index}.body`, text: skill.body })),
    ...document.schedules.map((schedule, index) => ({ path: `schedules.${index}.task`, text: schedule.task })),
  ];
}

function placeholderNames(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER_TOKEN)].map((match) => match[1]!);
}

interface ClockTime { hour: number; minute: number; weekday?: number }

function timedCron(cron: string): ClockTime | undefined {
  const match = TIMED_CRON.exec(cron);
  if (!match) return undefined;
  return {
    minute: Number(match[1]),
    hour: Number(match[2]),
    ...(match[3] === '*' ? {} : { weekday: Number(match[3]) }),
  };
}

function catalogPreset(service: string): ConnectorCatalogPreset | undefined {
  const preset = resolveConnectorCatalogPreset(service);
  return preset?.id === service ? preset : undefined;
}

function documentProblems(document: AgentRecipe): AgentRecipeProblem[] {
  const problems: AgentRecipeProblem[] = [];
  const problem = (path: string, code: AgentRecipeProblemCode, message: string) => problems.push({ path, code, message });
  const duplicates = (path: string, ids: readonly string[]) => {
    const seen = new Set<string>();
    ids.forEach((id, index) => {
      if (seen.has(id)) problem(`${path}.${index}`, 'duplicate_id', `${id} appears more than once.`);
      seen.add(id);
    });
  };

  duplicates('agent.skills', document.agent.skills.map(({ name }) => name));
  duplicates('schedules', document.schedules.map(({ id }) => id));
  duplicates('connections', document.connections.map(({ service }) => service));
  duplicates('questions', document.questions.map(({ id }) => id));
  duplicates('samples', document.samples.map(({ id }) => id));

  const skills = new Set(document.agent.skills.map(({ name }) => name));
  const schedules = new Map(document.schedules.map((schedule) => [schedule.id, schedule]));
  const services = new Set(document.connections.map(({ service }) => service));

  document.connections.forEach(({ service }, index) => {
    if (!catalogPreset(service)) {
      problem(`connections.${index}.service`, 'not_in_catalog', `${service} is not the ID of a service in Chickpea's catalog.`);
    }
  });
  document.schedules.forEach((schedule, index) => {
    try {
      parseRoutineSchedule(JSON.stringify({ version: 1, kind: 'cron', expression: schedule.cron }));
    } catch {
      problem(`schedules.${index}.cron`, 'cron_invalid', 'Write a five-field cron with single spaces and upper-case names, such as 0 9 * * MON-FRI.');
    }
    schedule.services.forEach((service, serviceIndex) => {
      if (!services.has(service)) {
        problem(`schedules.${index}.services.${serviceIndex}`, 'unknown_reference', `${service} is not one of the recipe's connections.`);
      }
    });
    if (new Set(schedule.services).size !== schedule.services.length) {
      problem(`schedules.${index}.services`, 'duplicate_id', 'A service appears more than once.');
    }
  });
  document.samples.forEach((sample, index) => {
    if (sample.scheduleId !== undefined && !schedules.has(sample.scheduleId)) {
      problem(`samples.${index}.scheduleId`, 'unknown_reference', `${sample.scheduleId} is not one of the recipe's schedules.`);
    }
    sample.blocks.forEach((block, blockIndex) => {
      const at = `samples.${index}.blocks.${blockIndex}`;
      if (block.kind === 'table' && block.rows.some((row) => row.length !== block.columns.length)) {
        problem(`${at}.rows`, 'sample_shape', 'Every row holds one cell per column.');
      }
      if (block.kind === 'chart' && block.series.some(({ values }) => values.length !== block.labels.length)) {
        problem(`${at}.series`, 'sample_shape', 'Every series holds one value per label.');
      }
    });
  });

  // Targets: one question per placeholder, per schedule time, per schedule toggle, per skill toggle.
  const targets = new Map<string, number>();
  const placeholderQuestions = new Map<string, Question>();
  document.questions.forEach((question, index) => {
    const at = `questions.${index}`;
    const target = question.target;
    const key = target.to === 'placeholder' ? `placeholder:${target.name}`
      : target.to === 'skill.on' ? `skill.on:${target.skill}`
      : `${target.to}:${target.scheduleId}`;
    if (targets.has(key)) problem(`${at}.target`, 'duplicate_target', `Question ${questionIdAt(document, targets.get(key)!)} already sets this.`);
    else targets.set(key, index);

    if (target.to === 'placeholder') {
      placeholderQuestions.set(target.name, question);
      if ((BUILT_IN_PLACEHOLDERS as readonly string[]).includes(target.name) || target.name.endsWith(SCHEDULE_TIME_SUFFIX)) {
        problem(`${at}.target.name`, 'reserved_placeholder', `${target.name} is a built-in placeholder or has the form of one.`);
      }
    } else if (target.to === 'skill.on') {
      if (!skills.has(target.skill)) problem(`${at}.target.skill`, 'unknown_reference', `${target.skill} is not one of the recipe's skills.`);
    } else if (!schedules.has(target.scheduleId)) {
      problem(`${at}.target.scheduleId`, 'unknown_reference', `${target.scheduleId} is not one of the recipe's schedules.`);
    }

    if (question.kind === 'number') {
      if (question.min > question.max) problem(`${at}.min`, 'default_invalid', 'min is larger than max.');
      if (question.default < question.min || question.default > question.max) {
        problem(`${at}.default`, 'default_invalid', 'The default lies outside min and max.');
      }
    } else if (question.kind === 'choice') {
      const ids = question.options.map(({ id }) => id);
      duplicates(`${at}.options`, ids);
      if (!ids.includes(question.default)) problem(`${at}.default`, 'default_invalid', 'The default names none of the options.');
    } else if (question.kind === 'time') {
      const schedule = schedules.get(question.target.scheduleId);
      const timed = schedule && timedCron(schedule.cron);
      if (schedule && !timed) {
        problem(`${at}.target.scheduleId`, 'time_target', 'A time question sets only a schedule whose cron names one minute and one hour, every day or on one weekday, such as 0 9 * * 1.');
      } else if (timed) {
        const asked = parseClockTime(question.default.time, question.default.weekday);
        if (asked.hour !== timed.hour || asked.minute !== timed.minute || asked.weekday !== timed.weekday) {
          problem(`${at}.default`, 'time_target', 'The default must be the schedule\'s own time, with its weekday exactly when its cron has one.');
        }
      }
    }
  });

  // Placeholders: each one is a built-in or has exactly one question, and every placeholder question is used.
  const texts = templateTexts(document);
  const used = new Set<string>();
  for (const { path, text } of texts) {
    for (const name of placeholderNames(text)) {
      used.add(name);
      const unknown = placeholderQuestions.has(name) ? undefined : builtInProblem(document, name);
      if (unknown) problem(path, 'unknown_placeholder', unknown);
    }
  }
  document.questions.forEach((question, index) => {
    if (question.target.to === 'placeholder' && !used.has(question.target.name)) {
      problem(`questions.${index}.target.name`, 'unused_question', `Nothing uses {{${question.target.name}}}.`);
    }
  });

  // A template must not form a live Slack sequence with a value, whatever the value is.
  for (const { path, text } of texts) {
    if (formsWithProbes(document, text)) {
      problem(path, 'forms_mention', 'A placeholder here sits inside <…> or after a word-initial @, so a value would form a Slack mention or link.');
    }
  }
  return problems;
}

function questionIdAt(document: AgentRecipe, index: number): string {
  return document.questions[index]?.id ?? String(index);
}

/** Undefined when `name` is a built-in this document may use, or why it is not. */
function builtInProblem(document: AgentRecipe, name: string): string | undefined {
  if (name === 'workspace_name' || name === 'agent_name') return undefined;
  if (name === 'channel_name') {
    return document.schedules.length ? undefined : '{{channel_name}} needs a schedule, since only then is a Channel asked.';
  }
  if (name.endsWith(SCHEDULE_TIME_SUFFIX)) {
    const schedule = document.schedules.find(({ id }) => `${id}${SCHEDULE_TIME_SUFFIX}` === name);
    if (schedule && timedCron(schedule.cron)) return undefined;
    if (schedule) return `{{${name}}} needs a schedule whose cron names one minute and one hour.`;
  }
  return `{{${name}}} has no question and is not a built-in.`;
}

/**
 * Whether the template forms a live sequence with probe values: any one
 * letter, and for a choice each of its option values.
 */
function formsWithProbes(document: AgentRecipe, text: string): boolean {
  const names = [...new Set(placeholderNames(text))];
  if (!names.length) return false;
  const probe = (choice?: { name: string; value: string }) => substitute(text, (name) => ({
    text: choice?.name === name ? choice.value : 'x',
    source: { kind: 'answer', questionId: name },
  }));
  if (formedSequence(probe())) return true;
  for (const question of document.questions) {
    if (question.kind !== 'choice' || !names.includes(question.target.name)) continue;
    for (const option of question.options) {
      if (formedSequence(probe({ name: question.target.name, value: option.value }))) return true;
    }
  }
  return false;
}

// Substitution.

/** A substituted value and where it came from. */
type Value = { text: string; source: ValueSource };

type ValueSource =
  | { kind: 'answer'; questionId: string }
  | { kind: 'name' }
  | { kind: 'workspace' }
  | { kind: 'channel' }
  | { kind: 'schedule_time'; scheduleId: string };

interface Substituted {
  text: string;
  /** Where each substituted value lies in `text`, `[start, end)`. */
  spans: Array<{ start: number; end: number; source: ValueSource }>;
}

/**
 * One pass over the original text: each placeholder is replaced once, and
 * text a value supplied is never scanned again.
 */
function substitute(text: string, valueOf: (name: string) => Value): Substituted {
  let out = '';
  let from = 0;
  const spans: Substituted['spans'] = [];
  for (const match of text.matchAll(PLACEHOLDER_TOKEN)) {
    const value = valueOf(match[1]!);
    out += text.slice(from, match.index);
    spans.push({ start: out.length, end: out.length + value.text.length, source: value.source });
    out += value.text;
    from = match.index + match[0].length;
  }
  return { text: out + text.slice(from), spans };
}

/**
 * The first substituted value that takes part in a live Slack sequence: a
 * `<…>` control sequence (a mention, a Channel link, a special mention, a
 * date, or a link), or a word-initial `@` word. A sequence in the template
 * alone is not one a value formed.
 */
function formedSequence({ text, spans }: Substituted): ValueSource | undefined {
  const touching = (start: number, end: number) => spans.find((span) => span.start < end && start < span.end)?.source;
  for (let open = text.indexOf('<'); open !== -1; open = text.indexOf('<', open + 1)) {
    const next = text[open + 1];
    if (next === undefined || /\s/.test(next)) continue;
    const close = text.indexOf('>', open + 1);
    if (close === -1) break;
    const inner = text.slice(open + 1, close);
    if (inner.includes('<') || LINE_BREAK.test(inner)) continue;
    const source = touching(open, close + 1);
    if (source) return source;
  }
  for (const match of text.matchAll(WORD_INITIAL_AT_GLOBAL)) {
    let start = match.index;
    while (start > 0 && text[start - 1] === '_') start -= 1;
    const word = /[\p{L}\p{N}_-]*/uy;
    word.lastIndex = match.index + 1;
    const end = match.index + 1 + (word.exec(text)?.[0].length ?? 0);
    const source = touching(Math.max(0, start - 1), end);
    if (source) return source;
  }
  return undefined;
}

// Compile.

export type AgentRecipeAnswer = string | number | boolean;
/** Answers by question ID: text, a choice's option ID, or a time answer as a string; a number; a toggle as a boolean. */
export type AgentRecipeAnswers = Readonly<Record<string, AgentRecipeAnswer>>;

export interface AgentRecipeCompileInput {
  document: unknown;
  answers: AgentRecipeAnswers;
  name: string;
  avatar: string;
  workspaceName: string;
  /** Asked, and then required, only when the recipe has a schedule. */
  channel?: { id: string; name: string };
  /** Any spelling `Intl.DateTimeFormat` accepts; the result holds the runtime's resolved name. */
  timeZone: string;
}

/**
 * The setup that waits on the Agent (`AgentPendingSetup` in the design note).
 * Storage adds the activation of a start; compile never writes one.
 */
export interface AgentPendingSetup {
  version: 1;
  channelId?: string;
  services: Array<{ service: string; required: boolean }>;
  schedules: Array<{
    key: string;
    name: string;
    task: string;
    cron: string;
    timezone: string;
    post: 'always' | 'when_changed';
    services: string[];
  }>;
}

/** The Agent Create makes: enabled, the workspace's default model, and only its creator talks to it until it joins a Channel. */
export interface AgentRecipeCompiledAgent {
  name: string;
  handle: string;
  avatar: AvatarName;
  description?: string;
  instructions: string;
  skills: Array<{ name: string; description: string; instructions: string }>;
  enabled: true;
  editPolicy: 'creator_and_admins';
  unplacedDmAccess: 'creator_only';
}

export interface AgentRecipeCompiled {
  agent: AgentRecipeCompiledAgent;
  pendingSetup: AgentPendingSetup;
}

export type AgentRecipeRefusalReason =
  | AgentRecipeValueRefusal
  | 'invalid'
  | 'unknown'
  | 'not_asked'
  | 'too_large'
  | 'forms_mention'
  | 'exceeds_limit';

export interface AgentRecipeRefusal {
  /**
   * What to change: `answers.<questionId>`, `answers`, `name`, `avatar`,
   * `channel`, `timeZone`, or `document`. A compiled part that breaks a write
   * limit is named by its place: `agent`, or `schedules.<scheduleId>`.
   */
  input: string;
  reason: AgentRecipeRefusalReason;
}

export type AgentRecipeCompileResult =
  | { ok: true; compiled: AgentRecipeCompiled; answersDigest: string; compiledDigest: string }
  | { ok: false; refusals: AgentRecipeRefusal[]; problems?: AgentRecipeProblem[] };

/**
 * The Agent and the waiting setup Create would execute for these answers. A
 * pure function: it reads no clock, store, or network. Every answer is
 * checked; an answer that is present and invalid is refused, never replaced
 * by its default.
 */
export function compileAgentRecipe(input: AgentRecipeCompileInput): AgentRecipeCompileResult {
  const validation = validateAgentRecipe(input.document);
  if (!validation.valid) return { ok: false, refusals: [{ input: 'document', reason: 'invalid' }], problems: validation.problems };
  const document = validation.document;
  const refusals: AgentRecipeRefusal[] = [];
  const refuse = (at: string, reason: AgentRecipeRefusalReason) => refusals.push({ input: at, reason });

  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const nameRefusal = agentNameRefusal(document, name);
  if (nameRefusal) refuse('name', nameRefusal);
  // The store's own rule for a user Agent (`validateUserAgent`): a name or a
  // handle Chickpea keeps for itself. Refused here, so a review never passes
  // what Create refuses. The Agent's ID is Create's to pick, and is not checked.
  if (!nameRefusal && reservedAgentIdentityField({ id: '', name })) refuse('name', 'invalid');
  if (reservedAgentIdentityField({ id: '', name: '', handle: document.handle })) refuse('document', 'invalid');
  if (!(DEFAULT_AGENT_AVATAR_NAMES as readonly string[]).includes(input.avatar)) refuse('avatar', 'invalid');
  const timeZone = resolveRecipeTimeZone(input.timeZone);
  if (timeZone === undefined) refuse('timeZone', 'invalid');

  let channel: { id: string; name: string } | undefined;
  if (document.schedules.length === 0) {
    if (input.channel !== undefined) refuse('channel', 'not_asked');
  } else if (input.channel === undefined) {
    refuse('channel', 'required');
  } else {
    const channelName = typeof input.channel.name === 'string' ? input.channel.name.trim() : '';
    const channelRefusal = typeof input.channel.id === 'string' && CHANNEL_ID.test(input.channel.id)
      ? valueRefusal(channelName, CHANNEL_NAME_CHARACTERS)
      : 'invalid';
    if (channelRefusal) refuse('channel', channelRefusal);
    else channel = { id: input.channel.id, name: channelName };
  }

  const answers = readAnswers(document, input.answers, refuse);
  if (refusals.length || !answers || timeZone === undefined) return { ok: false, refusals };

  const workspaceName = typeof input.workspaceName === 'string' ? input.workspaceName.trim() : '';
  let workspace = valueRefusal(workspaceName, AGENT_RECIPE_LIMITS.answerCharacters) ? WORKSPACE_FALLBACK : workspaceName;
  let compiled = compileWith(document, answers, { name, workspace, channel, timeZone });
  if ('formedBy' in compiled && compiled.formedBy.kind === 'workspace') {
    workspace = WORKSPACE_FALLBACK;
    compiled = compileWith(document, answers, { name, workspace, channel, timeZone });
  }
  if ('formedBy' in compiled) return { ok: false, refusals: [{ input: sourceInput(document, compiled.formedBy), reason: 'forms_mention' }] };
  if ('refusals' in compiled) return { ok: false, refusals: compiled.refusals };

  const result: AgentRecipeCompiled = {
    agent: {
      name,
      handle: document.handle,
      avatar: input.avatar,
      ...(document.agent.description === undefined ? {} : { description: document.agent.description }),
      instructions: compiled.instructions,
      skills: compiled.skills,
      enabled: true,
      editPolicy: 'creator_and_admins',
      unplacedDmAccess: 'creator_only',
    },
    pendingSetup: {
      version: 1,
      ...(channel ? { channelId: channel.id } : {}),
      services: document.connections.map(({ service, required }) => ({ service, required })),
      schedules: compiled.schedules,
    },
  };
  const limit = writeLimitRefusal(result);
  if (limit) return { ok: false, refusals: [limit] };
  return {
    ok: true,
    compiled: result,
    answersDigest: agentRecipeAnswersDigest({
      answers: answers.normalized,
      name,
      avatar: input.avatar,
      ...(channel ? { channelId: channel.id } : {}),
      timeZone,
    }),
    compiledDigest: agentRecipeCompiledDigest(result),
  };
}

/** create_agent's name limit, and the Slack rules too when `{{agent_name}}` puts the name in text the Agent reads. */
function agentNameRefusal(document: AgentRecipe, name: string): AgentRecipeValueRefusal | undefined {
  if (name.length > AGENT_NAME_UNITS) return 'too_long';
  const substituted = templateTexts(document).some(({ text }) => placeholderNames(text).includes('agent_name'));
  return valueRefusal(name, Number.POSITIVE_INFINITY, substituted);
}

interface ReadAnswers {
  /** The answers as the member gave them, text trimmed and empty text dropped: what the answers digest covers. */
  normalized: Record<string, AgentRecipeAnswer>;
  /** Each placeholder question's value, defaults applied. */
  values: Map<string, string>;
  /** Each timed schedule's time, defaults applied. */
  times: Map<string, ClockTime>;
  /** Schedules and skills the member left on. */
  scheduleOn: Map<string, boolean>;
  skillOn: Map<string, boolean>;
}

function readAnswers(
  document: AgentRecipe,
  answers: unknown,
  refuse: (at: string, reason: AgentRecipeRefusalReason) => void,
): ReadAnswers | undefined {
  if (!isRecord(answers)) {
    refuse('answers', 'invalid');
    return undefined;
  }
  let encoded: string;
  try {
    encoded = canonical(answers) ?? '';
  } catch {
    refuse('answers', 'invalid');
    return undefined;
  }
  if (Buffer.byteLength(encoded, 'utf8') > AGENT_RECIPE_LIMITS.answersBytes) {
    refuse('answers', 'too_large');
    return undefined;
  }
  const questions = new Map(document.questions.map((question) => [question.id, question]));
  for (const id of Object.keys(answers)) if (!questions.has(id)) refuse(`answers.${id}`, 'unknown');

  const read: ReadAnswers = { normalized: {}, values: new Map(), times: new Map(), scheduleOn: new Map(), skillOn: new Map() };
  for (const schedule of document.schedules) {
    const timed = timedCron(schedule.cron);
    if (timed) read.times.set(schedule.id, timed);
  }
  for (const question of document.questions) {
    const at = `answers.${question.id}`;
    const given = Object.hasOwn(answers, question.id) ? answers[question.id] : undefined;
    switch (question.kind) {
      case 'text': {
        if (given !== undefined && typeof given !== 'string') { refuse(at, 'invalid'); break; }
        const trimmed = given?.trim() ?? '';
        if (trimmed) {
          const refusal = valueRefusal(trimmed, AGENT_RECIPE_LIMITS.answerCharacters);
          if (refusal) { refuse(at, refusal); break; }
          read.normalized[question.id] = trimmed;
        }
        const value = trimmed || question.default;
        if (value === undefined) { refuse(at, 'required'); break; }
        read.values.set(question.target.name, value);
        break;
      }
      case 'number': {
        if (given !== undefined && (typeof given !== 'number' || !Number.isFinite(given) || given < question.min || given > question.max)) {
          refuse(at, 'invalid');
          break;
        }
        if (given !== undefined) read.normalized[question.id] = given;
        read.values.set(question.target.name, plainDecimal(given ?? question.default));
        break;
      }
      case 'choice': {
        if (given !== undefined && typeof given !== 'string') { refuse(at, 'invalid'); break; }
        const option = question.options.find(({ id }) => id === (given ?? question.default));
        if (!option) { refuse(at, 'invalid'); break; }
        if (given !== undefined) read.normalized[question.id] = given;
        read.values.set(question.target.name, option.value);
        break;
      }
      case 'time': {
        if (given !== undefined && typeof given !== 'string') { refuse(at, 'invalid'); break; }
        const timed = read.times.get(question.target.scheduleId);
        const asked = given === undefined
          ? parseClockTime(question.default.time, question.default.weekday)
          : parseTimeAnswer(given);
        if (!timed || !asked || (asked.weekday === undefined) !== (timed.weekday === undefined)) { refuse(at, 'invalid'); break; }
        if (given !== undefined) read.normalized[question.id] = given;
        read.times.set(question.target.scheduleId, asked);
        break;
      }
      case 'toggle': {
        if (given !== undefined && typeof given !== 'boolean') { refuse(at, 'invalid'); break; }
        if (given !== undefined) read.normalized[question.id] = given;
        const on = given ?? question.default;
        if (question.target.to === 'schedule.on') read.scheduleOn.set(question.target.scheduleId, on);
        else read.skillOn.set(question.target.skill, on);
        break;
      }
    }
  }
  return read;
}

function parseClockTime(time: string, weekday: number | undefined): ClockTime {
  const [hour, minute] = time.split(':').map(Number);
  return { hour: hour!, minute: minute!, ...(weekday === undefined ? {} : { weekday }) };
}

function parseTimeAnswer(answer: string): ClockTime | undefined {
  const match = TIME_ANSWER.exec(answer);
  if (!match) return undefined;
  return parseClockTime(`${match[1]}:${match[2]}`, match[3] === undefined ? undefined : Number(match[3]));
}

/** "9:00 AM": the local time, in the 12-hour form `{{<scheduleId>_time}}` writes. */
function twelveHourTime({ hour, minute }: ClockTime): string {
  return `${((hour + 11) % 12) + 1}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** A number as a plain decimal: no grouping, no exponent. */
function plainDecimal(value: number): string {
  const text = String(value);
  const match = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!match) return text;
  const [, sign, lead, fraction = '', exponent] = match;
  const digits = `${lead}${fraction}`;
  const point = 1 + Number(exponent);
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${'0'.repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

type CompiledParts =
  | { instructions: string; skills: AgentRecipeCompiledAgent['skills']; schedules: AgentPendingSetup['schedules'] }
  | { formedBy: ValueSource }
  | { refusals: AgentRecipeRefusal[] };

function compileWith(
  document: AgentRecipe,
  answers: ReadAnswers,
  context: { name: string; workspace: string; channel: { id: string; name: string } | undefined; timeZone: string },
): CompiledParts {
  const valueOf = (placeholder: string): Value => {
    const question = document.questions.find(({ target }) => target.to === 'placeholder' && target.name === placeholder);
    if (question) return { text: answers.values.get(placeholder)!, source: { kind: 'answer', questionId: question.id } };
    if (placeholder === 'agent_name') return { text: context.name, source: { kind: 'name' } };
    if (placeholder === 'workspace_name') return { text: context.workspace, source: { kind: 'workspace' } };
    if (placeholder === 'channel_name') return { text: context.channel!.name, source: { kind: 'channel' } };
    const scheduleId = placeholder.slice(0, -SCHEDULE_TIME_SUFFIX.length);
    return { text: twelveHourTime(answers.times.get(scheduleId)!), source: { kind: 'schedule_time', scheduleId } };
  };
  const refusals: AgentRecipeRefusal[] = [];
  /** The text with every value in it, or the value that formed a live sequence. `place` names it in a refusal. */
  const fill = (text: string, place: string): string | ValueSource => {
    const substituted = substitute(text, valueOf);
    const formedBy = formedSequence(substituted);
    if (formedBy) return formedBy;
    const left = substituted.text.indexOf('{{');
    if (left !== -1) {
      const source = substituted.spans.find(({ start, end }) => start <= left + 1 && left <= end)?.source;
      refusals.push({ input: source ? sourceInput(document, source) : 'document', reason: 'placeholder' });
    } else if (contentIssue(substituted.text)) {
      // Each value and the template passed alone; together they spell a credential or an ID.
      refusals.push({ input: place, reason: 'sensitive' });
    }
    return substituted.text;
  };

  const instructions = fill(document.agent.instructions, 'agent');
  if (typeof instructions !== 'string') return { formedBy: instructions };
  const skills: AgentRecipeCompiledAgent['skills'] = [];
  for (const skill of document.agent.skills) {
    if (answers.skillOn.get(skill.name) === false) continue;
    const body = fill(skill.body, 'agent');
    if (typeof body !== 'string') return { formedBy: body };
    skills.push({ name: skill.name, description: skill.description, instructions: body });
  }
  const schedules: AgentPendingSetup['schedules'] = [];
  for (const schedule of document.schedules) {
    if (answers.scheduleOn.get(schedule.id) === false) continue;
    const task = fill(schedule.task, `schedules.${schedule.id}`);
    if (typeof task !== 'string') return { formedBy: task };
    const time = timedCron(schedule.cron) && answers.times.get(schedule.id);
    const cron = time ? `${time.minute} ${time.hour} * * ${time.weekday ?? '*'}` : schedule.cron;
    const stored = storedSchedule(schedule, task, cron, context.timeZone);
    if (!stored) {
      refusals.push({ input: `schedules.${schedule.id}`, reason: 'exceeds_limit' });
      continue;
    }
    schedules.push({ key: schedule.id, ...stored, timezone: context.timeZone, post: schedule.post, services: [...schedule.services] });
  }
  if (refusals.length) return { refusals };
  return { instructions, skills, schedules };
}

/** The schedule as the routine store would keep it, or undefined when a stored limit refuses it. */
function storedSchedule(schedule: Schedule, task: string, cron: string, timeZone: string): { name: string; task: string; cron: string } | undefined {
  try {
    const projection = normalizeRoutineSchedule(cron, timeZone, CRON_CHECK_FROM);
    const definition = validateRoutineDefinition({
      name: schedule.name,
      description: '',
      taskText: task,
      triggerKind: 'schedule',
      scheduleInput: cron,
      scheduleJson: projection.scheduleJson,
      timezone: timeZone,
      outputPolicy: schedule.post === 'always' ? 'post' : 'post_on_change',
      authorityMode: 'live_channel_v1',
    });
    if (projection.schedule.expression !== cron) return undefined;
    return { name: definition.name, task: definition.taskText, cron };
  } catch {
    return undefined;
  }
}

/** The compiled Agent against create_agent's own input limits and write rules, after substitution. */
function writeLimitRefusal(compiled: AgentRecipeCompiled): AgentRecipeRefusal | undefined {
  const { agent } = compiled;
  const checked = createAgentInputSchema.pick({
    name: true,
    handle: true,
    description: true,
    instructions: true,
    skills: true,
    avatar: true,
  }).safeParse({
    name: agent.name,
    handle: agent.handle,
    ...(agent.description === undefined ? {} : { description: agent.description }),
    instructions: agent.instructions,
    skills: agent.skills,
    avatar: agent.avatar,
  });
  if (!checked.success || skillsWriteProblem(agent.skills) !== undefined) return { input: 'agent', reason: 'exceeds_limit' };
  return undefined;
}

function sourceInput(document: AgentRecipe, source: ValueSource): string {
  switch (source.kind) {
    case 'answer':
      return `answers.${source.questionId}`;
    case 'name':
      return 'name';
    case 'channel':
      return 'channel';
    case 'workspace':
      return 'document';
    case 'schedule_time': {
      const question = document.questions.find(({ target }) => target.to === 'schedule.time' && target.scheduleId === source.scheduleId);
      return question ? `answers.${question.id}` : 'document';
    }
  }
}

// Digests: SHA-256 over a domain tag and canonical JSON, so equal content has one digest and no two kinds share one.

/**
 * Canonical JSON: no white space, and each object's keys in UTF-16 code unit
 * order. `canonicalJson` in contracts.ts orders keys by the host's locale, and
 * a digest must be the same on every host.
 */
function canonical(value: unknown): string | undefined {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([, member]) => member !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, member]) => [key, sortKeys(member)]));
}

function taggedDigest(tag: string, value: unknown): string {
  return createHash('sha256').update(`chickpea.agent-recipe.${tag}.v1\n${canonical(value)}`).digest('hex');
}

/** The document's digest: what a publish confirmation and a conditional write bind. */
export function agentRecipeDigest(document: AgentRecipe): string {
  return taggedDigest('document', document);
}

/** The review's inputs: the normalized answers, the name, the avatar, the Channel, and the time zone by its resolved name. */
export function agentRecipeAnswersDigest(input: {
  answers: Readonly<Record<string, AgentRecipeAnswer>>;
  name: string;
  avatar: string;
  channelId?: string;
  timeZone: string;
}): string {
  return taggedDigest('answers', { ...input, timeZone: resolveRecipeTimeZone(input.timeZone) ?? input.timeZone });
}

/** Exactly what Create executes. */
export function agentRecipeCompiledDigest(compiled: AgentRecipeCompiled): string {
  return taggedDigest('compiled', compiled);
}

/**
 * What Create's replay record binds: the whole request except its request ID,
 * as it was sent. A repeat of a request ID with another digest is a conflict.
 */
export function agentRecipeCreatePayloadDigest(request: {
  document: AgentRecipe;
  answers: Readonly<Record<string, AgentRecipeAnswer>>;
  name: string;
  avatar: string;
  channelId?: string;
  timeZone: string;
  compiledDigest: string;
  expiresAt: number;
}): string {
  const { document, answers, name, avatar, channelId, timeZone, compiledDigest, expiresAt } = request;
  return taggedDigest('create', { document, answers, name, avatar, channelId, timeZone, compiledDigest, expiresAt });
}

// Time zones.

/** The zones a member chooses from: `UTC`, then the runtime's own list. */
export function recipeTimeZones(): string[] {
  return ['UTC', ...Intl.supportedValuesOf('timeZone').filter((zone) => zone !== 'UTC')];
}

/**
 * The runtime's own name for a zone, which is what compile stores and the
 * digests cover, so a legacy and a canonical spelling of one zone are one
 * value. Undefined when `Intl.DateTimeFormat` refuses the zone.
 */
export function resolveRecipeTimeZone(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > TIME_ZONE_UNITS) return undefined;
  if (value === 'UTC') return value;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

export function isRecipeTimeZone(value: unknown): value is string {
  return resolveRecipeTimeZone(value) !== undefined;
}

/** Where the list starts: the member's Slack zone by its resolved name when the list holds it, or `UTC`. */
export function initialRecipeTimeZone(profileZone: string | undefined): string {
  const resolved = resolveRecipeTimeZone(profileZone);
  return resolved !== undefined && recipeTimeZones().includes(resolved) ? resolved : 'UTC';
}

// What a connection allows, from the catalog preset's policy alone.

export interface EnforcedConnectionFacts {
  service: string;
  name: string;
  description: string;
  /** The OAuth scopes Chickpea requests at sign-in, and the wider set it requests when the member chooses editing. */
  oauthScopes?: { requested: string[]; whenEditing?: string[] };
  /** No tool works until a person chooses on the Agent's page which tools it may use. */
  toolsReviewed?: true;
  /** The only requests the connection sends: these methods, to these hosts and path prefixes. A host the member names at setup is a template. */
  requests?: { methods: string[]; hosts: string[]; pathPrefixes: string[]; hostChosenAtSetup?: true };
  /** The only actions the connection offers, from Chickpea's catalog, each one that only reads or one that can change data. */
  actions?: Array<{ name: string; access: 'read' | 'write' }>;
}

/**
 * The facts a recipe page may state about a catalog service, derived only
 * from what Core enforces for its preset. A preset with none gets its name and
 * description. Undefined for anything that is not a canonical catalog ID.
 */
export function enforcedConnectionFacts(service: string): EnforcedConnectionFacts | undefined {
  const preset = catalogPreset(service);
  if (!preset) return undefined;
  const facts: EnforcedConnectionFacts = { service: preset.id, name: preset.name, description: preset.description };
  if ('managedToolkit' in preset) {
    const actions = MANAGED_CONNECTOR_CATALOG.capabilities(preset.managedToolkit, 'write')
      .map(({ toolName, accessLane }) => ({ name: toolName, access: accessLane }));
    return actions.length ? { ...facts, actions } : facts;
  }
  if (preset.url !== undefined && preset.auth) {
    const { auth } = preset;
    if (auth.kind === 'oauth' && auth.scope) {
      const requested = scopes(auth.scope);
      facts.oauthScopes = auth.writeScope ? { requested, whenEditing: scopes(auth.writeScope) } : { requested };
    }
    if (isMcpToolReviewRequired({ presetId: preset.id, toolAccessMode: preset.toolAccessMode, url: preset.url })) {
      facts.toolsReviewed = true;
    }
  }
  if ('api' in preset && preset.api) {
    const { api } = preset;
    facts.requests = {
      methods: [...api.methods],
      hosts: [...api.hosts],
      pathPrefixes: [...api.pathPrefixes ?? []],
      ...(api.hostTemplate ? { hostChosenAtSetup: true as const } : {}),
    };
  }
  return facts;
}

function scopes(value: string): string[] {
  return value.split(/\s+/).filter(Boolean);
}
