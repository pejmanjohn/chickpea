import { readOnboardingSetup } from '../config/onboarding-setup.ts';
import { completeOnboardingJourney, readOnboardingJourney, settleOnboardingConnectAgent } from '../config/onboarding-state.ts';
import { adminVersion, type Prepared } from './administration.ts';
import {
  AgentPendingSetupError, cancelAgentPendingSetupStartAsCreator, changeAgentPendingSetup,
  previewAgentPendingSetup, readAgentPendingSetupView, startAgentPendingSetup,
} from './agent-pending-setup.ts';
import type { WorkspaceManagementServiceInput } from './service.ts';
import { ManagementError, type AdministrationChange, type LiveManagementActor } from './types.ts';

type Stores = WorkspaceManagementServiceInput;
type SetupChange = Extract<AdministrationChange, { kind: 'agent_setup' | 'onboarding' }>;

function changed(): never {
  throw new ManagementError('revision_conflict', 'Read the current checklist before making this change.');
}

export async function onboarding(stores: Stores, actor: LiveManagementActor) {
  if (!stores.settings || actor.role !== 'owner') throw new ManagementError('forbidden', 'Only the Owner can finish onboarding.');
  const settings = stores.settings;
  const snapshot = await readOnboardingJourney(settings);
  if (!snapshot) return undefined;
  const { journey, revision } = snapshot;
  const user = await stores.identity.getUser(actor.userId);
  if (!user || (journey.selectedWorkspaceId && user.slackTeamId !== journey.selectedWorkspaceId) ||
      (journey.trySlackUserId && user.slackUserId !== journey.trySlackUserId)) {
    throw new ManagementError('forbidden', 'The Owner who started this setup can finish it.');
  }
  return {
    settings, journey, revision, milestones: await readOnboardingSetup(settings),
    version: adminVersion(actor, 'onboarding:' + revision, 0),
  };
}

async function setupResult<T>(work: Promise<T>) {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof AgentPendingSetupError)) throw error;
    if (error.code === 'forbidden' || error.code === 'not_found') {
      throw new ManagementError('forbidden', 'Only the Agent’s creator can manage this checklist.');
    }
    if (error.code === 'conflict') changed();
    const messages = {
      agent_unavailable: 'Restore and turn on the Agent first.',
      channel_unavailable: 'Choose a Channel you can post in.',
      agent_not_in_channel: 'Add the Agent to the chosen Channel first.',
      slack_unavailable: 'Slack could not confirm the Channel. Check the checklist again later.',
      scheduling_unavailable: 'Scheduling is unavailable on this installation.',
    };
    throw new ManagementError('invalid_request', messages[error.code]);
  }
}

export async function agentChecklist(stores: Stores, actor: LiveManagementActor, agentId: string) {
  const deps = stores.pendingSetup;
  if (!deps) throw new ManagementError('invalid_request', 'This installation cannot manage pending setup.');
  const preview = await setupResult(previewAgentPendingSetup(deps, agentId, actor));
  if (!preview) return undefined;
  const version = adminVersion(actor, JSON.stringify(['setup', agentId, preview]), preview.view.agentRevision);
  return { ...preview, version, deps };
}

