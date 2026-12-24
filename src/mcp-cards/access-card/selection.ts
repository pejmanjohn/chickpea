import { Notice, type Args, type Data, type Panel } from '../interactive.ts';

type Agent = Data<'show_access_picker'>;
type Page = Data<'get_connection_access'>;
type Resource = NonNullable<Page['resources']>[number];
type Connection = Agent['connections'][number];
type Read = (args: Args<'get_connection_access'>) => Promise<Page>;
export type Item = {
  handle: string; label: string; chosen: boolean; selected: boolean;
  unavailable?: boolean | undefined; accountVersion?: string; resource?: Resource;
};
export type Source = {
  name: string; version: string; items: Item[]; notes: string[];
} & ({ kind: 'repositories' } | {
  kind: Page['kind']; connection: Connection; resources: Resource[]; canSearch?: boolean | undefined;
});

const incomplete = () => new Notice('The full selection could not be verified. Refresh before editing this source.');
function item(handle: string, label: string, chosen: boolean): Item {
  return { handle, label, chosen, selected: chosen };
}

/** Finish local offsets within a provider page before using its continuation cursor. */
async function pages(read: Read, args: Args<'get_connection_access'>, version?: string) {
  let page = await read(args);
  const first = page;
  const choices = new Map<string, Page['choices'][number]>();
  const seen = new Set<string>();
  let cursor = args.cursor;
  for (;;) {
    if (page.agentId !== args.agentId || page.connectionId !== args.connectionId || page.version !== (version ?? first.version) ||
        page.kind !== first.kind || page.resourceKey !== first.resourceKey || page.mode !== first.mode) throw incomplete();
    for (const choice of page.choices) {
      if (!choice.handle || choices.has(choice.handle)) throw incomplete();
      choices.set(choice.handle, choice);
    }
    if (page.nextOffset === undefined && !page.nextCursor) {
      if (!page.complete) throw incomplete();
      return { ...first, choices: [...choices.values()] };
    }
    if (page.nextOffset === undefined) cursor = page.nextCursor;
    const step = JSON.stringify([cursor, page.nextOffset]);
    if (seen.has(step) || seen.size >= 100) throw incomplete();
    seen.add(step);
    page = await read({ ...args, ...(cursor ? { cursor } : {}), ...(page.nextOffset === undefined ? {} : { offset: page.nextOffset }) });
  }
}

export async function connectionSource(agentId: string, connection: Connection, read: Read): Promise<Source> {
  const args = { agentId, connectionId: connection.connectionId };
  const first = await pages(read, args);
  const { kind, version, resources = [], canSearch } = first;
  const items: Item[] = [];
  const notes: string[] = [];
  if (kind !== connection.resourcePicker) throw incomplete();
  if (kind === 'resources') {
    if (!resources.length || !resources.some(r => r.key === first.resourceKey)) throw incomplete();
    for (const resource of resources) {
      const page = resource.key === first.resourceKey ? first : await pages(read, { ...args, resourceKey: resource.key }, version);
      if (page.resourceKey !== resource.key || page.choices.filter(c => c.chosen).length !== resource.selectedCount) throw incomplete();
      for (const choice of page.choices) items.push({ ...item(choice.handle, choice.label, choice.chosen), resource });
    }
  } else {
    if (!first.mode) throw incomplete();
    items.push(item('', 'All current and future ' + kind, first.mode === 'all'));
    for (const choice of first.choices) {
      items.push({ ...item(choice.handle, choice.label, first.mode === 'only' && choice.chosen), unavailable: choice.unavailable });
    }
    if (kind === 'pages') notes.push('Page access includes subpages.');
    if (first.alsoReachedThrough?.length) notes.push('Files may also be available through ' + first.alsoReachedThrough.join(', ') + '.');
    if (canSearch === false) notes.push('Paste a Google file link to find it.');
  }
  return { kind, name: connection.name, connection, version, resources, items, notes, canSearch };
}

export async function findFiles(agentId: string, source: Source, query: string, read: Read) {
  if (source.kind !== 'files' || !query) return;
  const page = await pages(read, { agentId, connectionId: source.connection.connectionId, query }, source.version);
  if (page.linkRefused) throw new Notice('This account could not open that file. Check the link and sharing settings.');
  const found = new Set<string>();
  for (const choice of page.choices) {
    const existing = source.items.find(current => current.handle === choice.handle);
    if (choice.chosen && !existing?.chosen) throw incomplete();
    if (!existing) source.items.push(item(choice.handle, choice.label, false));
    found.add(choice.handle);
  }
  return found;
}

export function repositorySource(agent: Pick<Agent, 'version' | 'repositories'>): Source {
  if (agent.repositories.some(grant => grant.enabled === false)) {
    throw new Notice('Review disabled repositories in Admin before replacing this list.');
  }
  return { kind: 'repositories', name: 'GitHub', version: agent.version, notes: [],
    items: agent.repositories.map(({ repository }) => item(repository, repository, true)) };
}

