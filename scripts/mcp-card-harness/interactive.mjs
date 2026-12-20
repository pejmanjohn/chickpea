import assert from 'node:assert/strict';
import { FIVE_ZERO_TOOLS } from '../../src/management/mcp-v5/tools.ts';

/** Scripted provider replies for the three opt-in cards. The host loads the published resources from Core. */
export function interactiveFixture() {
  const agentId = 'agent_support';
  const version = '0123456789abcdef';
  const page = n => 'page_' + String(n).padStart(32, '0');
  const connections = [
    { connectionId: 'notion', name: 'Notion', resourcePicker: 'pages' },
    { connectionId: 'drive', name: 'Google Drive', resourcePicker: 'files' },
  ];
  const agent = { agentId, version, name: 'Docs Guide', links: {}, repositories: [{ repository: 'acme/docs' }], connections };
  const posts = ['Verification emails never arrived', 'Signup links expired', 'School networks blocked signup'].map(text => ({ text }));
  const preview = {
    agentId, name: 'Product Feedback', destination: '#product-feedback', scheduleName: 'Weekday scan',
    scheduleId: 'scan', idempotencyKey: 'existing', runToken: 'preview', practiceId: 'pv_fixture', status: 'done',
    reportDate: '2026-12-18', verdict: 'would_post', post: posts[0], posts, toolsUsed: [], gaps: [], note: 'Private preview',
    components: posts.map((_, i) => ({
      ...(i ? { post: i + 1 } : {}), shows: 'thread', kind: 'next_steps', state: 'open',
      buttons: [{ opens: 'link', label: 'Examples' }, { opens: 'press', label: 'Ignore for 30 days' }],
    })),
  };
  let chosen = [page(1)];
  let started = false;
  let connected = false;
  let grant;
  const setup = () => ({
    status: 'waiting', version, channel: { id: 'C1', label: 'incidents', agentAnswers: true, creatorMayPost: true },
    services: [
      { service: 'github', required: true, state: 'connected' },
      { service: 'pagerduty', required: true, state: connected ? 'connected' : 'not_connected' },
    ],
    schedules: [
      { name: 'Daily incident digest', task: 'Summarize open incidents.', key: 'daily', cron: '0 9 * * 1-5',
        timezone: 'America/Los_Angeles', post: 'when_changed', needs: connected ? [] : [{ service: 'pagerduty', state: 'not_connected' }] },
      ...started ? [] : [{ name: 'Weekly reliability review', task: 'Summarize merged GitHub fixes.', key: 'weekly',
        cron: '0 10 * * 1', timezone: 'America/Los_Angeles', post: 'always', needs: [] }],
    ],
  });
  const result = (name, data, held) => ({
    content: [{ type: 'text', text: '' }], structuredContent: FIVE_ZERO_TOOLS[name].output.parse(data),
    _meta: { 'chickpea/tool': name, ...held && { 'chickpea/held': { confirmToken: held } } },
  });
  const scenes = {
    access: () => result('show_access_picker', { ...agent, nextStep: 'Choose resources.' }),
    preview: () => result('show_schedule_preview', { ...preview, nextStep: 'Review privately.' }),
    setup: () => result('show_agent_setup', { ...setup(), agentId, name: 'Incident Triage', nextStep: 'Review before starting.' }),
  };
  const calls = [];
  async function call(name, args, core) {
    calls.push({ name, args });
    FIVE_ZERO_TOOLS[name].input.parse(args);
    switch (name) {
      case 'get_agent': {
        const base = (await core(name, args)).structuredContent;
        return result(name, { ...base, ...agent, links: base.links,
          connections: connections.map(c => ({ ...c, kind: 'service', status: 'ready' })) });
      }
      case 'list_repository_accounts':
        return result(name, { accounts: [{ repository: 'acme/*', accountVersion: version }] });
      case 'list_repositories':
        return result(name, { repositories: [{ repository: 'acme/launch', private: true, defaultBranch: 'main' }] });
      case 'get_connection_access': {
        const base = { agentId, version, connectionId: args.connectionId, complete: true };
        if (args.connectionId === 'drive') return result(name, { ...base, kind: 'files', ...args.query ? {
          choices: [{ label: 'Launch notes', chosen: false, handle: 'https://docs.google.com/document/d/example' }],
        } : { mode: 'only', choices: [], canSearch: true } });
        const choices = ['Overview', 'Launch checklist', 'Pitch <img src=x>'].map((label, i) =>
          ({ label, handle: page(i + 1), chosen: chosen.includes(page(i + 1)) }));
        return result(name, { ...base, kind: 'pages', mode: 'only', choices });
      }
      case 'set_connection_access':
        if (args.connectionId === 'drive') return { content: [], structuredContent: { error: { code: 'changed_since_read', message: 'Selection changed.' } } };
        chosen = args.choice.pages;
        return result(name, { summary: 'Saved' });
      case 'practice_agent':
        return result(name, { status: 'running', runToken: 'reaction', agent: preview.name, question: 'Ignore', nextStep: 'Check', note: '' });
      case 'get_practice_run':
        return result(name, { status: 'answered', runToken: 'reaction', agent: preview.name, question: 'Ignore',
          reply: 'I would leave signup links out for 30 days.', usage: { seconds: 1, charged: true }, nextStep: 'Done', note: '' });
      case 'get_agent_setup': return result(name, setup());
      case 'change_agent_setup':
        grant = 'private-confirmation';
        return result(name, { status: 'needs_confirmation', summary: 'Review', confirmation: {
          preview: 'Start weekly schedule?', expiresAt: '2099-01-01', inAdmin: true,
          ask: { question: 'Start?', consequence: 'Schedules can post in Slack and use metered services.', confirm: 'Start schedules', keep: 'Back' },
        } }, grant);
      case 'decline_change':
      case 'confirm_change':
        assert.equal(args.confirmToken, grant);
        grant = undefined;
        started = name === 'confirm_change';
        return result(name, { status: 'done', summary: started ? 'Schedules started: 1. Still waiting: 1.' : 'Nothing started.' });
      case 'connect_service':
        return result(name, { status: 'needs_setup', summary: 'Sign in',
          setup: { setupToken: 'private-link', what: 'PagerDuty', url: 'https://app.chickpea.example/setup' } });
      case 'get_setup_status':
        connected = true;
        return result(name, { status: 'done', what: 'PagerDuty' });
      default: throw new Error('Unexpected card call ' + name);
    }
  }
  return { scenes, call, calls };
}

