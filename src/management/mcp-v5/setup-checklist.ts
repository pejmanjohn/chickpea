import { z } from 'zod';
import { adminOrigin } from '../admin-links.ts';
import { confirmedInput, confirmAdminEdit } from './admin-settings.ts';
import { forManagedAgent, type FiveZeroDeps } from './reads.ts';
import { zAgentId, zVersion } from './schemas.ts';

export const onboardingOutput = z.strictObject({
  status: z.enum(['not_started', 'choose_model', 'active', 'complete']),
  version: zVersion.optional(), model: z.string().optional(), skipped: z.boolean().optional(),
  drafted: z.boolean().optional(), created: z.boolean().optional(), practiced: z.boolean().optional(), adminUrl: z.string(),
});
export const onboardingInput = confirmedInput.extend({ action: z.enum(['skip', 'resume', 'complete']) });

export async function getOnboarding(deps: FiveZeroDeps): Promise<z.output<typeof onboardingOutput>> {
  const { stores, actor } = await deps.service.settingsReader(await deps.context());
  const { onboarding } = await import('../setup-checklist.ts');
  const result = await onboarding(stores, actor);
  const adminUrl = (adminOrigin(deps.baseUrl) ?? '') + '/admin/onboarding';
  if (!result) return { status: 'not_started', adminUrl };
  const { journey, version, milestones } = result;
  return {
    status: journey.state === 'complete' ? 'complete' : journey.tryStartedAt ? 'active' : 'choose_model',
    version, model: journey.selectedModelId, skipped: Boolean(journey.connectAgentSkippedAt), adminUrl,
    drafted: Boolean(milestones.draftedAt), created: Boolean(milestones.teammateAgentId), practiced: Boolean(milestones.practicedAt),
  };
}

const id = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
export const setupInput = z.strictObject({
  agentId: zAgentId, key: id.optional(), taskOffset: z.number().int().min(0).max(65536).optional(),
  offset: z.number().int().nonnegative().optional(),
}).refine(input => input.key ? input.offset === undefined : input.taskOffset === undefined,
  'Use offset for schedules or key and taskOffset for one task.');
export const editSetupInput = confirmedInput.extend({
  agentId: zAgentId, action: z.enum(['channel', 'remove_schedule', 'dismiss', 'start', 'cancel', 'recover']),
  channelId: id.optional(), key: id.optional(),
}).refine(input => (input.action === 'channel') === Boolean(input.channelId) &&
  (input.action === 'remove_schedule') === Boolean(input.key), 'Send channelId only for channel, and key only for remove_schedule.');
const service = z.strictObject({ service: z.string(), state: z.enum(['connected', 'not_connected', 'ambiguous']) });
export const setupOutput = z.strictObject({
  status: z.enum(['complete', 'waiting', 'starting']), version: zVersion.optional(),
  channel: z.strictObject({ id: z.string(), label: z.string().optional(), agentAnswers: z.boolean(), creatorMayPost: z.boolean().optional() }).optional(),
  services: z.array(service.extend({ required: z.boolean() })),
  nextOffset: z.number().optional(),
  schedules: z.array(z.strictObject({
    task: z.string(), nextTaskOffset: z.number().optional(),
    key: z.string(), name: z.string(), cron: z.string(), timezone: z.string(), post: z.string(), needs: z.array(service),
  })),
});

export async function getAgentSetup(deps: FiveZeroDeps, input: z.output<typeof setupInput>): Promise<z.output<typeof setupOutput>> {
  const { stores, actor } = await forManagedAgent(deps.service.agentReader(await deps.context(), input.agentId));
  const { agentChecklist } = await import('../setup-checklist.ts');
  const state = await agentChecklist(stores, actor, input.agentId);
  if (!state) return { status: 'complete', services: [], schedules: [] };
  const { view, version } = state;
  const start = input.offset ?? 0;
  const selected = input.key ? view.schedules.filter(s => s.key === input.key) : view.schedules.slice(start, start + 4);
  const taskStart = input.taskOffset ?? 0;
  const taskEnd = taskStart + (input.key ? 4000 : 400);
  return {
    status: view.starting ? 'starting' : 'waiting', version, channel: view.channel, services: view.services,
    ...(!input.key && start + selected.length < view.schedules.length ? { nextOffset: start + selected.length } : {}),
    schedules: selected.map(({ key, name, cron, timezone, post, needs, task }) => {
      const text = Array.from(task);
      return {
        key, name, cron, timezone, post, needs, task: text.slice(taskStart, taskEnd).join(''),
        ...(text.length > taskEnd ? { nextTaskOffset: taskEnd } : {}),
      };
    }),
  };
}

export async function editSetup(deps: FiveZeroDeps, input: z.output<typeof editSetupInput>) {
  const kind = input.action;
  return confirmAdminEdit(deps, 'change_agent_setup', input, {
    kind: 'agent_setup', agentId: input.agentId,
    action: kind === 'channel' ? { kind, channelId: input.channelId! } :
      kind === 'remove_schedule' ? { kind, key: input.key! } : { kind },
  });
}
