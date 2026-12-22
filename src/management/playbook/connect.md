# Connect a service to an Agent

Set up the connection. Let the person sign in or enter their key on Chickpea's setup page, then test it.

<!-- include: rules -->

## 1. Pick the Agent and the service

Match the Agent with `list_agents`. Ask if unclear. Check `connections` and `status` in `get_agent`.

- Already `ready`: say so. For a custom connection, offer to test it with `test_connection`.
- `needs_attention`: it has to be signed in again. `reconnect_service` (below) makes the link.
- Not connected: continue.

Explain the access in one line. Request only what the job needs, read-only for reads.

<!-- include: connect -->

<!-- include: confirm -->