export async function exerciseCards({ browser, open, shot, fixture }) {
  const see = text => browser.waitFor(`document.body.innerText.includes(${JSON.stringify(text)}) && !document.querySelector('[inert]')`, text);
  const click = text => browser.inCard(`[...document.querySelectorAll('button, label')].find(e => e.innerText.includes(${JSON.stringify(text)})).click()`);
  const writes = name => fixture.calls.filter(call => call.name === name).map(call => call.args);
  const capture = async name => {
    await shot(name);
    assert.ok(await browser.inCard('document.documentElement.scrollWidth <= innerWidth'), name + ' fits');
    assert.doesNotMatch(await browser.inCard('document.body.innerText'), /private-confirmation|private-link|pv_fixture/);
    assert.deepEqual(await browser.cardLogged(), []);
  };
  await open('access');
  await see('Launch checklist');
  assert.equal(await browser.inCard('document.querySelectorAll(".choice img").length'), 0);
  await click('Launch checklist');
  await browser.inCard('document.querySelector("input[type=search]").value = "Launch"');
  await click('Search');
  await see('Launch notes');
  await click('Launch notes');
  await see('2 added');
  await capture('access-selection');
  await click('Review changes');
  await see('Keep (1)');
  await capture('access-review');
  assert.equal(writes('set_connection_access').length, 0);
  await click('Save access');
  await see('1 of 2 sources saved');
  assert.deepEqual(writes('set_connection_access').map(args => args.choice.kind), ['pages', 'files']);
  assert.equal(writes('set_connection_access')[0].choice.pages.length, 2);
  await capture('access-partial');

  await open('preview');
  await see('Signup links expired');
  await capture('preview-posts');
  assert.equal(writes('practice_agent').length, 0);
  await browser.inCard('document.querySelectorAll("article")[1].querySelector("button").click()');
  await see('leave signup links out');
  assert.deepEqual(writes('practice_agent').map(a => a.press), [{ post: 2, nextStep: 'Ignore for 30 days' }]);
  assert.equal(writes('get_practice_run')[0].runToken, 'reaction');
  assert.deepEqual(await browser.inCard('[...document.querySelectorAll("article")].map(e => e.querySelectorAll("button").length)'), [1, 0, 1]);
  await capture('preview-reaction');

  await open('setup');
  await see('Review 1 schedule');
  await capture('setup-waiting');
  await click('Review 1 schedule');
  await see('Summarize merged GitHub fixes.');
  await capture('setup-review');
  assert.equal(writes('confirm_change').length, 0);
  await click('Back');
  await see('Nothing started.');
  assert.equal(writes('decline_change').length, 1);
  await click('Review 1 schedule');
  await see('Start schedules');
  await click('Start schedules');
  await see('Schedules started: 1');
  await click('Connect PagerDuty');
  await see('Open secure setup');
  assert.equal(await browser.host('window.harness.links.length'), 0);
  await click('Open secure setup');
  assert.equal((await browser.linksOpened(1)).length, 1);
  await see('Sign-in finished');
  assert.equal(writes('confirm_change').length, 1);
  await capture('setup-connected');
}
