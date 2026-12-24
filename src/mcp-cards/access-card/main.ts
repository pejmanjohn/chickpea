import { actions, el, header, message, note, Panel, picture, row, stack, strong, sub, type Args, type Data } from '../interactive.ts';
import { serviceIcon } from '../service-icon.ts';
import { browseRepositories, conflicts, connectionSource, findFiles, saveSource, validate, type Item, type Source } from './selection.ts';

const panel = new Panel('access-card');
let agent: Data<'show_access_picker'>;
let sources: Source[] = [];
let warnings: string[] = [];
let query = '';
let filter: Source | undefined;
let page = 0;
const size = 6;
const hits = new Map<Source, Set<string>>();
const read = (args: Args<'get_connection_access'>) => panel.call('get_connection_access', args);
const title = () => header(agent.name, sources.map(s => s.name).join(' · ') || 'Choose what this Agent can access', picture(agent));
const icon = (source: Source) => serviceIcon(source.kind === 'pages' ? 'Notion' : source.kind === 'files' ? 'Drive' :
  source.kind === 'repositories' ? 'GitHub' : source.name);
const broad = (item: Item) => !item.handle || item.handle.endsWith('/*');
const label = (item: Item) => item.handle.endsWith('/*') ?
  item.handle.slice(0, -2) + ' · All current and future repositories' : item.label;
const all = () => sources.flatMap(source => source.items.map(item => ({ source, item })));
const changed = (source: Source) => source.items.some(item => item.selected !== item.chosen);
const summary = (item: Item) => item.selected ? item.chosen ? 'Keep' : 'Add' : item.chosen ? 'Remove' : '';
const detail = (source: Source, item: Item) => [source.name, item.resource?.label,
  item.resource?.required && 'Required', item.unavailable && 'Unavailable'].filter(Boolean).join(' · ');

async function load() {
  sources = [];
  warnings = [];
  hits.clear();
  filter = undefined;
  query = '';
  page = 0;
  panel.draw(title(), panel.button('Refresh access', load));
  panel.progress('Checking current access…');
  const current = await panel.call('get_agent', { agentId: agent.agentId });
  agent = { ...agent, name: current.name, avatarUrl: current.avatarUrl, version: current.version, repositories: current.repositories,
    connections: current.connections.filter(c => c.resourcePicker) };
  for (const connection of agent.connections) {
    panel.progress('Checking ' + connection.name + '…');
    try { sources.push(await connectionSource(agent.agentId, connection, read)); }
    catch (error) { warnings.push(connection.name + ' · ' + message(error)); }
  }
  panel.progress('Checking GitHub…');
  try {
    const github = await browseRepositories(agent, panel);
    if (github.items.length) sources.push(github);
  } catch (error) {
    warnings.push('GitHub · ' + message(error));
  }
  choose();
}

async function search(text: string) {
  page = 0;
  query = text.trim();
  hits.clear();
  const problems = [];
  for (const source of sources) {
    if (source.kind !== 'files' || !query || (filter && filter !== source)) continue;
    try {
      const found = await findFiles(agent.agentId, source, query, read);
      if (found) hits.set(source, found);
    } catch (error) {
      problems.push(source.name + ' · ' + message(error));
    }
  }
  choose(problems);
}

function toggle(item: Item) {
  item.selected = !item.selected;
  choose();
}

function choiceRow(source: Source, item: Item) {
  const check = el('input', '');
  check.type = 'checkbox';
  check.checked = item.selected;
  check.disabled = !item.selected && (!!item.unavailable || conflicts(source, item));
  check.onchange = () => void panel.act(() => toggle(item));
  const hint = check.disabled && !item.unavailable ? 'Deselect the conflicting grant first' : summary(item);
  return el('label', 'choice', check, icon(source), stack(strong(label(item)), hint && sub(hint)), sub(detail(source, item)));
}

