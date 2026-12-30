import { resolveProfileSkills } from '../config/profile-skills.ts';
import { AGENT_AUTHORING_SKILL_NAME } from '../management/agent-authoring/index.ts';
import { readText, type ApprovedReadCatalog } from '../sandbox/antigravity/read-catalog.ts';
import { screenedReads, type ScreenPolicy } from '../sandbox/antigravity/screened-reads.ts';
import type { RuntimePlanSkillV2 } from './runtime-plan.ts';

export const ACTIVATE_SKILL = 'activate_skill';

function unavailable(): never {
  throw new Error('Skill unavailable.');
}

// The plan has already removed disabled skills. Apply the same validation
// and reserved name as ordinary turns. A stored skill is one inline body,
// with no resource files. Never load a prefix of its instructions.
export function wholeTurnSkills(skills: readonly RuntimePlanSkillV2[]) {
  const definitions = resolveProfileSkills(skills.map(skill => ({ ...skill, enabled: true })), {
    reservedNames: [AGENT_AUTHORING_SKILL_NAME],
  });
  return definitions.flatMap(skill => 'instructions' in skill && readText(skill.instructions) ? [skill] : []);
}

export function wholeTurnSkillReaders({ skills, authorized, execute, screen }: ScreenPolicy & {
  skills: readonly RuntimePlanSkillV2[];
}): ApprovedReadCatalog {
  const contents = new Map(wholeTurnSkills(skills).map(skill => [skill.name, skill.instructions]));
  const tools = contents.size ? [{
    name: ACTIVATE_SKILL,
    description: 'Load the full instructions for one listed Agent skill before performing work that matches its description.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['name'],
      properties: { name: { type: 'string', enum: [...contents.keys()] } },
    },
  }] : [];
  return screenedReads({
    authorized, execute,
    async screen(call) {
      const { raw } = call;
      const decision = await screen(call);
      if (decision.output !== raw) return unavailable();
      return { ...decision, output: raw };
    },
  }, unavailable, tools, (tool, args) => {
    if (tool !== ACTIVATE_SKILL || Object.keys(args).length !== 1 || !Object.hasOwn(args, 'name')) return;
    const { name } = args;
    if (typeof name !== 'string') return;
    const instructions = contents.get(name);
    if (!instructions) return;
    return {
      args: Object.freeze({ name }), extra: {},
      async run() { return instructions; },
    };
  });
}
