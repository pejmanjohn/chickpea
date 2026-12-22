/**
 * Tools kept per MCP server; every write path shares this bound. Discovery
 * drops whatever a server lists past it, so it must cover documented vendor
 * servers. It does not come from a provider's function limit: on 2026-12-02,
 * Anthropic Messages, OpenAI Responses (top-level and in `additional_tools`)
 * and three models through OpenRouter each accepted 512 functions in one
 * request, the most the probe sent. Native Gemini, workspace subscriptions and
 * Workers AI were not probed; Gemini's API is reported to refuse more than
 * 512 function declarations (google-gemini/gemini-cli#19083).
 */
export const MAX_MCP_TOOLS = 64;

/** The most tools a search of one MCP server's listing returns. */
export const MAX_MCP_TOOL_MATCHES = 50;

/** Stored MCP OAuth scopes and every sign-in start share this bound. */
export const MAX_MCP_OAUTH_SCOPE_LENGTH = 4_096;
