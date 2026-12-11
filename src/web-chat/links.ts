/** The query that opens the chat on an Agent's Admin page: where run history and usage link a web chat run. */
export const WEB_CHAT_OPEN_QUERY = 'chat=open';

/** An Agent's Admin page with the chat open, as a path. */
export function webChatAdminPath(agentId: string): string {
  return `/admin/agents/${encodeURIComponent(agentId)}?${WEB_CHAT_OPEN_QUERY}`;
}