function choose(problems: string[] = []) {
  const list = all();
  const picked = list.filter(({ item }) => item.selected);
  const added = picked.filter(({ item }) => !item.chosen).length;
  const removed = list.filter(({ item }) => item.chosen && !item.selected).length;
  const matches = list.filter(({ item, source }) => (!filter || source === filter) &&
    (label(item).toLowerCase().includes(query.toLowerCase()) || hits.get(source)?.has(item.handle)));
  const undo = panel.button('Undo changes', () => {
    for (const { item } of list) item.selected = item.chosen;
    choose();
  });
  const next = panel.button('Review changes', review, true);
  undo.disabled = next.disabled = !added && !removed;
  const field = el('input', 'search');
  field.type = 'search';
  field.value = query;
  field.maxLength = 2000;
  field.placeholder = 'Find files, pages or repositories';
  field.setAttribute('aria-label', 'Search resources');
  const select = el('select', 'search', el('option', '', 'All sources'), ...sources.map(s => el('option', '', s.name)));
  select.setAttribute('aria-label', 'Filter by source');
  select.selectedIndex = filter ? sources.indexOf(filter) + 1 : 0;
  select.onchange = () => {
    filter = sources[select.selectedIndex - 1];
    void panel.act(() => search(field.value));
  };
  const form = el('form', 'flow', field, select, el('button', 'btn cp-btn-secondary', 'Search'));
  form.onsubmit = e => { e.preventDefault(); void panel.act(() => search(field.value)); };
  const start = page * size;
  const end = Math.min(start + size, matches.length);
  const notes = sources.filter(s => !filter || s === filter).flatMap(s => s.notes.map(text => sub(s.name + ' · ' + text)));
  panel.draw(title(), ...warnings.map(warning => note(warning, true)),
    !list.length && sub('No editable resources found. Check the connections and GitHub installations in Admin.'),
    !!list.length && actions(stack(strong('Selected (' + picked.length + ')')), undo),
    !!picked.length && el('div', 'choices flow pinned', ...picked.map(({ source, item }) => {
      const button = panel.button(label(item) + ' ×', () => toggle(item));
      button.setAttribute('aria-label', 'Remove ' + label(item) + ' from ' + source.name);
      const mark = icon(source);
      if (mark) button.prepend(mark);
      else button.prepend(source.name + ' · ');
      return button;
    })),
    !!list.length && form, ...problems.map(problem => note(problem, true)), ...notes,
    !!list.length && !matches.length && sub('No matching resources.'),
    !!matches.length && el('div', 'choices', ...matches.slice(start, end).map(({ item, source }) => choiceRow(source, item))),
    !!matches.length && actions(stack(sub((start + 1) + '–' + end + ' of ' + matches.length)),
      page > 0 && panel.button('Previous', () => { page--; choose(); }),
      end < matches.length && panel.button('Next', () => { page++; choose(); })),
    !!list.length && row(stack(sub(added + ' added · ' + removed + ' removed · ' + (picked.length - added) + ' kept')), next),
    (!!warnings.length || !list.length) && actions(panel.link('Connections', agent.links.connections),
      panel.link('GitHub', agent.links.repositories), panel.button('Refresh access', load)));
}

function review() {
  const modified = sources.filter(changed);
  for (const source of modified) validate(source);
  const list = all().filter(({ source }) => modified.includes(source));
  const wider = list.some(({ item }) => broad(item) && item.selected && !item.chosen);
  panel.draw(title(), strong('Review access changes'),
    note(modified.length === 1 ? 'Only this connection will change.' : 'Each source saves separately. If one fails, other changes may still apply.'),
    wider && note('This grants access to current and future items in the selected accounts.', true),
    ...modified.filter(source => !source.items.some(c => c.selected)).map(source =>
      note(source.name + ' will have no selected resources. This can stop the Agent from using it.', true)),
    ...['Add', 'Remove', 'Keep'].flatMap(group => {
      const entries = list.filter(({ item }) => summary(item) === group);
      const tone = group === 'Add' ? 'cp-ok' : group === 'Remove' ? 'cp-warn' : 'section';
      return entries.length ? [el('h2', 'line ' + tone, group + ' (' + entries.length + ')'),
        ...entries.map(({ item, source }) => actions(icon(source), stack(strong(label(item))), sub(detail(source, item))))] : [];
    }),
    actions(panel.button('Back', () => choose()), panel.button(wider ? 'Save including future access' : 'Save access', save, true)));
}

async function save() {
  const results: HTMLElement[] = [];
  const modified = sources.filter(changed);
  let verified = 0;
  panel.draw(title());
  for (const source of modified) {
    panel.progress('Saving ' + source.name + '…');
    try {
      const links = await saveSource(panel, agent.agentId, source);
      verified++;
      results.push(stack(strong(source.name + (links.length ? ' · Saved, needs GitHub access' : ' · Saved')),
        ...links.map(link => panel.link('Set up ' + link.what, link.url))));
    } catch (error) {
      results.push(note(source.name + ' · Could not verify changes. ' + message(error), true));
    }
  }
  const result = verified + ' of ' + modified.length + ' sources saved and verified.';
  panel.tell(result + ' Check current access before any further edits.');
  panel.draw(title(), strong(result), ...results, panel.button('Review current access', load));
}

panel.mount('show_access_picker', input => {
  agent = input;
  return load();
});
