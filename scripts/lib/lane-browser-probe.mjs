/**
 * Page probes through a running lane browser daemon. A probe opens one tab of
 * its own over the Chrome DevTools protocol, waits for the page, reads its
 * address, title and text, and closes the tab. It never clicks, types, or reads
 * cookies. Loading a page still has the page's ordinary side effects: Admin
 * records an authorization check and refreshes the session, and the Slack
 * client marks the test account active, as any visit by the verifier would.
 *
 * The two sign-in probes also ask the service from inside the tab, with the
 * page's own session: Slack's `auth.test` and Admin's account API. The
 * session's credential stays in the page.
 */
import { openTab } from './lane-browser-tab.mjs';

const PROBE_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 5_000;
/** A page that is complete and unchanged for this many reads has settled, even if unrecognised. */
const STABLE_READS = 3;

/**
 * @returns {Promise<{ url: string, title: string, text: string, settled: boolean }>}
 */
export async function probePage({
  port, url, settledWhen = () => true, timeoutMs = PROBE_TIMEOUT_MS, extract,
  fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const base = `http://127.0.0.1:${port}`;
  const target = await (await fetchImpl(`${base}/json/new?about:blank`, { method: 'PUT', signal: AbortSignal.timeout(5_000) })).json();
  const socket = new WebSocketImpl(target.webSocketDebuggerUrl);
  try {
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = () => reject(new Error('Could not open the DevTools socket.'));
    });
    let sequence = 0;
    const pending = new Map();
    const failAll = (reason) => { for (const { reject } of pending.values()) reject(new Error(reason)); pending.clear(); };
    socket.onmessage = (message) => {
      const data = JSON.parse(String(message.data));
      if (data.id && pending.has(data.id)) { pending.get(data.id).resolve(data); pending.delete(data.id); }
    };
    // A closed tab or a stopped daemon must end the probe, not leave it waiting forever.
    socket.onclose = () => failAll('The DevTools socket closed.');
    socket.onerror = () => failAll('The DevTools socket failed.');
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      sequence += 1;
      const id = sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out.`)); }, CALL_TIMEOUT_MS);
      pending.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); }, reject: (error) => { clearTimeout(timer); reject(error); } });
      socket.send(JSON.stringify({ id, method, params }));
    });
    await send('Page.navigate', { url });
    const read = async () => {
      const reply = await send('Runtime.evaluate', {
        // `extract` is a caller's own expression (never page or user input), returned as `extra`.
        expression: `JSON.stringify({ state: document.readyState, url: location.href, title: document.title, text: document.body ? document.body.innerText.slice(0, 20000) : "", extra: ${extract ?? 'null'} })`,
        returnByValue: true,
      });
      try { return JSON.parse(reply.result?.result?.value ?? '{}'); } catch { return {}; }
    };
    const deadline = Date.now() + timeoutMs;
    let page = {};
    let previous = null;
    let stable = 0;
    while (Date.now() < deadline) {
      try { page = await read(); } catch { break; }
      const loaded = page.state === 'complete' && page.url && page.url !== 'about:blank';
      stable = loaded && previous !== null && page.text === previous ? stable + 1 : 0;
      previous = loaded ? page.text : null;
      if (loaded && (settledWhen(page) || stable >= STABLE_READS)) {
        return { url: page.url, title: page.title ?? '', text: page.text ?? '', extra: page.extra ?? null, settled: true };
      }
      await sleep(1_000);
    }
    return { url: page.url ?? '', title: page.title ?? '', text: page.text ?? '', extra: page.extra ?? null, settled: false };
  } finally {
    try { socket.close(); } catch { /* already closed */ }
    await fetchImpl(`${base}/json/close/${target.id}`, { signal: AbortSignal.timeout(5_000) }).catch(() => {});
  }
}

/**
 * Where the lane's Slack tab is: signed in means the client holds this
 * workspace's token, which is what the smoke's Slack tab waits for. The client
 * address alone shows for a moment before Slack redirects a revoked session to
 * sign in.
 */
export function slackSession(page, workspaceId) {
  const client = page.url.match(/^https:\/\/app\.slack\.com\/client\/([A-Z0-9]+)/u);
  // Grid redirects clients to an organization address. The address cannot
  // identify the workspace. Only auth.test for the requested team can.
  if (client && /^E[A-Z0-9]+$/u.test(client[1])) {
    return Array.isArray(page.extra) && page.extra.includes(workspaceId) ? 'verify_workspace' : 'unknown';
  }
  if (client && client[1] !== workspaceId) return 'other_workspace';
  if (client && Array.isArray(page.extra) && page.extra.includes(workspaceId)) return 'signed_in';
  // On the client's own address the phrase can be a message, so only the token speaks there.
  if (/signin|sign_in|get-started/iu.test(page.url) || (!client && /sign in to/iu.test(page.text))) return 'signed_out';
  return 'unknown';
}

/**
 * In the page: its address, whether it shows the sign-in phrase, and the
 * workspaces whose client token it holds, by ID only. The workspace's own
 * text stays in the page.
 */
function pageSlackState() {
  let teams = [];
  try {
    const all = JSON.parse(localStorage.getItem('localConfig_v2') || '{}').teams || {};
    teams = Object.keys(all).filter((id) => Boolean(all[id]) && typeof all[id].token === 'string');
  } catch {
    // A profile that never signed in holds no workspace.
  }
  return { state: document.readyState, url: location.href, text: document.body && /sign in to/i.test(document.body.innerText) ? 'sign in to' : '', extra: teams };
}

/**
 * In the page: Slack's `auth.test` with the client token of `teamId`. The
 * token is read and sent inside the page. Only `ok`, `team_id` and the error
 * code come back, each held to its own shape, so nothing else Slack answers
 * can cross to the caller.
 */
export async function pageSlackAuthTest(teamId) {
  let token;
  try {
    const team = (JSON.parse(localStorage.getItem('localConfig_v2') || '{}').teams || {})[teamId];
    token = team && typeof team.token === 'string' ? team.token : undefined;
  } catch {
    token = undefined;
  }
  if (!token) return { ok: false, team_id: null, error: 'no_client_token' };
  try {
    const body = new FormData();
    body.append('token', token);
    // Same-origin API path: the workspace host refuses the client's cross-origin fetch from app.slack.com.
    const answer = await (await fetch(`${location.origin}/api/auth.test`, { method: 'POST', body, credentials: 'include' })).json();
    const ok = answer.ok === true;
    return {
      ok,
      team_id: typeof answer.team_id === 'string' && /^[A-Z0-9]{1,24}$/.test(answer.team_id) ? answer.team_id : null,
      error: ok ? null : typeof answer.error === 'string' && /^[a-z0-9_]{1,64}$/.test(answer.error) ? answer.error : 'unreadable_answer',
    };
  } catch {
    return { ok: false, team_id: null, error: 'request_failed' };
  }
}

/** The answers that mean Slack no longer accepts the session, however the page looks. */
const SLACK_SIGNED_OUT = new Set(['no_client_token', 'invalid_auth', 'token_revoked', 'token_expired', 'account_inactive', 'not_authed']);

/** Reads the three fields again on this side, whatever the page sent. */
export function slackAuthState(answer, teamId) {
  const team = typeof answer?.team_id === 'string' && /^[A-Z0-9]{1,24}$/u.test(answer.team_id) ? answer.team_id : null;
  const error = typeof answer?.error === 'string' && /^[a-z0-9_]{1,64}$/u.test(answer.error) ? answer.error : 'unreadable_answer';
  if (answer?.ok === true && team) return team === teamId ? { state: 'signed_in' } : { state: 'other_workspace' };
  return SLACK_SIGNED_OUT.has(error) ? { state: 'signed_out', detail: error } : { state: 'unknown', detail: error };
}

/**
 * Whether Slack itself accepts the lane browser's session for `teamId`, asked
 * from a tab this call opens and closes. A profile can keep its client token
 * after Slack revoked the session, so the token alone proves nothing.
 */
export async function slackAuthTest({
  port, teamId, open = openTab, timeoutMs = PROBE_TIMEOUT_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const tab = await open(port, `https://app.slack.com/client/${teamId}`);
  try {
    const deadline = Date.now() + timeoutMs;
    let page = { url: '' };
    while (Date.now() < deadline) {
      try { page = await tab.evaluate(pageSlackState); } catch { page = { url: '', text: '', extra: [] }; }
      const session = slackSession(page, teamId);
      if (session === 'signed_in' || session === 'verify_workspace') {
        // A redirect to sign in can land during the call; the next read then sees that page.
        try { return slackAuthState(await tab.evaluate(pageSlackAuthTest, [teamId]), teamId); } catch { /* read again */ }
      } else if (session !== 'unknown') {
        return session === 'signed_out' ? { state: 'signed_out', detail: 'signin_page' } : { state: session };
      }
      await sleep(1_000);
    }
    // A profile seeded from cookies gets its token only once the client has
    // booted, so a client page counts as token-less only when it has loaded
    // and the full wait has passed.
    return page.state === 'complete' && page.url.startsWith(`https://app.slack.com/client/${teamId}`) && !page.extra?.includes(teamId)
      ? { state: 'signed_out', detail: 'no_client_token' }
      : { state: 'unknown', detail: 'timeout' };
  } finally {
    await tab.close();
  }
}

