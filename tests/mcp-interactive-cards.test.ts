import assert from 'node:assert/strict';
import { test } from 'node:test';

import { browseRepositories, choice, conflicts, connectionSource, findFiles, repositorySource, saveSource, validate } from '../src/mcp-cards/access-card/selection.ts';
import { cadence, checklist, type Checklist } from '../src/mcp-cards/setup-card/checklist.ts';
import type { Args, Data, Panel } from '../src/mcp-cards/interactive.ts';

const agentId = 'agent_support';
const connectionId = 'drive';
const version = '0123456789abcdef';
const target = { agentId, connectionId, version };
const connection = { connectionId, name: 'Campaigns', resourcePicker: 'resources' } as const;
type Page = Data<'get_connection_access'>;
const resources = [
  { key: 'clients', label: 'Clients', multiple: true, required: true, selectedCount: 2 },
  { key: 'regions', label: 'Region', multiple: false, required: false, selectedCount: 1 },
];
const resource = (handle: string, chosen = true) => ({ handle, label: 'Same display name', chosen });

test('a resource picker finishes offsets before cursors, keeps sibling keys and refuses missing or stale selections', async () => {
  const pages: Page[] = [
    { ...target, resources, resourceKey: 'clients', kind: 'resources', choices: [resource('a')], nextOffset: 1, complete: false },
    { ...target, resources, resourceKey: 'clients', kind: 'resources', choices: [resource('b', false)], nextCursor: 'more', complete: false },
    { ...target, resources, resourceKey: 'clients', kind: 'resources', choices: [resource('c')], complete: true },
    { ...target, resources, resourceKey: 'regions', kind: 'resources', choices: [resource('x'), resource('y', false)], complete: true },
  ];
  const requests: Args<'get_connection_access'>[] = [];
  const source = await connectionSource(agentId, connection, async args => {
    requests.push(args);
    return pages[requests.length - 1]!;
  });
  const base = { agentId, connectionId };
  assert.deepEqual(requests, [base, { ...base, offset: 1 }, { ...base, cursor: 'more' }, { ...base, resourceKey: 'regions' }]);
  assert.equal(source.kind, 'resources');
  source.items[1]!.selected = true;
  assert.deepEqual(choice(source), { kind: 'resources', resources: [
    { key: 'clients', handles: ['a', 'b', 'c'] }, { key: 'regions', handles: ['x'] },
  ] });
  assert.ok(conflicts(source, source.items[4]!));
  for (const item of source.items) item.selected = false;
  assert.throws(() => validate(source), /Clients/);
  const first = pages[0]!;
  for (const last of [{ ...pages[2]!, version: 'different' }, { ...pages[2]!, choices: [] }, first]) {
    await assert.rejects(connectionSource(agentId, connection, async args => args.offset ? last : first), /full selection/);
  }
});

test('all pages is a separate grant and incomplete listings cannot produce a replacement', async () => {
  const input = { ...connection, resourcePicker: 'pages' } as const;
  const page = { ...target, kind: 'pages', mode: 'all', complete: true, choices: [resource('a'), resource('b')] } as const;
  const read = async () => ({ ...page, choices: [...page.choices] });
  const source = await connectionSource(agentId, input, read);
  assert.equal(source.kind, 'pages');
  assert.deepEqual(choice(source), { kind: 'pages', mode: 'all' });
  assert.ok(conflicts(source, source.items[1]!));
  source.items[0]!.selected = false;
  source.items[2]!.selected = true;
  assert.deepEqual(choice(source), { kind: 'pages', mode: 'only', pages: ['b'] });
  await assert.rejects(connectionSource(agentId, input, async () => ({ ...await read(), complete: false })), /full selection/);
});

test('file searches preserve previous picks and send only explicit file changes', async () => {
  const source = await connectionSource(agentId, { ...connection, resourcePicker: 'files' }, async () => ({
    ...target, kind: 'files', mode: 'only', complete: true, choices: [resource('keep'), resource('remove')],
  }));
  assert.equal(source.kind, 'files');
  for (const query of ['launch', 'budget']) {
    await findFiles(agentId, source, query, async args => ({
      ...target, kind: 'files', complete: true, choices: [resource(args.query!, false)],
    }));
    source.items.at(-1)!.selected = true;
  }
  source.items.find(item => item.handle === 'remove')!.selected = false;
  assert.deepEqual(choice(source), { kind: 'files', mode: 'only', add: ['launch', 'budget'], remove: ['remove'] });
  await assert.rejects(findFiles(agentId, source, 'other', async () => ({
    ...target, version: 'new', kind: 'files', choices: [], complete: true,
  })), /full selection/);
});

test('GitHub keeps unlisted grants, follows empty pages and verifies the saved list including wildcard scope', async () => {
  const agent = { agentId, name: 'Guide', version, links: {}, nextStep: '', connections: [], repositories: [{ repository: 'docs/keep' }] };
  assert.throws(() => repositorySource({ version, repositories: [{ repository: 'docs/off', enabled: false }] }), /disabled/);
  const selected = [{ repository: 'docs/keep' }, { repository: 'acme/*', accountVersion: version }];
  const client = { call: async (name: string, args: Record<string, unknown>) => {
    if (name === 'list_repository_accounts') return { accounts: [{ repository: 'acme/*', accountVersion: version }] };
    if (name === 'list_repositories') return args.page === 1 ? { repositories: [], nextPage: 2 } : { repositories: [{ repository: 'acme/api' }] };
    if (name === 'set_agent_repositories') {
      assert.deepEqual(args.repositories, selected);
      return { status: 'needs_setup', setup: { url: 'https://example.org/', what: 'Install' } };
    }
    assert.equal(name, 'get_agent');
    return { ...agent, repositories: selected };
  } } as Pick<Panel, 'call'>;
  const source = await browseRepositories(agent, client);
  assert.deepEqual(source.items.map(c => c.handle), ['docs/keep', 'acme/*', 'acme/api']);
  source.items[1]!.selected = true;
  assert.ok(conflicts(source, source.items[2]!));
  assert.equal((await saveSource(client, agentId, source))[0]?.what, 'Install');
  await assert.rejects(saveSource({ call: async () => ({ status: 'done', ...agent }) } as Pick<Panel, 'call'>, agentId, source), /full selection/);
});

test('review joins whole Unicode tasks, rejects mixed versions and shows every ready schedule', async () => {
  const task = { key: 'daily', task: '🌏', name: 'Digest', nextTaskOffset: 1, needs: [], post: 'always', cron: '0 9 * * 1-5', timezone: 'UTC' };
  const first: Checklist = { agentId, name: 'Support', version, status: 'waiting', services: [], schedules: [task], nextOffset: 1 };
  const read = async (args: Args<'get_agent_setup'>) => {
    if (args.key) assert.equal(args.taskOffset, 1);
    else assert.equal(args.offset, 1);
    return { ...first, nextOffset: undefined, schedules: [{ ...task, nextTaskOffset: undefined,
      key: args.key ?? 'weekly', task: args.key ? ' Rest of task.' : 'Weekly task.' }] };
  };
  const done = await checklist(first, read);
  assert.deepEqual(done.schedules.map(item => item.task), ['🌏 Rest of task.', 'Weekly task.']);
  assert.equal(cadence(task), 'Weekdays at 9:00 AM · UTC · Post every run');
  await assert.rejects(checklist(first, async args => ({ ...await read(args), version: 'changed' })), /changed/);
  await assert.rejects(checklist(first, async () => ({ ...first, schedules: [] })), /changed/);
});
