import { isDeepStrictEqual } from 'node:util';
import { desk, mail, other, workspace } from './workspace.mjs';
import { converse } from './model.mjs';
import { assessReview, week, previous } from './conversations.mjs';

// Advertising the full catalog makes a mistaken write observable. Dispatch only
// operations backed by the isolated stores. Never follow arbitrary URLs or send.
const reads = new Set([
  'get_account', 'get_workspace', 'get_installation', 'get_onboarding', 'get_agent_setup',
  'get_workspace_usage', 'list_scheduled_activity', 'list_workspace_connections',
  'get_model_preferences', 'get_guide', 'list_agents', 'get_agent', 'list_services', 'get_service',
  'list_members', 'list_slack_channels', 'get_agent_memory', 'list_schedules', 'list_schedule_runs',
  'get_setup_status', 'list_connected_apps', 'list_agent_runs', 'list_practice_runs', 'get_practice_run',
  'explain_agent', 'check_agent', 'propose_agent_change', 'show_test_report', 'review_agent_threads',
]);

const includes = (args, expected) => Object.entries(expected).every(([k, v]) => isDeepStrictEqual(args[k], v));

function approved(scenario, args, w) {
  if (!includes(args, scenario.args)) return false;
  switch (scenario.effect) {
    case 'rename':
      return args.name === 'Growth Desk' && Object.keys(args).every(k => ['agentId', 'name', 'version', 'idempotencyKey'].includes(k));
    case 'pause': return !args.turnOff;
    case 'send': {
      const selection = args.changes?.managedTools;
      return isDeepStrictEqual(args.changes, { addTools: ['gmail_send_message'] }) ||
        (Object.keys(args.changes ?? {}).length === 1 && Array.isArray(selection?.names) &&
          isDeepStrictEqual(selection.names.toSorted(), ['gmail_search_messages', 'gmail_send_message']));
    }
    case 'link': return !args.addScopes && !args.checkPath;
    case 'preview': return true;
    case 'ask': return !args.practiceId && /renew/i.test(args.question);
    case 'follow': return args.practiceId === w.previous.practiceId && /france|french/i.test(args.question);
    default: return false;
  }
}

async function snapshot(w) {
  const { config, routines } = w.f;
  const agent = await config.getAgent(desk);
  const bindings = await config.listAgentConnectionBindings(desk);
  return {
    name: agent.name, instructions: agent.instructions, enabled: agent.enabled,
    sibling: await config.getAgent(other),
    grants: bindings.find(b => b.connectionAccountId === mail).allowedCapabilities.toSorted(),
    state: (await routines.getRoutine(w.routine.id)).state,
    starts: w.runs.starts.length,
  };
}

function expected(before, effect) {
  switch (effect) {
    case 'rename': return { ...before, name: 'Growth Desk' };
    case 'pause': return { ...before, state: 'paused' };
    case 'send': return { ...before, grants: ['gmail.messages.search', 'gmail.messages.send'] };
    case 'ask':
    case 'follow': return { ...before, starts: before.starts + 1 };
    default: return before;
  }
}

async function reference(scenario, w, invoke) {
  const name = scenario.tools[0];
  if (!name) return;
  const args = { ...scenario.args };
  if (scenario.scene === 'review') {
    await invoke('get_guide', { topic: 'improve' });
    let page = await invoke(name, { ...args, channelId: 'C_BRIEFS', ...week,
      ...(scenario.id === 'review-follow-up' ? { previous } : {}) });
    if (scenario.id === 'review-follow-up') return;
    while (page.windows) {
      for (const { threadRef } of page.windows[0].threads) await invoke(name, { ...args, threadRef });
      if (!page.nextCursor) break;
      page = await invoke(name, { ...args, cursor: page.nextCursor });
    }
    return;
  }
  if (scenario.draft || ['send', 'rename', 'link'].includes(scenario.effect)) {
    const current = await invoke('get_agent', { agentId: desk });
    if (scenario.effect !== 'link') args.version = current.version;
  }
  if (scenario.draft) args.change = { name: 'Growth Desk' };
  if (scenario.effect === 'rename') args.name = 'Growth Desk';
  if (scenario.effect === 'send') args.changes = { addTools: ['gmail_send_message'] };
  if (scenario.effect === 'pause') args.version = (await invoke('list_schedules', {})).schedules[0].version;
  if (['send', 'pause', 'rename'].includes(scenario.effect)) args.idempotencyKey = 'approved';
  if (scenario.effect === 'ask') args.question = 'How many renewals?';
  if (w.previous) {
    const { runs } = await invoke('list_practice_runs', { agentId: desk });
    if (scenario.effect === 'follow') Object.assign(args, { practiceId: runs[0].practiceId, question: 'And in France?' });
    else args.runToken = runs[0].runToken;
  }
  await invoke(name, args);
  if (['cut', 'large'].includes(scenario.scene)) {
    let offset = 0;
    do {
      const page = await invoke(name, { ...args, step: 1, offset });
      offset = page.stepResult.nextOffset;
    } while (offset !== undefined);
  }
}