/** In the page: the signed-in account's role from Admin's own API, and nothing else of its answer. */
async function pageAdminAccount() {
  const response = await fetch('/admin/api/account', { cache: 'no-store', redirect: 'manual', credentials: 'same-origin' });
  let role = null;
  try {
    const body = await response.json();
    role = body && body.account && typeof body.account.role === 'string' ? body.account.role.slice(0, 32) : null;
  } catch {
    // A sign-in page or a redirect carries no JSON.
  }
  return { status: response.status, role };
}

/** The API answers a signed-out session with 401. Status 0 is an opaque redirect, which only a bounce to sign in produces. */
export function adminAccountState(answer) {
  if (answer?.status === 200 && answer.role) return answer.role === 'owner' ? { state: 'signed_in' } : { state: 'not_owner' };
  if (answer?.status === 401 || answer?.status === 0) return { state: 'signed_out' };
  return { state: 'unknown', detail: Number.isInteger(answer?.status) && answer.status !== 200 ? `http_${answer.status}` : 'unreadable_answer' };
}

/** Whether the lane browser is signed in to Admin as the Owner, asked from a tab this call opens and closes. */
export async function adminAccount({ port, origin, open = openTab, timeoutMs = PROBE_TIMEOUT_MS }) {
  const tab = await open(port, new URL('/admin', origin).href);
  try {
    await tab.waitFor((expected) => location.origin === expected, [origin], { timeoutMs, what: 'the Admin page' });
    return adminAccountState(await tab.evaluate(pageAdminAccount));
  } finally {
    await tab.close();
  }
}
