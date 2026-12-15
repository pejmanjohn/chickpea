/**
 * What a practice run or schedule preview tells the Agent about code. Its
 * repositories and coding workspace are read-only there
 * (runtimePlanRepositoryAccess), and it has no coding worker. Kept apart from
 * test-turn.ts so admission reads it without the agent's imports.
 */
import type { RuntimePlanV2 } from './runtime-plan.ts';

/** `workspace`: a coding workspace and the repository shell; `repositories`: the shell only. */
export type PracticeCodeAccess = 'workspace' | 'repositories' | 'none';

export function practiceCodeAccess(plan: Pick<RuntimePlanV2, 'codingWorkspace' | 'repositories'>): PracticeCodeAccess {
  if (plan.codingWorkspace) return 'workspace';
  return plan.repositories.length > 0 ? 'repositories' : 'none';
}

/** What is off besides writing, as the framing's list ends. */
export function practiceOffList(code: PracticeCodeAccess): string {
  return code === 'workspace' ? 'files, images and the browser are off' : 'files, images, the browser and coding workspaces are off';
}

const NO_GITHUB_CHANGES = 'nothing can push, open a branch or pull request, or change anything on GitHub';

/** How the repository shell's refusal of a GitHub write begins, as the Agent and the practice steps read it. */
export const GITHUB_READ_ONLY_REFUSAL = 'This run only reads GitHub, so';

/** The sentence after the framing's list, with a space before it, or nothing for an Agent without code. */
export function practiceCodeSentence(code: PracticeCodeAccess): string {
  if (code === 'workspace') {
    return ' A coding workspace opens read-only: you can clone, read, search and run code, and change files inside it, ' +
      `but ${NO_GITHUB_CHANGES}, and no coding worker is available, so do the work yourself with the workspace tools.`;
  }
  if (code === 'repositories') return ` Your shell can read your repositories on GitHub, but ${NO_GITHUB_CHANGES}.`;
  return '';
}
