import { POLL_CEILING_MS } from '../card-model.ts';
import { actions, el, header, message, note, Panel, pause, picture, stack, strong, sub, type Args, type Data } from '../interactive.ts';
import { serviceIcon } from '../service-icon.ts';

type Preview = Data<'show_schedule_preview'>;
type Component = NonNullable<Preview['components']>[number];
type Reaction = Data<'practice_agent'>;
type Press = NonNullable<Args<'practice_agent'>['press']>;
type Attempt = { label: string; press: Press; key: string; run?: Reaction; error?: string };
const panel = new Panel('preview-card');
const attempts = new Map<string, Attempt>();
let preview: Preview;
const usage = (run: Pick<Reaction, 'usage'>) => run.usage ? (run.usage.charged ? 'Charged as practice' : 'No charge') : '';

async function refresh() {
  const until = Date.now() + POLL_CEILING_MS;
  do {
    const { scheduleId, idempotencyKey, runToken } = preview;
    const current = await panel.call('show_schedule_preview', { scheduleId, idempotencyKey });
    if (current.runToken !== runToken) break;
    preview = current;
    if (current.status !== 'running') break;
    await pause();
  } while (Date.now() < until);
  render();
}

async function react(id: string, attempt: Attempt) {
  attempts.set(id, attempt);
  delete attempt.error;
  panel.progress('Waiting for a private reply…');
  render();
  const until = Date.now() + POLL_CEILING_MS;
  try {
    if (!attempt.run) {
      attempt.run = await panel.call('practice_agent', {
        agentId: preview.agentId, practiceId: preview.practiceId!, press: attempt.press, idempotencyKey: attempt.key,
      });
    }
    while (attempt.run.status === 'running' && Date.now() < until) {
      attempt.run = await panel.call('get_practice_run', { runToken: attempt.run.runToken, waitSeconds: 20 });
      if (attempt.run.status === 'running') await pause();
    }
    if (attempt.run.status === 'answered') panel.tell('The person tried a button privately. Nothing was posted or changed in Slack.');
  } catch (error) {
    attempt.error = message(error);
  }
  render();
}

function buttons(component: Component, post: number, index?: number) {
  const card = index === undefined ? undefined : component.cards?.[index];
  const target = card ?? component;
  const id = [post, component.kind, index].join('/');
  const attempt = attempts.get(id);
  if (attempt) {
    const { run, error } = attempt;
    const reply = run?.status === 'answered' ? run.reply || 'Practice finished without a text reply.'
      : run?.status === 'failed' ? run.problem || 'Practice failed.' : 'Waiting for the Agent…';
    return el('div', 'reaction', strong(attempt.label + ' · Private reply'),
      el('p', 'copy', error ?? reply),
      run?.replyTruncated && sub('Reply shortened.'),
      run?.usage && sub(usage(run)),
      (error || run?.status === 'running') && panel.button(run ? 'Check reply' : 'Retry same press', () => react(id, attempt)));
  }
  const list = target.buttons ?? [];
  if (!list.length) return;
  if (target.state !== 'open') return sub(card?.outcome?.text ?? 'This action is closed.');
  return actions(...list.map(({ label, opens }) => {
    const same = list.filter(item => item.label.trim().toLowerCase() === label.trim().toLowerCase());
    const press: Press = card ? { post, card: String(index! + 1), button: label } :
      component.kind === 'question' ? { post, option: label } : { post, nextStep: label };
    const canTry = preview.practiceId && opens === 'press' && same.length === 1 &&
      label.length <= (press.option ? 75 : 30) && (card || component.kind === 'question' || component.kind === 'next_steps');
    if (!canTry) return sub(label + (opens === 'link' ? ' · Link' : ' · Preview only'));
    const button = panel.button(label, () => react(id, { label, press, key: crypto.randomUUID() }));
    button.setAttribute('aria-label', label + ' on post ' + post + (card ? ', ' + card.title : ''));
    return button;
  }));
}

function componentView(component: Component, post: number) {
  const kind = component.kind;
  const caption = ['form', 'details', 'table', 'chart'].includes(kind) ? kind + ' · Preview only' : '';
  return stack(component.shows === 'thread' && sub('In thread'), component.title && strong(component.title),
    caption && sub(caption), ...(component.cards ?? []).map((card, i) =>
      el('section', 'note', strong(card.title), card.text && el('p', 'copy', card.text), buttons(component, post, i))),
    buttons(component, post));
}

function render() {
  const posts = preview.posts ?? (preview.post ? [preview.post] : []);
  const thread = preview.verdict === 'would_reply_in_thread';
  const why = preview.why === 'unchanged' ? 'The report hasn’t changed since the previous post.' :
    preview.why === 'same_as_todays_post' ? 'This matches today’s latest post.' : 'The Agent found nothing to post.';
  const gaps = preview.gaps.length ? el('details', '', el('summary', '', 'Preview limits'), ...preview.gaps.map(sub)) : undefined;
  panel.draw(
    header('Preview for ' + preview.destination, [preview.scheduleName, preview.reportDate,
      posts.length > 1 && posts.length + ' separate posts', usage(preview)].filter(Boolean).join(' · '), serviceIcon('Slack')!, 'Private'),
    note('Nothing goes to Slack or changes future reports. Each button press uses a paid practice turn.'),
    preview.status === 'running' && actions(sub('The preview is still running.'), panel.button('Check preview', refresh)),
    preview.status === 'failed' && note(preview.problem || 'This preview failed.', true),
    preview.status === 'done' && !preview.verdict && note('The Agent returned no usable report.', true),
    preview.verdict === 'would_post_nothing' && strong('No post. ' + why),
    thread && sub('This would be a reply under today’s post.'),
    ...posts.map(({ text }, i) => el('article', 'line post',
      picture(preview),
      stack(actions(strong(preview.name), sub('APP · Post ' + (i + 1))),
        el('p', 'copy', text),
        ...(preview.components ?? []).filter(c => (c.post ?? 1) === i + 1).map(c => componentView(c, i + 1))))),
    gaps,
  );
}

panel.mount('show_schedule_preview', input => {
  preview = input;
  render();
  if (input.status === 'running') return refresh();
});
