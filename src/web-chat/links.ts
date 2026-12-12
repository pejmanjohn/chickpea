/** The query that opens the chat on an Agent's Admin page: where run history and usage link a web chat run. */
export const WEB_CHAT_OPEN_QUERY = 'chat=open';

/** An Agent's Admin page with the chat open, as a path. */
export function webChatAdminPath(agentId: string): string {
  return `/admin/agents/${encodeURIComponent(agentId)}?${WEB_CHAT_OPEN_QUERY}`;
}

/** True for a chat route's path under Admin's API, whichever Agent it names. */
export function isWebChatApiPath(path: string): boolean {
  return /^\/admin\/api\/agents\/[^/]+\/chat(?:\/|$)/.test(path);
}

const CHAT_READS = /^\/admin\/api\/agents\/[^/]+\/chat(?:\/availability|\/files\/[0-9a-f]+)?$/;
const CHAT_ACTIONS = /^\/admin\/api\/agents\/[^/]+\/chat\/(?:upload|messages|press|stop|new)$/;

/**
 * True for a request one of the chat routes serves: the route decides who
 * may chat, and records the request. A HEAD is served by the GET route.
 */
export function isWebChatRequest(method: string, path: string): boolean {
  return (method === 'GET' || method === 'HEAD' ? CHAT_READS : method === 'POST' ? CHAT_ACTIONS : undefined)?.test(path) ?? false;
}
