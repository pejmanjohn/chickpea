/**
 * Tools kept per MCP server; every write path shares this bound. Discovery
 * drops whatever a server lists past it, so it must cover documented vendor
 * servers. It is not a provider limit: on 2026-12-02, Anthropic Messages,
 * OpenAI Responses (top-level and in `additional_tools`) and OpenRouter each
 * accepted 512 functions in one request, the most the probe sent.
 */
export const MAX_MCP_TOOLS = 64;

/** Stored MCP OAuth scopes and every sign-in start share this bound. */
export const MAX_MCP_OAUTH_SCOPE_LENGTH = 4_096;