export async function prepareSetup(stores: Stores, actor: LiveManagementActor, change: SetupChange, version: string): Promise<Prepared> {
  if (change.kind === 'onboarding') {
    const state = await onboarding(stores, actor);
    if (!state || state.version !== version || !state.journey.tryStartedAt || state.journey.state !== 'active') changed();
    const { settings, revision } = state;
    const question = change.action === 'complete' ? 'Finish workspace onboarding?' :
      change.action === 'skip' ? 'Skip connecting a coding agent for now?' : 'Reopen the coding agent step?';
    return {
      statement: { kind: 'admin_change', question, consequence: 'This updates the setup checklist. It leaves Agents and connections unchanged.', confirm: 'Update setup' },
      async apply() {
        try {
          if (change.action === 'complete') await completeOnboardingJourney(settings, revision);
          else await settleOnboardingConnectAgent(settings, revision, { skipped: change.action === 'skip' });
        } catch (error) {
          if ((await readOnboardingJourney(settings))?.revision !== revision) changed();
          throw error;
        }
        return { changed: [{ kind: 'settings', id: 'onboarding' }], summary: 'Updated the workspace checklist. Check get_onboarding.' };
      },
    };
  }
  const { agentId, action } = change;
  const state = await agentChecklist(stores, actor, agentId);
  if (!state || state.version !== version) changed();
  const { view, deps } = state;
  const agent = await deps.config.getAgent(agentId);
  if (view.agentRevision !== agent.revision || view.starting !== (action.kind === 'cancel' || action.kind === 'recover')) changed();
  const ready = view.schedules.filter(schedule => !schedule.needs.length);
  const subject = view.schedules.find(schedule => action.kind === 'remove_schedule' && action.key === schedule.key);
  if (action.kind === 'remove_schedule' && !subject) changed();
  if (action.kind === 'start' && (!ready.length || !view.channel?.agentAnswers || !view.channel.creatorMayPost)) {
    throw new ManagementError('invalid_request', 'Connect the required services and add the Agent to an available Channel first.');
  }
  const destination = view.channel?.label ?? view.channel?.id;
  const question = {
    start: `Start the ready schedules for ${agent.name} in ${destination}?`,
    cancel: `Cancel the unfinished schedule start for ${agent.name}?`,
    recover: `Retry the unfinished schedule start for ${agent.name}?`,
    channel: `Change the setup Channel for ${agent.name}?`,
    remove_schedule: `Remove “${subject?.name}” from setup for ${agent.name}?`,
    dismiss: `Dismiss the account checklist for ${agent.name}?`,
  }[action.kind];
  const consequence = {
    start: 'These schedules can post in Slack and use metered services: ' + ready.map(s => s.name).join(', ') + '.',
    cancel: 'Unfinished schedules return to waiting. Live schedules keep running.',
    recover: 'Previously approved schedules may become active and post in Slack.',
    channel: action.kind === 'channel' ? `Waiting schedules will use ${action.channelId} when started. This does not add the Agent.` : '',
    remove_schedule: 'Only this waiting schedule is removed. Live schedules keep running.',
    dismiss: 'This hides the service reminders. Waiting schedules still require their connections.',
  }[action.kind];
  return {
    statement: { kind: 'admin_change', question, consequence, confirm: action.kind === 'start' ? 'Start schedules' : 'Update setup' },
    async apply() {
      const who = { membershipId: actor.membershipId, expectedRevision: view.agentRevision };
      let summary = 'Updated the Agent checklist. Check get_agent_setup.';
      if (action.kind === 'cancel') await setupResult(cancelAgentPendingSetupStartAsCreator(deps, agentId, who));
      else if (action.kind === 'recover' || action.kind === 'start') {
        const result = action.kind === 'start'
          ? await setupResult(startAgentPendingSetup(deps, agentId, { ...who, expectedAccess: state.access }))
          : undefined;
        const pending = result ? result.pendingSetup : await setupResult(readAgentPendingSetupView(deps, agentId, who));
        const waiting = pending?.schedules.length ?? 0;
        const started = result?.started.length ?? view.schedules.length - waiting;
        const releases = result?.released?.map(item => item.reason.replaceAll('_', ' '));
        summary = `Schedules started: ${started}. Still waiting: ${waiting}.` +
          (releases?.length ? ' Returned to waiting due to ' + [...new Set(releases)].join(', ') + '.' : '') +
          (pending?.starting ? ' A start is still unfinished.' : '') + ' Check get_agent_setup and list_schedules.';
      } else if (action.kind === 'channel' || action.kind === 'remove_schedule' || action.kind === 'dismiss') {
        await setupResult(changeAgentPendingSetup(deps, agentId, who, action));
      }
      return { changed: [{ kind: 'settings', id: 'setup:' + agentId }], summary };
    },
  };
}
