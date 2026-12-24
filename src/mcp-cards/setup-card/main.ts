import { POLL_CEILING_MS, POLL_INTERVAL_MS } from '../card-model.ts';
import { actions, el, header, message, note, Notice, Panel, picture, row, stack, strong, sub, type Args, type Data } from '../interactive.ts';
import { serviceIcon } from '../service-icon.ts';
import { cadence, checklist, type Checklist, type Schedule } from './checklist.ts';

const panel = new Panel('setup-card');
type Change = Args<'change_agent_setup'>;
type Setup = NonNullable<Data<'connect_service'>['setup']>;
let state: Checklist;
let pendingLink: Setup | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
const channel = (name: string) => '#' + name.replace(/^#/, '');
const serviceName = (key: string) => new Map([['github', 'GitHub'], ['pagerduty', 'PagerDuty'], ['google_drive', 'Google Drive']])
  .get(key) ?? key.replaceAll('_', ' ').replace(/^./, c => c.toUpperCase());
const title = () => header(state.name, state.status === 'complete' ? 'Setup complete' : 'Finish setting up your Agent', picture(state));
const back = () => panel.button('Back', () => overview());
const ready = () => state.schedules.filter(s => !s.needs.length);
const destination = () => state.channel?.label ? channel(state.channel.label) : undefined;
const canPost = () => state.channel?.agentAnswers && state.channel.creatorMayPost && destination();

async function refresh(summary?: string) {
  clearTimeout(timer);
  pendingLink = undefined;
  const { agentId, name, avatarUrl } = state;
  panel.draw(header(name, 'Checking setup…', picture(state)), panel.button('Refresh setup', () => refresh()));
  const first = await panel.call('get_agent_setup', { agentId });
  state = await checklist({ ...first, agentId, name, avatarUrl }, args => panel.call('get_agent_setup', args));
  if (state.channel?.creatorMayPost && !state.channel.label) {
    const { channels } = await panel.call('list_slack_channels', {});
    state.channel.label = channels.find(item => item.channelId === state.channel?.id)?.name;
  }
  overview(summary);
}

function task(item: Schedule, review = false) {
  const missing = item.needs.map(entry => serviceName(entry.service));
  const status = missing.length ? 'Needs ' + missing.join(', ') : canPost() ? 'Ready' : 'Needs a channel';
  const detail = el('p', 'copy', item.task);
  if (review) return el('section', 'line', strong(item.name), sub(cadence(item)), detail);
  return el('details', 'line', el('summary', 'flow', stack(strong(item.name), sub(cadence(item))),
    el('span', status === 'Ready' ? 'badge cp-ok' : 'badge cp-warn', status)), detail,
    state.status === 'waiting' && panel.button('Remove from setup', () => propose('remove_schedule', item.key)));
}

function overview(summary?: string) {
  const { status, schedules, channel: place } = state;
  const count = ready().length;
  const serviceList = new Map(state.services.map(entry => [entry.service, entry.state]));
  for (const item of schedules) for (const need of item.needs) serviceList.set(need.service, need.state);
  const starting = status === 'starting';
  panel.draw(title(), summary && note(summary),
    status === 'complete' && el('p', 'cp-ok', 'There are no remaining setup steps.'),
    !!schedules.length && row(serviceIcon('Slack'), stack(strong(destination() ?? 'Slack channel'),
      sub(!place ? 'Choose a channel where this Agent already answers.' :
        !place.agentAnswers ? 'This Agent does not answer here.' :
        !place.creatorMayPost ? 'Your posting access could not be confirmed.' :
        !destination() ? 'Choose a named channel before starting.' : 'Agent can post here')),
      !starting && panel.button(place ? 'Change' : 'Choose channel', chooseChannel)),
    ...Array.from(serviceList, ([key, status]) => row(serviceIcon(serviceName(key)), stack(strong(serviceName(key))),
      status === 'connected' ? el('span', 'cp-ok', '✓ Connected') : status === 'ambiguous'
        ? note('Multiple accounts match. Choose which one to keep in Admin.', true)
        : !starting && panel.button('Connect ' + serviceName(key), () => connect(key)))),
    !!schedules.length && actions(stack(el('h2', 'section', 'Waiting schedules')), sub((canPost() ? count : 0) + ' ready')),
    ...schedules.map(item => task(item)),
    starting && note('A previously confirmed start is unfinished. Retry it or return unfinished schedules to waiting.', true),
    actions(panel.button('Refresh', () => refresh()),
      starting && panel.button('Cancel start', () => propose('cancel')),
      starting && panel.button('Review retry', () => propose('recover'), true),
      !starting && !!state.services.length && !schedules.length && panel.button('Dismiss reminders', () => propose('dismiss')),
      !starting && !!count && !!canPost() && panel.button('Review ' + count + (count === 1 ? ' schedule' : ' schedules'), () => propose('start'), true)));
}

async function chooseChannel() {
  const { channels, complete } = await panel.call('list_slack_channels', {});
  const choices = channels.filter(item => item.name && item.agents.some(a => a.agentId === state.agentId && a.status === 'on'));
  panel.draw(title(), strong('Where should reports go?'), sub('Only channels where the Agent already answers appear here.'),
    ...choices.map(item => row(stack(strong(channel(item.name!))), item.channelId === state.channel?.id ? sub('Current') :
      panel.button('Choose', () => propose('channel', item.channelId, channel(item.name!))))),
    !complete && note('Slack returned an incomplete channel list.', true),
    !choices.length && sub('Add the Agent to a channel separately, then refresh setup.'), back());
}

async function propose(action: Change['action'], key?: string, label?: string) {
  const { agentId, version } = state;
  if (!version) throw new Notice('Refresh setup before making a change.');
  const result = await panel.call('change_agent_setup', {
    agentId, version, action, idempotencyKey: crypto.randomUUID(),
    ...(action === 'channel' ? { channelId: key! } : action === 'remove_schedule' ? { key: key! } : {}),
  });
  const confirmation = result.confirmation;
  const token = confirmation?.confirmToken;
  if (result.status !== 'needs_confirmation' || !confirmation || !token) throw new Notice('Could not open confirmation. Refresh setup.');
  const { ask } = confirmation;
  const start = action === 'start';
  const tasks = start ? ready() : action === 'recover' ? state.schedules : [];
  const waiting = state.schedules.filter(item => item.needs.length);
  async function decide(confirm: boolean) {
    panel.draw(title(), panel.button('Refresh setup', () => refresh()));
    const saved = await panel.call(confirm ? 'confirm_change' : 'decline_change', { confirmToken: token! });
    const summary = saved.summary.replace(/ Check get_agent_setup.*$/, '');
    if (confirm && saved.status === 'done') panel.tell('The creator confirmed a setup change. Check the current checklist before continuing.');
    await refresh([summary, ...saved.warnings ?? []].join(' '));
  }
  panel.draw(title(), strong(start ? 'Start ready schedules in ' + destination() + '?' : ask.question),
    note(label ? 'Waiting schedules will use ' + label + '. This won’t add the Agent, start schedules or post to Slack.' : ask.consequence),
    ...tasks.map(item => task(item, true)),
    start && !!waiting.length && sub('Still waiting: ' + waiting.map(s => s.name).join(', ')),
    actions(panel.button('Back', () => decide(false)), panel.button(label ? 'Use ' + label : ask.confirm, () => decide(true), true)));
}

async function connect(service: string) {
  const result = await panel.call('connect_service', { agentId: state.agentId, service, idempotencyKey: crypto.randomUUID() });
  if (!result.setup) return refresh(result.summary);
  const setup = result.setup;
  pendingLink = setup;
  const until = Date.now() + POLL_CEILING_MS;
  const show = (text: string) => panel.draw(title(), strong('Connect ' + serviceName(service)),
    sub('Choose your account on Chickpea’s secure page. Signing in won’t start schedules.'),
    note(text), actions(panel.link('Open secure setup', setup.url), panel.button('Refresh setup', () => refresh())));
  show('Waiting for sign-in…');
  async function check() {
    if (!setup.setupToken || pendingLink !== setup) return;
    try {
      const current = await panel.call('get_setup_status', { setupToken: setup.setupToken, waitSeconds: 15 });
      if (pendingLink !== setup) return;
      if (current.status === 'done' || current.connection?.status === 'ready') {
        await panel.act(() => refresh(current.signInNotice ?? 'Sign-in finished. Review the updated checklist.'));
        return;
      }
      if (current.status === 'cancelled' || current.status === 'expired') {
        await panel.act(() => refresh('This sign-in link is no longer active. Connect again for a new link.'));
        return;
      }
      if (Date.now() >= until) return show('Refresh setup after you finish signing in.');
      if (current.status === 'failed') show(current.reason?.summary ?? 'Sign-in failed. Try again on the secure page.');
      timer = setTimeout(check, POLL_INTERVAL_MS);
    } catch (error) {
      if (pendingLink === setup) show(message(error));
    }
  }
  if (setup.setupToken) timer = setTimeout(check, POLL_INTERVAL_MS);
  else show('Refresh setup when you finish.');
}

panel.mount('show_agent_setup', input => {
  state = input;
  return refresh();
});