export async function browseRepositories(agent: Agent, panel: Pick<Panel, 'call'>) {
  const source = repositorySource(agent);
  const byName = new Map(source.items.map(entry => [entry.handle.toLowerCase(), entry]));
  const { agentId } = agent;
  let offset = 0;
  let budget = 100;
  for (;;) {
    if (--budget < 0) throw incomplete();
    const { accounts, nextOffset } = await panel.call('list_repository_accounts', { agentId, offset });
    for (const { repository, accountVersion } of accounts) {
      const key = repository.toLowerCase();
      const grant = byName.get(key) ?? item(repository, repository, false);
      grant.accountVersion = accountVersion;
      byName.set(key, grant);
      let page = 1;
      for (;;) {
        if (--budget < 0) throw incomplete();
        const result = await panel.call('list_repositories', { agentId, accountVersion, page });
        for (const { repository } of result.repositories) {
          if (!byName.has(repository.toLowerCase())) byName.set(repository.toLowerCase(), item(repository, repository, false));
        }
        if (result.nextPage === undefined) break;
        if (result.nextPage <= page) throw incomplete();
        page = result.nextPage;
      }
    }
    if (nextOffset === undefined) break;
    if (nextOffset <= offset) throw incomplete();
    offset = nextOffset;
  }
  source.items = [...byName.values()];
  return source;
}

export function conflicts(source: Source, entry: Item) {
  return source.items.some(other => {
    if (other === entry || !other.selected) return false;
    if (source.kind === 'repositories') return (entry.handle.endsWith('/*') || other.handle.endsWith('/*')) &&
      entry.handle.split('/')[0]!.toLowerCase() === other.handle.split('/')[0]!.toLowerCase();
    if (entry.resource) return !entry.resource.multiple && other.resource === entry.resource;
    return !other.handle || !entry.handle;
  });
}

export function validate(source: Source) {
  const selected = source.items.filter(c => c.selected);
  if (selected.some(c => conflicts(source, c))) throw new Notice('Remove conflicting selections first.');
  if (source.kind === 'repositories') {
    if (selected.length > 100) throw new Notice('Choose at most 100 repositories.');
    return;
  }
  if (source.kind === 'files' && selected.filter(c => !c.chosen).length > 50) throw new Notice('Add at most 50 files at once.');
  if (source.kind === 'resources') {
    for (const resource of source.resources) {
      const count = selected.filter(c => c.resource === resource).length;
      if (resource.required && !count) throw new Notice('Choose ' + resource.label + ' before saving.');
      if (count > 256) throw new Notice('Choose at most 256 items for ' + resource.label + '.');
    }
  } else if (selected.length > 256) throw new Notice('Choose at most 256 items.');
}

export function choice(source: Exclude<Source, { kind: 'repositories' }>): Args<'set_connection_access'>['choice'] {
  const { kind, items } = source;
  const selected = items.filter(c => c.selected);
  if (kind === 'resources') return { kind, resources: source.resources.map(resource => ({
    key: resource.key, handles: selected.filter(c => c.resource === resource).map(c => c.handle),
  })) };
  if (selected.some(c => !c.handle)) return { kind, mode: 'all' };
  if (kind === 'pages') return { kind, mode: 'only', pages: selected.map(c => c.handle) };
  return { kind, mode: 'only', add: selected.filter(c => !c.chosen).map(c => c.handle),
    remove: items.filter(c => c.handle && c.chosen && !c.selected).map(c => c.handle) };
}

function selection(source: Source) {
  return source.items.filter(item => item.selected).map(item => JSON.stringify([item.resource?.key,
    source.kind === 'repositories' ? item.handle.toLowerCase() : item.handle])).sort();
}

export async function saveSource(panel: Pick<Panel, 'call'>, agentId: string, source: Source) {
  validate(source);
  const args = { agentId, version: source.version, idempotencyKey: crypto.randomUUID() };
  let current: Source;
  const links: NonNullable<Data<'set_agent_repositories'>['setup']>[] = [];
  if (source.kind === 'repositories') {
    const repositories = source.items.filter(item => item.selected).map(({ handle, chosen, accountVersion }) => ({
      repository: handle, ...(!chosen && accountVersion ? { accountVersion } : {}),
    }));
    const result = await panel.call('set_agent_repositories', { ...args, repositories });
    if (result.status === 'needs_setup' && result.setup) links.push(result.setup, ...result.moreSetups ?? []);
    else if (result.status !== 'done' && result.status !== 'unchanged') throw new Notice(result.summary);
    current = repositorySource(await panel.call('get_agent', { agentId }));
  } else {
    await panel.call('set_connection_access', { ...args, connectionId: source.connection.connectionId, choice: choice(source) });
    current = await connectionSource(agentId, source.connection, request => panel.call('get_connection_access', request));
  }
  if (JSON.stringify(selection(source)) !== JSON.stringify(selection(current))) throw incomplete();
  return links;
}
