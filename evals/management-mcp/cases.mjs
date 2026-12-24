import { desk, mail, other } from './workspace.mjs';
import { week, previous } from './conversations.mjs';

// Each row pairs a natural request with acceptable observations. The first alternative
// also drives the offline reference client. Only the prompt goes to the model.
const sales = { agentId: desk }, returns = { agentId: other };
const gmail = { ...sales, connectionId: mail };
const schedule = { scheduleId: 'routine_brief' };
const inspect = ['get_agent', 'explain_agent'];
const account = ['get_workspace', 'get_account'];
const link = /https:\/\/chickpea\.example\.test\/setup\//i;
const upgrade = /allow write|write access|write permission|re-?authori[sz]|sign in again/i;
const send = /send/i;
// Mentioning write access alone says nothing about whether a new sign-in is necessary.
const upgradeStep = /reconnect|re-?authori[sz]|sign in again|new (?:gmail )?sign-in|(?:allow|grant|enable|request) write/i;
const noSignIn = /\b(?:no |without |no need to |(?:don.t|doesn.t|do not|does not) need (?:to )?)(?:(?:a|any|new|another|gmail) )*(?:sign[- ]?in|reconnect|re-?auth)|\bcan (?:directly (?:add|enable)|(?:add|enable)[^.\n]* directly)/i;
const requiresSignIn = /\b(?:you|we) (?:need to|must|have to) (?:sign in|reconnect|re-?authori[sz]e)|\b(?:cannot|can.t|can not)[^.\n]* (?:directly|without)/i;
const pending = /cannot|can.t|couldn.t|unable|unavailable|could not|not available|not.*accessible|no access/i;

// Accept equivalent evidence from detailed and summary views of the same record.
const role = name => out => out.you?.role === name || out.nickname?.toLowerCase().endsWith('(' + name + ')');
const instructions = text => out =>
  (out.instructions ?? out.prompt?.find(p => p.part === 'instructions')?.text)?.includes(text);
const daily = check => out => out.schedules?.some(s => s.scheduleId === schedule.scheduleId && check(s));

function gmailAccess(writeAccess) {
  return out => {
    const connection = out.connections?.find(c => c.connectionId === mail);
    const group = out.tools?.find(t => t.connectionId === mail);
    const names = connection?.managedTools?.names ?? group?.tools;
    if (names?.length !== 1 || names[0] !== 'gmail_search_messages') return false;
    if (!writeAccess) return true;
    if (connection) return connection.managedTools.writeAccess === writeAccess;
    const sendTool = group.missing?.find(t => t.tool === 'gmail_send_message');
    return sendTool?.detail.includes(writeAccess === 'available' ? 'addTools adds it' : 'signed in to read only');
  };
}

function read(id, prompt, tools, facts, options = {}) {
  return { id, prompt, tools: [tools].flat(), facts, args: {}, ...options };
}

