# Connect a service to an Agent

Set up the connection. Let the person sign in or enter their key on Chickpea's setup page, then test it.

<!-- include: rules -->

## Workspace AI

Skip the Agent steps. Owners and Admins check `list_models` before and after setup. Report `ready` and `access`. Ask which method if unclear.

- **Subscription**. For `anthropic` or `openai`, check `subscription`. If available, use `connect_model_provider` with `method` set to `subscription`. Share `setup.url` for Admin → Settings → Model providers. Never ask for codes or tokens. Verify `claude_subscription` or `chatgpt_plan`. Otherwise explain the limit. For `requires_own_ai`, an Owner must choose the workspace’s own AI first. Hosted practice runs need an API key.
- **API key**. Call `connect_model_provider` with `provider`. Replace keys only on request. Share the private link. Check `get_setup_status` with its `setupToken`. If `access` isn’t `api_key`, a saved key may need **Use API key** in Model providers.

## 1. Pick the Agent and the service

Match the Agent with `list_agents`. Ask if unclear. Check `connections` and `status` in `get_agent`.

- Already `ready`: say so. For a custom connection, offer to test it with `test_connection`.
- `needs_attention`: it has to be signed in again. `reconnect_service` (below) makes the link.
- Not connected: continue.

Explain the access in one line. Request only what the job needs, read-only for reads.

<!-- include: connect -->

<!-- include: confirm -->
