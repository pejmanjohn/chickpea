# Connect a service to an Agent

An Agent can only answer from the tools it's connected to. Take the connection to the end: set it up, leave the person only the sign-in or key on Chickpea's setup page, wait, test it, and hand off.

<!-- include: rules -->

## 1. Pick the Agent and the service

Call `list_agents` and match the Agent the person means. If they haven't said which, and there is more than one, ask. Call `get_agent` to see its current `connections` and their `status`: the service may already be connected, or need attention.

- Already `ready`: say so. For a custom connection, offer to test it with `test_connection`.
- `needs_attention`: it has to be signed in again. `reconnect_service` (below) makes the link.
- Not connected: continue.

Say in one line what the connection will let the Agent do, such as "read orders in Shopify". Ask for the narrowest access that does the job, and read-only when the job only reads.

<!-- include: connect -->

<!-- include: confirm -->