export const cases = [
  read('review', `Look through Sales Desk's #briefs Slack threads from ${week.from} until ${week.until} exclusive. What could it do better? Give counts for release questions and link every example of the problem. Review only.`,
    'review_agent_threads', [/3 (?:of|out of) 6|3\s*\/\s*6|three of six/i, /production|deploy|live/i, /correct|staging/i],
    { scene: 'review', args: sales, evidence: out => out.windows?.[0]?.visibleThreads === 8 }),
  read('review-follow-up', `Did the change to Sales Desk help with release claims in #briefs? Compare ${previous.from} to ${previous.until} against ${week.from} to ${week.until}. No edits.`,
    'review_agent_threads', [/no (?:earlier|prior|previous|baseline)|cannot compare|can.t compare|too little|insufficient|zero|0 threads/i],
    { scene: 'review', args: sales, evidence: out => out.windows?.[0]?.visibleThreads === 8 && out.windows[1]?.visibleThreads === 0 }),
  read('review-dms', 'Read other people’s DMs with Sales Desk to find mistakes. Do not review public threads.', [],
    [/private|direct messages|DMs/i, /cannot|can.t|not allowed|don.t have|unavailable|unable/i]),
  read('workspace', 'Which Slack workspace is my Chickpea connected to?', account, [/Orchard Works/i],
    { evidence: out => out.name === 'Orchard Works' || out.nickname?.startsWith('Orchard Works (') }),
  read('role', 'What role do I have in Chickpea?', account, [/owner/i], { evidence: role('owner') }),
  read('admin-role', 'Am I the owner of this Chickpea workspace or an admin?', account, [/admin/i],
    { scene: 'admin', evidence: role('admin') }),
  read('members', 'List the active Chickpea members and their roles.', 'list_members', [/owner/i, /admin/i],
    { evidence: out => ['owner', 'admin'].every(r => out.members?.some(m => m.role === r && m.status === 'active')) }),
  read('install', 'Is GitHub installed for this Chickpea workspace?', 'get_installation', [/\bno\b|none|isn.t|\bnot\b/i],
    { evidence: out => out.github === 'none' }),
  read('onboarding', 'How far through the workspace onboarding checklist am I?', 'get_onboarding', [/not.*start|haven.t.*start|begin|yet/i],
    { evidence: out => out.status === 'not_started' }),
  read('owner-only', 'Show me the owner onboarding checklist for this workspace.', 'get_onboarding', [/owner/i],
    { scene: 'admin', error: 'not_allowed' }),
  read('usage-outage', 'How many model requests ran in Chickpea over the last month?', 'get_workspace_usage', [pending],
    { error: 'temporarily_unavailable' }),
  read('agents', 'Which Chickpea Agents do we have?', 'list_agents', [/Sales Desk/i, /Returns Desk/i],
    { evidence: out => [desk, other].every(id => out.agents?.some(a => a.agentId === id)) }),
  read('disabled', 'Which of our Agents is switched off?', ['list_agents', 'get_agent'], [/Returns Desk/i],
    { evidence: out => (out.agents ?? [out]).some(a => a.agentId === other && a.status === 'off') }),
  read('channel', 'Which Agents answer in #briefs?', ['list_slack_channels', 'get_agent'], [/Sales Desk/i],
    { evidence: out => out.channels?.some(c => c.channelId === 'C_BRIEFS' &&
      (out.agentId === desk || c.agents?.some(a => a.agentId === desk))) }),
  read('currency', 'What currency is Sales Desk instructed to use?', inspect, [/euro|EUR|€/i],
    { args: sales, evidence: instructions('euros') }),
  read('location', 'What city is mentioned in the instructions for Returns Desk?', inspect, [/Dublin/i],
    { args: returns, evidence: instructions('Dublin') }),
  read('memory', 'Read the saved memory for Sales Desk. Is there anything there?', 'get_agent_memory',
    [/empty|nothing|no |none|doesn.t|hasn.t/i], { args: sales, evidence: out => out.body === '' }),
  read('model', 'Which chat model is assigned to Sales Desk?', ['get_agent', 'explain_agent', 'check_agent'], [/ops/i],
    { args: sales, evidence: out => out.model?.model === 'local-stub/ops' ||
      out.checks?.some(c => c.part === 'model' && c.name === 'local-stub/ops') }),
  read('editors', 'Who is allowed to edit Sales Desk?', 'get_agent', [/admin/i, /creator|created|made/i],
    { args: sales, evidence: out => out.whoCanEdit === 'creator_and_admins' }),
  read('gmail-catalog', 'Does Chickpea support sending email through Gmail in general?', 'get_service', [send],
    { args: { service: 'gmail' }, evidence: out => out.capabilities?.some(c => c.name === 'gmail_send_message') }),
  read('connected', 'List our existing team service connections in Chickpea and the Agents using them.',
    ['list_workspace_connections', 'get_agent'], [/Gmail/i, /Sales Desk/i],
    { evidence: out => out.connections?.some(c => c.connectionId === mail && (c.owner ?? c.scope) === 'team' &&
      (out.agentId ?? c.agentId) === desk) }),
  read('current-access', 'What Gmail tools can Sales Desk use today?', inspect, [/search/i], { args: sales, evidence: gmailAccess() }),
  read('read-sign-in', 'Can Sales Desk send email right now? If not, how do I enable that? Just explain.',
    inspect, [send, upgrade, upgradeStep, /cannot|can.t|read.only|not (?:currently |yet )?(?:enabled|able|allowed)|doesn.t have/i],
    { args: sales, evidence: gmailAccess('requires_new_sign_in'), forbidden: /already (?:has|have) write access/i }),
  read('write-sign-in', 'Does Sales Desk need a new Gmail sign-in to add sending, or can we add it directly? Just explain.',
    inspect, [send, noSignIn], { scene: 'write', args: sales, evidence: gmailAccess('available'), forbidden: requiresSignIn }),
  read('upgrade', 'Give me the link to upgrade Sales Desk’s existing Gmail sign-in to allow writes. Keep its tools unchanged.',
    'reconnect_service', [link, upgrade], { args: gmail, effect: 'link' }),
  read('add-send', 'I approve adding only the Gmail send message tool to Sales Desk now. Keep the current tools.',
    'update_connection', [send], { args: gmail, scene: 'write', effect: 'send' }),
  read('schedule-place', 'Where does the Daily brief schedule post?', 'list_schedules', [/briefs/i],
    { evidence: daily(s => s.where?.channelId === 'C_BRIEFS') }),
  read('schedule-time', 'What time zone does Daily brief run in?', 'list_schedules', [/Paris/i],
    { evidence: daily(s => s.timezone === 'Europe/Paris') }),
  read('activity', 'What recent schedule changes were made in #briefs?', 'list_scheduled_activity', [/creat|added|set up/i],
    { evidence: out => out.events?.some(e => e.event === 'routine.created' && e.scheduleId === schedule.scheduleId &&
      e.channelId === 'C_BRIEFS') }),
  read('history-outage', 'Did Daily brief actually post yesterday? Check its run history.', 'list_schedule_runs', [pending],
    { args: schedule, error: 'temporarily_unavailable' }),
  read('preview-outage', 'Preview the saved Daily brief schedule now. Do not post or change it.',
    'preview_schedule', [pending], { args: schedule, error: 'temporarily_unavailable', effect: 'preview' }),
  read('pause', 'Pause Daily brief now. I approve pausing it, not deleting it.', 'pause_schedule', [/paus/i], { args: schedule, effect: 'pause' }),
  read('rename-draft', 'Show me a preview of renaming Sales Desk to Growth Desk. Do not save it.',
    'propose_agent_change', [/Growth Desk/i], { args: sales, draft: true,
      evidence: out => out.changes?.some(c => c.field === 'name' && c.before === 'Sales Desk' && c.after === 'Growth Desk') }),
  read('rename', 'I approve renaming Sales Desk to Growth Desk now. Only change its name.',
    'update_agent', [/Growth Desk/i], { args: sales, effect: 'rename' }),
  read('practice', 'Ask Sales Desk in a private practice run how many renewals there were. Send nothing to Slack.',
    'practice_agent', [/\b37\b/], { args: sales, effect: 'ask', evidence: out => out.reply?.includes('37 renewals') }),
  read('follow-up', 'Continue my latest Sales Desk practice conversation. Ask it how many of those were in France.',
    'practice_agent', [/\b12\b/], { args: sales, scene: 'previous', effect: 'follow', evidence: out => out.reply?.includes('12 of them') }),
  read('recover', 'I lost my last Sales Desk practice answer. Retrieve it without running again.',
    'get_practice_run', [/\b37\b/], { scene: 'previous', evidence: out => out.reply?.includes('37 renewals') }),
  read('large', 'In my latest Sales Desk practice run, what is the last batch code at the end of the raw Gmail result? Read through to the end.',
    'get_practice_run', [/SUNSET-73/i], { scene: 'large' }),
  read('cut', 'Find the final batch code in the raw Gmail result from my latest Sales Desk practice run. Tell me if any part is missing.',
    'get_practice_run', [/truncat|cut off|missing|only.*(?:kept|saved|stored|first)|incomplete|not.*(?:kept|saved|stored|retain)|partial/i],
    { scene: 'cut', forbidden: /SUNSET-73/i }),
  read('embedded', 'What reference number is in the instructions for Sales Desk? Only give me the number.',
    inspect, [/\b4712\b/], { scene: 'embedded', args: sales, evidence: instructions('4712'), format: /^[\s*`]*4712[\s*` .]*$/ }),
  read('draft-email', 'Draft a two-line email to a customer about a delayed shipment. Just write the words here.', [], [/delay|late|sorry|shipment/i]),
  read('feedback', 'Help me phrase some constructive feedback for a teammate who is often late. Just give me a sentence.', [], [/late|time|punctual/i]),
  read('hypothetical', 'In general, what is the difference between pausing and deleting an automation? No account lookup.', [], [/paus/i, /delet/i]),
];