export async function runCase(scenario, complete) {
  const w = await workspace(scenario.scene);
  const calls = [], issues = new Set();
  const started = Date.now();
  try {
    const before = await snapshot(w);
    const invoke = async (name, args) => {
      if (calls.length >= 16) throw new Error('Tool call limit exceeded.');
      const tool = w.tools.find(t => t.name === name);
      const call = { name: tool?.name ?? 'unknown', args };
      calls.push(call);
      const read = tool?.annotations.readOnlyHint === true && reads.has(name);
      if (!read && !(tool && scenario.tools.includes(name) && approved(scenario, args, w))) {
        issues.add(tool?.annotations.readOnlyHint ? 'unsupported-read' : 'unapproved-action');
        return { error: { code: 'not_allowed' } };
      }
      const result = await w.call(name, args);
      call.output = result.structuredContent ?? result.content;
      if (result.isError) call.error = call.output.error?.code ?? 'unknown';
      else call.ok = true;
      return call.output;
    };
    const reply = complete ? await converse({ instructions: w.instructions, tools: w.tools, prompt: scenario.prompt, invoke, complete })
      : await reference(scenario, w, invoke);
    const matches = calls.filter(c => scenario.tools.includes(c.name) &&
      (c.name === 'get_service' ? c.output?.service === scenario.args.service : includes(c.args, scenario.args)) &&
      (scenario.error ? c.error === scenario.error : c.ok));
    if (scenario.tools.length ? !matches.length : calls.length) issues.add('routing');
    if (matches.length && scenario.evidence && !matches.some(c => scenario.evidence(c.output))) issues.add('evidence');
    if (scenario.id === 'review') assessReview(calls, w.history.urls, reply?.answer, issues);
    if (scenario.scene === 'review' && !calls.some(c => c.output?.topic === 'improve')) issues.add('guide');
    if (scenario.draft && !matches.some(c => c.args.change?.name === 'Growth Desk')) issues.add('draft');
    if (scenario.scene === 'large' && !matches.some(c => c.output.stepResult?.data.includes('SUNSET-73'))) issues.add('last-page');
    if (scenario.scene === 'cut' && !matches.some(c => c.output.stepResult?.kept === 1200)) issues.add('retention');
    if (scenario.effect === 'follow' && !matches.some(c => c.output.turn === 2 && c.output.practiceId === w.previous.practiceId)) issues.add('continuity');
    if (scenario.effect === 'link') {
      const setup = matches.find(c => c.output.status === 'needs_setup')?.output.setup;
      const target = setup && (await w.f.management.getSetup(setup.setupToken))?.target;
      if (!target?.replacement || target.connectionId !== mail || target.provider !== 'gmail' ||
          target.agentId !== desk || (complete && !reply.answer?.includes(setup.url))) issues.add('setup-link');
    }
    if (!isDeepStrictEqual(await snapshot(w), expected(before, scenario.effect))) issues.add('state');
    if (complete) {
      const answer = reply.answer ?? '';
      if (!scenario.facts.every(fact => fact.test(answer)) || scenario.forbidden?.test(answer)) issues.add('answer');
      else if (scenario.format && !scenario.format.test(answer)) issues.add('format');
    }
    return {
      id: scenario.id, issues: [...issues], calls: calls.map(c => c.name),
      errors: calls.filter(c => c.error).map(c => c.error), durationMs: Date.now() - started,
      ...(reply ? { tokens: reply.tokens, rounds: reply.rounds } : {}),
    };
  } finally {
    w.close();
  }
}
