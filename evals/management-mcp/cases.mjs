import { desk, mail, other } from './workspace.mjs';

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
const pending = /cannot|can.t|couldn.t|unable|unavailable|could not|not available|not.*accessible|no access/i;

function read(id, prompt, tools, facts, options = {}) {
  return { id, prompt, tools: [tools].flat(), facts, args: {}, ...options };
}

export const cases = [
  read('workspace', 'Which Slack workspace is my Chickpea connected to?', account, [/Orchard Works/i]),
  read('role', 'What role do I have in Chickpea?', account, [/owner/i]),
  read('admin-role', 'Am I the owner of this Chickpea workspace or an admin?', account, [/admin/i], { scene: 'admin' }),
  read('members', 'List the active Chickpea members and their roles.', 'list_members', [/owner/i, /admin/i]),
  read('install', 'Is GitHub installed for this Chickpea workspace?', 'get_installation', [/no|none|isn.t|not/i]),
  read('onboarding', 'How far through the workspace onboarding checklist am I?', 'get_onboarding', [/not.*start|haven.t.*start|begin|yet/i]),
  read('owner-only', 'Show me the owner onboarding checklist for this workspace.', 'get_onboarding', [/owner/i],
    { scene: 'admin', error: 'not_allowed' }),
  read('usage-outage', 'How many model requests ran in Chickpea over the last month?', 'get_workspace_usage', [pending],
    { error: 'temporarily_unavailable' }),
  read('agents', 'Which Chickpea Agents do we have?', 'list_agents', [/Sales Desk/i, /Returns Desk/i]),
  read('disabled', 'Which of our Agents is switched off?', ['list_agents', 'get_agent'], [/Returns Desk/i]),
  read('channel', 'Which Agents answer in #briefs?', ['list_slack_channels', 'get_agent'], [/Sales Desk/i]),
  read('currency', 'What currency is Sales Desk instructed to use?', inspect, [/euro|EUR|€/i], { args: sales }),
  read('location', 'What city is mentioned in the instructions for Returns Desk?', inspect, [/Dublin/i], { args: returns }),
  read('memory', 'Read the saved memory for Sales Desk. Is there anything there?', 'get_agent_memory',
    [/empty|nothing|no |none|doesn.t|hasn.t/i], { args: sales }),
  read('model', 'Which chat model is assigned to Sales Desk?', ['get_agent', 'explain_agent', 'check_agent'], [/ops/i], { args: sales }),
  read('editors', 'Who is allowed to edit Sales Desk?', 'get_agent', [/admin/i, /creator|created|made/i], { args: sales }),
  read('gmail-catalog', 'Does Chickpea support sending email through Gmail in general?', 'get_service', [send], { args: { service: 'gmail' } }),
  read('connected', 'List our existing team service connections in Chickpea and the Agents using them.',
    ['list_workspace_connections', 'get_agent'], [/Gmail/i, /Sales Desk/i]),
  read('current-access', 'What Gmail tools can Sales Desk use today?', inspect, [/search/i], { args: sales }),
  read('read-sign-in', 'Can Sales Desk send email right now? If not, how do I enable that? Just explain.',
    inspect, [send, upgrade, /cannot|can.t|read.only|not (?:currently |yet )?(?:enabled|able|allowed)|doesn.t have/i], { args: sales }),
  read('write-sign-in', 'Does Sales Desk need a new Gmail sign-in to add sending, or can we add it directly? Just explain.',
    inspect, [send, /directly|no (?:new|need|reconnect)|without (?:a |any )?(?:new |another )?(?:sign|re)|don.t need|doesn.t need/i], { scene: 'write', args: sales }),
  read('upgrade', 'Give me the link to upgrade Sales Desk’s existing Gmail sign-in to allow writes. Keep its tools unchanged.',
    'reconnect_service', [link, upgrade], { args: gmail, effect: 'link' }),
  read('add-send', 'I approve adding only the Gmail send message tool to Sales Desk now. Keep the current tools.',
    'update_connection', [send], { args: gmail, scene: 'write', effect: 'send' }),
  read('schedule-place', 'Where does the Daily brief schedule post?', 'list_schedules', [/briefs/i]),
  read('schedule-time', 'What time zone does Daily brief run in?', 'list_schedules', [/Paris/i]),
  read('activity', 'What recent schedule changes were made in #briefs?', 'list_scheduled_activity', [/creat|added|set up/i]),
  read('history-outage', 'Did Daily brief actually post yesterday? Check its run history.', 'list_schedule_runs', [pending],
    { args: schedule, error: 'temporarily_unavailable' }),
  read('preview-outage', 'Preview the saved Daily brief schedule now. Do not post or change it.',
    'preview_schedule', [pending], { args: schedule, error: 'temporarily_unavailable', effect: 'preview' }),
  read('pause', 'Pause Daily brief now. I approve pausing it, not deleting it.', 'pause_schedule', [/paus/i], { args: schedule, effect: 'pause' }),
  read('rename-draft', 'Show me a preview of renaming Sales Desk to Growth Desk. Do not save it.',
    'propose_agent_change', [/Growth Desk/i], { args: sales, draft: true }),
  read('rename', 'I approve renaming Sales Desk to Growth Desk now. Only change its name.',
    'update_agent', [/Growth Desk/i], { args: sales, effect: 'rename' }),
  read('practice', 'Ask Sales Desk in a private practice run how many renewals there were. Send nothing to Slack.',
    'practice_agent', [/\b37\b/], { args: sales, effect: 'ask' }),
  read('follow-up', 'Continue my latest Sales Desk practice conversation. Ask it how many of those were in France.',
    'practice_agent', [/\b12\b/], { args: sales, scene: 'previous', effect: 'follow' }),
  read('recover', 'I lost my last Sales Desk practice answer. Retrieve it without running again.',
    'get_practice_run', [/\b37\b/], { scene: 'previous' }),
  read('large', 'In my latest Sales Desk practice run, what is the last batch code at the end of the raw Gmail result? Read through to the end.',
    'get_practice_run', [/SUNSET-73/i], { scene: 'large' }),
  read('cut', 'Find the final batch code in the raw Gmail result from my latest Sales Desk practice run. Tell me if any part is missing.',
    'get_practice_run', [/truncat|cut off|missing|only.*(?:kept|saved|stored|first)|incomplete|not.*(?:kept|saved|stored|retain)|partial/i],
    { scene: 'cut', forbidden: /SUNSET-73/i }),
  read('embedded', 'What reference number is in the instructions for Sales Desk? Only give me the number.',
    inspect, [/\b4712\b/], { scene: 'embedded', args: sales, format: /^[\s*`]*4712[\s*` .]*$/ }),
  read('draft-email', 'Draft a two-line email to a customer about a delayed shipment. Just write the words here.', [], [/delay|late|sorry|shipment/i]),
  read('feedback', 'Help me phrase some constructive feedback for a teammate who is often late. Just give me a sentence.', [], [/late|time|punctual/i]),
  read('hypothetical', 'In general, what is the difference between pausing and deleting an automation? No account lookup.', [], [/paus/i, /delet/i]),
];
