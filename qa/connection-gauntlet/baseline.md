# Connection gauntlet scoreboard

Target in process. Regenerate with `npm run gauntlet -- --write`; never hand-edit or hand-merge this file.

| Door | pass | partial | fail | unsupported | error | n/a |
|---|---|---|---|---|---|---|
| admin | 24 | 5 | 4 | 27 | 0 | 6 |
| slack | 49 | 3 | 7 | 4 | 0 | 3 |
| mcp | 51 | 4 | 4 | 4 | 0 | 3 |
| all | 124 | 12 | 15 | 35 | 0 | 12 |

| Scenario | Door | Verdict | Outcome | Code | What the person sees |
|---|---|---|---|---|---|
| mcp-open | admin | pass | connected | tools:2 | (Admin lists the tools to pick, then saves.) |
| mcp-open | slack | pass | connected | ok | (Applied; tools listed when the server was added.) |
| mcp-open | mcp | pass | connected | ok | Added Gauntlet. |
| mcp-bearer | admin | pass | connected | tools:2 | (Admin lists the tools to pick, then saves.) |
| mcp-bearer | slack | pass | connected | ok | (Add key form: added.) |
| mcp-bearer | mcp | pass | connected | ok | Key saved. Chickpea checked it, and it works. You can close this window. [check_agent: ok, "Answered and listed 2 tools."] |
| mcp-x-api-key | admin | pass | connected | tools:2 | (Admin lists the tools to pick, then saves.) |
| mcp-x-api-key | slack | pass | connected | ok | (Add key form: added.) |
| mcp-x-api-key | mcp | pass | connected | ok | Key saved. Chickpea checked it, and it works. You can close this window. [check_agent: ok, "Answered and listed 2 tools."] |
| mcp-oauth-dcr | admin | pass | sign_in_ready | dcr | (Admin sends the person to https://gauntlet.chickpea-qa.example/oauth/dcr/authorize.) |
| mcp-oauth-dcr | slack | pass | sign_in_ready | dcr | Continue to Gauntlet. Opening the secure sign-in page to finish connecting Gauntlet. |
| mcp-oauth-dcr | mcp | pass | sign_in_ready | dcr | Continue to Gauntlet. Opening the secure sign-in page to finish connecting Gauntlet. |
| mcp-oauth-cimd | admin | pass | sign_in_ready | cimd | (Admin sends the person to https://gauntlet.chickpea-qa.example/oauth/cimd/authorize.) |
| mcp-oauth-cimd | slack | pass | sign_in_ready | cimd | Continue to Gauntlet. Opening the secure sign-in page to finish connecting Gauntlet. |
| mcp-oauth-cimd | mcp | pass | sign_in_ready | cimd | Continue to Gauntlet. Opening the secure sign-in page to finish connecting Gauntlet. |
| mcp-oauth-preregistered | admin | pass | connected | preregistered | (Admin sends the person to the setup page for their OAuth app.) Connected. This setup is complete. You can close this window. |
| mcp-oauth-preregistered | slack | pass | connected | preregistered | Connected. This setup is complete. You can close this window. |
| mcp-oauth-preregistered | mcp | pass | connected | preregistered | Connected. This setup is complete. You can close this window. [check_agent: ok, "Answered and listed 2 tools."] |
| mcp-oauth-legacy | admin | pass | sign_in_ready | dcr | (Admin sends the person to https://gauntlet.chickpea-qa.example/oauth/legacy/authorize.) |
| mcp-oauth-legacy | slack | pass | sign_in_ready | dcr | Continue to Gauntlet. Opening the secure sign-in page to finish connecting Gauntlet. |
| mcp-oauth-legacy | mcp | pass | sign_in_ready | dcr | Continue to Gauntlet. Opening the secure sign-in page to finish connecting Gauntlet. |
| mcp-oauth-as-key | admin | partial | refused | unauthorized | The MCP server rejected the connection. Check the token or headers. |
| mcp-oauth-as-key | slack | partial | saved_pending | needs_sign_in | gauntlet.chickpea-qa.example asked for a sign-in and didn't accept this key. Chickpea saved the key for Gauntlet, but it isn't in use until it works. |
| mcp-oauth-as-key | mcp | pass | refused | needs_sign_in | gauntlet.chickpea-qa.example asks for a sign-in, so a key won't work. Gauntlet wasn't added. |
| mcp-insufficient-scope | admin | partial | refused | unauthorized | The MCP server rejected the connection. Check the token or headers. |
| mcp-insufficient-scope | slack | partial | saved_pending | not_permitted | gauntlet.chickpea-qa.example refused this key's request because the key is missing a permission: tools:read. Chickpea saved the key for Gauntlet, but it isn't in use until it works. |
| mcp-insufficient-scope | mcp | partial | saved_pending | not_permitted | Chickpea saved this key, but it isn't in use yet. gauntlet.chickpea-qa.example refused this key's request because the key is missing a permission: tools:read. Give the key the access this connection needs, or create one that has it, then try again. [get_setup_status: status="failed", reason={"code":"not_permitted","summary":"Gauntlet refused the key's request. The key may be missing a permission. Chickpea saved the key, but it isn't in use yet.","evidence":{"host":"gauntlet.chickpea-qa.example"},"nextStep":"Tell the person which permission or role the key needs, from the service's docs. The person can try again on the setup page they have open with a key that has it."}] |
| mcp-oauth-scope-step-up | admin | unsupported | unsupported | - | Admin's Sign in asks for the connection's own scope; the link that adds one comes from the Agent that was refused. |
| mcp-oauth-scope-step-up | slack | pass | connected | stepped_up | "Gauntlet" needs one more permission for scoped_write: notes:write. Wake: Chickpea note, not typed by Owner: Owner signed in to Gauntlet again, and it now allows notes:read, notes:write. |
| mcp-oauth-scope-step-up | mcp | pass | connected | stepped_up | "Gauntlet" needs one more permission for scoped_write: notes:write. |
| mcp-drift | admin | partial | connected | no_relist | No admin action re-lists tools. A re-key would keep drift_alpha, drift_gamma; drift_delta is not offered and drift_beta drops silently. |
| mcp-drift | slack | partial | connected | no_relist | No slack action re-lists tools. A re-key would keep drift_alpha, drift_gamma; drift_delta is not offered and drift_beta drops silently. |
| mcp-drift | mcp | partial | connected | no_relist | No mcp action re-lists tools. A re-key would keep drift_alpha, drift_gamma; drift_delta is not offered and drift_beta drops silently. |
| mcp-url-secret | admin | fail | connected | secret_in_policy | Saved; the URL's secret is stored in plain connection settings. |
| mcp-url-secret | slack | fail | connected | secret_in_policy | Saved; the URL's secret is stored in plain connection settings. |
| mcp-url-secret | mcp | fail | connected | secret_in_policy | Saved; the URL's secret is stored in plain connection settings. |
| mcp-url-secret-query | admin | fail | connected | secret_in_policy | Saved; the URL's secret is stored in plain connection settings. |
| mcp-url-secret-query | slack | fail | connected | secret_in_policy | Saved; the URL's secret is stored in plain connection settings. |
| mcp-url-secret-query | mcp | fail | connected | secret_in_policy | Saved; the URL's secret is stored in plain connection settings. |
| mcp-injected-descriptions | admin | pass | connected | descriptions_kept_as_data | Tool descriptions are stored as tool data (at most 400 characters) and nowhere else. |
| mcp-injected-descriptions | slack | pass | connected | descriptions_kept_as_data | Tool descriptions are stored as tool data (at most 400 characters) and nowhere else. |
| mcp-injected-descriptions | mcp | pass | connected | descriptions_kept_as_data | Tool descriptions are stored as tool data (at most 400 characters) and nowhere else. |
| mcp-pattern-openai-refuses | admin | pass | connected | pattern_dropped | A turn shows the model the tool without the pattern OpenAI refuses, and with the one it accepts. |
| mcp-pattern-openai-refuses | slack | pass | connected | pattern_dropped | A turn shows the model the tool without the pattern OpenAI refuses, and with the one it accepts. |
| mcp-pattern-openai-refuses | mcp | pass | connected | pattern_dropped | A turn shows the model the tool without the pattern OpenAI refuses, and with the one it accepts. |
| mcp-modern-only | admin | pass | refused | mcp_connection_failed | This server speaks only a newer MCP version that Chickpea can't use yet. |
| mcp-modern-only | slack | pass | refused | not_applied | {"kind":"message","text":"I couldn’t apply the approved changes. Nothing was changed.\n\nGauntlet was not saved: Chickpea could not connect to it. gauntlet.chickpea-qa.example speaks only a newer MCP version that Chickpea can't use yet."} |
| mcp-modern-only | mcp | pass | refused | invalid_input | Gauntlet was not saved: Chickpea could not connect to it. gauntlet.chickpea-qa.example speaks only a newer MCP version that Chickpea can't use yet. |
| mcp-sse-only | admin | pass | connected | tools:2 | (Admin lists the tools to pick, then saves.) |
| mcp-sse-only | slack | pass | connected | ok | (Applied; tools listed when the server was added.) |
| mcp-sse-only | mcp | pass | connected | ok | Added Gauntlet. |
| rest-bearer | admin | pass | connected | ok | (Admin saves it: the key works.) |
| rest-bearer | slack | pass | connected | ok | (save_connection_key saved it; its check at https://gauntlet.chickpea-qa.example/rest/bearer/v1/me found ok.) |
| rest-bearer | mcp | pass | connected | ok | Key saved. Chickpea checked it, and it works. You can close this window. [check_agent: ok, "It answered."] |
| rest-x-api-key | admin | pass | connected | ok | (Admin saves it: the key works.) |
| rest-x-api-key | slack | pass | connected | ok | (save_connection_key saved it; its check at https://gauntlet.chickpea-qa.example/rest/x-api-key/v1/me found ok.) |
| rest-x-api-key | mcp | pass | connected | ok | Key saved. Chickpea checked it, and it works. You can close this window. [check_agent: ok, "It answered."] |
| rest-query-key | admin | unsupported | unsupported | - | Admin sends a key only in a header (assets/admin-ui/admin.js; src/config/egress.ts transforms headers only). |
| rest-query-key | slack | unsupported | unsupported | - | A key in a query string is refused: path prefixes take no query, and egress sends keys in headers only. |
| rest-query-key | mcp | unsupported | unsupported | - | connect_service sends a key only in a header (src/management/mcp-v5/schemas.ts). |
| rest-basic-userpass | admin | pass | connected | ok | (Admin's Set up takes the username and password: the key works.) |
| rest-basic-userpass | slack | pass | connected | ok | (Add key form: added.) |
| rest-basic-userpass | mcp | pass | connected | ok | Key saved. Chickpea checked it, and it works. You can close this window. [check_agent: ok, "It answered."] |
| rest-basic-key-username | admin | partial | saved_pending | key_rejected | Chickpea saved this key, but it isn't in use yet. gauntlet.chickpea-qa.example rejected this key. |
| rest-basic-key-username | slack | pass | connected | ok | (save_connection_key saved it; its check at https://gauntlet.chickpea-qa.example/rest/basic-key/v1/me found ok.) |
| rest-basic-key-username | mcp | pass | connected | ok | Key saved. Chickpea checked it, and it works. You can close this window. [check_agent: ok, "It answered."] |
| rest-two-headers | admin | unsupported | unsupported | - | Admin sends one token in one header. |
| rest-two-headers | slack | unsupported | unsupported | - | An API connection has one headerName. |
| rest-two-headers | mcp | unsupported | unsupported | - | connect_service takes one headerName. |
| rest-oauth-client-credentials | admin | unsupported | unsupported | - | No OAuth client-credentials grant for REST. |
| rest-oauth-client-credentials | slack | unsupported | unsupported | - | No OAuth client-credentials grant for REST. |
| rest-oauth-client-credentials | mcp | unsupported | unsupported | - | connect_service has no OAuth for a custom API. |
| rest-oauth-authcode | admin | unsupported | unsupported | - | REST OAuth is Google only (src/config/api-oauth.ts). |
| rest-oauth-authcode | slack | unsupported | unsupported | - | REST OAuth is Google only (authMode oauth requires oauthProvider google). |
| rest-oauth-authcode | mcp | unsupported | unsupported | - | connect_service has no OAuth for a custom API. |
| rest-graphql-post-only | admin | partial | saved_pending | inconclusive | Chickpea saved this key, but it isn't in use yet. gauntlet.chickpea-qa.example's answer didn't show whether the key works. |
| rest-graphql-post-only | slack | fail | refused | key_unconfirmed | Nothing was saved, because Chickpea could not confirm the key. This connection does not allow GET requests, so nothing was sent. Tell the person Chickpea could not confirm the key works, suggest they rotate the key at the service because they pasted it in chat, and point them to the Add key button Chickpea posts under your reply, where they add the key in a private Slack form. Never repeat the key, and never ask them to paste a key in chat. |
| rest-graphql-post-only | mcp | partial | saved_unverified | unchecked | Key saved. This connection allows no reads, so Chickpea couldn't check the key. Your Agent will use it on its next request. You can close this window. [check_agent: unknown, "This connection doesn't allow reads, so Chickpea couldn't check the key."] |
| rest-429 | admin | pass | saved_pending | rate_limited | Chickpea saved this key, but it isn't in use yet. gauntlet.chickpea-qa.example is limiting requests right now, so Chickpea couldn't finish its check. |
| rest-429 | slack | fail | refused | key_unconfirmed | Nothing was saved, because Chickpea could not confirm the key. https://gauntlet.chickpea-qa.example/rest/rate-limited/v1/me answered HTTP 429. Tell the person Chickpea could not confirm the key works, suggest they rotate the key at the service because they pasted it in chat, and point them to the Add key button Chickpea posts under your reply, where they add the key in a private Slack form. Never repeat the key, and never ask them to paste a key in chat. |
| rest-429 | mcp | pass | saved_pending | rate_limited | Chickpea saved this key, but it isn't in use yet. gauntlet.chickpea-qa.example is limiting requests right now, so Chickpea couldn't finish its check. Wait about 30 seconds, then try again. [get_setup_status: status="failed", reason={"code":"rate_limited","summary":"Gauntlet was limiting requests, so Chickpea couldn't finish its check. Chickpea saved the key, but it isn't in use yet.","evidence":{"host":"gauntlet.chickpea-qa.example"},"nextStep":"The person can try again on the setup page they have open after a minute. Change nothing: a rate limit says nothing about the key."}] |
| rest-5xx | admin | pass | saved_pending | server_error | Chickpea saved this key, but it isn't in use yet. gauntlet.chickpea-qa.example had an error on its side, so Chickpea couldn't finish its check. |
| rest-5xx | slack | fail | refused | key_unconfirmed | Nothing was saved, because Chickpea could not confirm the key. https://gauntlet.chickpea-qa.example/rest/server-error/v1/me answered HTTP 500. Tell the person Chickpea could not confirm the key works, suggest they rotate the key at the service because they pasted it in chat, and point them to the Add key button Chickpea posts under your reply, where they add the key in a private Slack form. Never repeat the key, and never ask them to paste a key in chat. |
| rest-5xx | mcp | pass | saved_pending | server_error | Chickpea saved this key, but it isn't in use yet. gauntlet.chickpea-qa.example had an error on its side, so Chickpea couldn't finish its check. Try again in a few minutes. [get_setup_status: status="failed", reason={"code":"server_error","summary":"Gauntlet had an error on its side, so Chickpea couldn't finish its check. Chickpea saved the key, but it isn't in use yet.","evidence":{"host":"gauntlet.chickpea-qa.example"},"nextStep":"The person can try again on the setup page they have open in a few minutes. Change nothing: a server error says nothing about the key."}] |
| rest-200-error-body | admin | fail | connected | ok | (Admin saves it: the key works.) |
| rest-200-error-body | slack | fail | connected | ok | (save_connection_key saved it; its check at https://gauntlet.chickpea-qa.example/rest/error-200/v1/me found ok.) |
| rest-200-error-body | mcp | fail | connected | ok | Key saved. Chickpea checked it, and it works. You can close this window. [check_agent: ok, "It answered."] |
| rest-login-page-200 | admin | fail | connected | ok | (Admin saves it: the key works.) |
| rest-login-page-200 | slack | fail | connected | ok | (save_connection_key saved it; its check at https://gauntlet.chickpea-qa.example/rest/login-page/v1/me found ok.) |
| rest-login-page-200 | mcp | fail | connected | ok | Key saved. Chickpea checked it, and it works. You can close this window. [check_agent: ok, "It answered."] |
| rest-key-revoked-later | admin | pass | connected | demoted_then_recovered | Record: one check for 3 failing calls, logged would_demote, nothing changed. Act: one DM: "Gauntlet stopped accepting its key, so Research can't use it. Replace the key to turn it back on." The turn read: "Gauntlet rejected its saved key twice (HTTP 401), so Chickpea turned it off and paused 1 schedule that uses it. The person you are talking to got a Slack DM to replace the key. Tell the person it is unavailable until then and who was asked; don't retry." New key: the connection is ready, the schedule active, and its check ok. |
| rest-key-revoked-later | slack | pass | connected | demoted_then_recovered | Record: one check for 3 failing calls, logged would_demote, nothing changed. Act: one DM: "Gauntlet stopped accepting its key, so Research can't use it. Replace the key to turn it back on." The turn read: "Gauntlet rejected its saved key twice (HTTP 401), so Chickpea turned it off and paused 1 schedule that uses it. The person you are talking to got a Slack DM to replace the key. Tell the person it is unavailable until then and who was asked; don't retry." New key: the connection is ready, the schedule active, and its check ok. |
| rest-key-revoked-later | mcp | pass | connected | demoted_then_recovered | Record: one check for 3 failing calls, logged would_demote, nothing changed. Act: one DM: "Gauntlet stopped accepting its key, so Research can't use it. Replace the key to turn it back on." The turn read: "Gauntlet rejected its saved key twice (HTTP 401), so Chickpea turned it off and paused 1 schedule that uses it. The person you are talking to got a Slack DM to replace the key. Tell the person it is unavailable until then and who was asked; don't retry." New key: the connection is ready, the schedule active, and its check ok. |
| mcp-key-revoked-later | admin | pass | connected | demoted_then_recovered | Record: one check for 3 failing calls, logged would_demote, nothing changed. Act: one DM: "Gauntlet stopped accepting its key, so Research can't use it. Replace the key to turn it back on." The turn read: "Gauntlet rejected its saved key twice (HTTP 401), so Chickpea turned it off and paused 1 schedule that uses it. The person you are talking to got a Slack DM to replace the key. Tell the person it is unavailable until then and who was asked; don't retry." New key: the connection is ready, the schedule active, and its check ok. |
| mcp-key-revoked-later | slack | pass | connected | demoted_then_recovered | Record: one check for 3 failing calls, logged would_demote, nothing changed. Act: one DM: "Gauntlet stopped accepting its key, so Research can't use it. Replace the key to turn it back on." The turn read: "Gauntlet rejected its saved key twice (HTTP 401), so Chickpea turned it off and paused 1 schedule that uses it. The person you are talking to got a Slack DM to replace the key. Tell the person it is unavailable until then and who was asked; don't retry." New key: the connection is ready, the schedule active, and its check ok. |
| mcp-key-revoked-later | mcp | pass | connected | demoted_then_recovered | Record: one check for 3 failing calls, logged would_demote, nothing changed. Act: one DM: "Gauntlet stopped accepting its key, so Research can't use it. Replace the key to turn it back on." The turn read: "Gauntlet rejected its saved key twice (HTTP 401), so Chickpea turned it off and paused 1 schedule that uses it. The person you are talking to got a Slack DM to replace the key. Tell the person it is unavailable until then and who was asked; don't retry." New key: the connection is ready, the schedule active, and its check ok. |
| mcp-header-key-revoked-later | admin | pass | connected | demoted_then_recovered | Record: one check for 3 failing calls, logged would_demote, nothing changed. Act: one DM: "Gauntlet stopped accepting its key, so Research can't use it. Replace the key to turn it back on." The turn read: "Gauntlet rejected its saved key twice (HTTP 401), so Chickpea turned it off and paused 1 schedule that uses it. The person you are talking to got a Slack DM to replace the key. Tell the person it is unavailable until then and who was asked; don't retry." New key: the connection is ready, the schedule active, and its check ok. |
| mcp-header-key-revoked-later | slack | pass | connected | demoted_then_recovered | Record: one check for 3 failing calls, logged would_demote, nothing changed. Act: one DM: "Gauntlet stopped accepting its key, so Research can't use it. Replace the key to turn it back on." The turn read: "Gauntlet rejected its saved key twice (HTTP 401), so Chickpea turned it off and paused 1 schedule that uses it. The person you are talking to got a Slack DM to replace the key. Tell the person it is unavailable until then and who was asked; don't retry." New key: the connection is ready, the schedule active, and its check ok. |
| mcp-header-key-revoked-later | mcp | pass | connected | demoted_then_recovered | Record: one check for 3 failing calls, logged would_demote, nothing changed. Act: one DM: "Gauntlet stopped accepting its key, so Research can't use it. Replace the key to turn it back on." The turn read: "Gauntlet rejected its saved key twice (HTTP 401), so Chickpea turned it off and paused 1 schedule that uses it. The person you are talking to got a Slack DM to replace the key. Tell the person it is unavailable until then and who was asked; don't retry." New key: the connection is ready, the schedule active, and its check ok. |
| health-after-demotion | admin | pass | connected | demoted | Admin's row: "Needs attention. Gauntlet stopped accepting its saved key." |
| health-after-demotion | slack | pass | connected | demoted | inspect_workspace: "Needs attention. Gauntlet stopped accepting its saved key." The next turn reads: "Gauntlet stopped accepting its saved key." |
| health-after-demotion | mcp | partial | connected | demoted | check_agent: "It needs to be reconnected." |
| rest-key-rotated | admin | pass | connected | rotated_in_place | Refused key: "gauntlet.chickpea-qa.example refused this key's request because the key is missing a permission: tools:read. Your current key is still in use." The old key still answers and the schedule stayed active. Working key: "(Admin replaced it.)" The connection is ready, the schedule active, and the new key answers. |
| rest-key-rotated | slack | pass | connected | rotated_in_place | Refused key: "Nothing was saved: the connection keeps its current key. https://gauntlet.chickpea-qa.example/rest/revocable/v1/me answered HTTP 403. gauntlet.chickpea-qa.example refused this key's request because the key is missing a permission: tools:read." The old key still answers and the schedule stayed active. Working key: "(save_connection_key replaced it.)" The connection is ready, the schedule active, and the new key answers. |
| rest-key-rotated | mcp | pass | connected | rotated_in_place | Refused key: "gauntlet.chickpea-qa.example refused this key's request because the key is missing a permission: tools:read. Give the key the access this connection needs, or create one that has it, then try again. Your current key is still in use." The old key still answers and the schedule stayed active. Working key: "Key saved. Chickpea checked it, and it works. You can close this window." The connection is ready, the schedule active, and the new key answers. |
| mcp-key-rotated | admin | pass | connected | rotated_in_place | Refused key: "gauntlet.chickpea-qa.example refused this key's request because the key is missing a permission: tools:read. Your current key is still in use." The old key still answers and the schedule stayed active. Working key: "(Admin replaced it.)" The connection is ready, the schedule active, and the new key answers. |
| mcp-key-rotated | slack | pass | connected | rotated_in_place | Refused key: "(Replace key form: gauntlet.chickpea-qa.example refused this key's request because the key is missing a permission: tools:read. It wasn't saved.) The current key is still in use." The old key still answers and the schedule stayed active. Working key: "(Replace key form: replaced.)" The connection is ready, the schedule active, and the new key answers. |
| mcp-key-rotated | mcp | pass | connected | rotated_in_place | Refused key: "gauntlet.chickpea-qa.example refused this key's request because the key is missing a permission: tools:read. Give the key the access this connection needs, or create one that has it, then try again. Your current key is still in use." The old key still answers and the schedule stayed active. Working key: "Key saved. Chickpea checked it, and it works. You can close this window." The connection is ready, the schedule active, and the new key answers. |
| mcp-key-rotated-in-chat | admin | n/a | n/a | - | A key pasted in Slack chat is a Slack row. |
| mcp-key-rotated-in-chat | slack | pass | connected | rotated_in_place | Refused key: "Nothing was saved: the connection keeps its current key. https://gauntlet.chickpea-qa.example/mcp/revocable answered HTTP 403. gauntlet.chickpea-qa.example refused this key's request because the key is missing a permission: tools:read. Next step: gauntlet.chickpea-qa.example answered 403 naming the missing scope tools:read." The old key still answers and the schedule stayed active. Working key: "(save_connection_key replaced it.)" The connection is ready, the schedule active, and the new key answers. |
| mcp-key-rotated-in-chat | mcp | n/a | n/a | - | A key pasted in Slack chat is a Slack row. |
| mcp-bearer-pasted | admin | n/a | n/a | - | A key pasted in Slack chat is a Slack row. |
| mcp-bearer-pasted | slack | pass | connected | ok | (try_connection: ok, 2 tools. save_connection_key saved it and listed gauntlet_read, gauntlet_write.) |
| mcp-bearer-pasted | mcp | n/a | n/a | - | A key pasted in Slack chat is a Slack row. |
| mcp-bearer-pasted-wrong | admin | n/a | n/a | - | A key pasted in Slack chat is a Slack row. |
| mcp-bearer-pasted-wrong | slack | pass | refused | key_rejected | (try_connection: key_rejected.) Nothing was saved. https://gauntlet.chickpea-qa.example/mcp/bearer answered HTTP 401. gauntlet.chickpea-qa.example rejected this key. |
| mcp-bearer-pasted-wrong | mcp | n/a | n/a | - | A key pasted in Slack chat is a Slack row. |
| rest-wrong-header-fixed | admin | pass | connected | fixed_without_retyping | Guess: "Chickpea saved this key, but it isn't in use yet. gauntlet.chickpea-qa.example rejected this key." Fix: "Gauntlet is saved, and its key works with these settings." |
| rest-wrong-header-fixed | slack | pass | connected | fixed_without_retyping | Guess: "(Add key form: pending, key_rejected.)" Fix: "(apply_workspace_changes: the saved key works with these settings.)" |
| rest-wrong-header-fixed | mcp | pass | connected | fixed_without_retyping | Guess: "Chickpea saved this key, but it isn't in use yet. gauntlet.chickpea-qa.example rejected this key. The key may be incomplete, or Chickpea may be sending it where the service doesn't look for it. Paste the whole key and try again. If it still fails, ask the Agent or coding agent that sent this link to check how the service takes its key." Fix: "Saved the connection. Gauntlet's saved key works with these settings, so it is ready now." |
| mcp-wrong-header-fixed | admin | pass | connected | fixed_without_retyping | Guess: "The MCP server rejected the connection. Check the token or headers." Fix: "(The form keeps the same key; with Key in a header, x-api-key, Admin tests and saves it.)" |
| mcp-wrong-header-fixed | slack | pass | connected | fixed_without_retyping | Guess: "(Add key form: pending, key_rejected.)" Fix: "(apply_workspace_changes: the saved key works with these settings.)" |
| mcp-wrong-header-fixed | mcp | pass | connected | fixed_without_retyping | Guess: "Chickpea saved this key, but it isn't in use yet. gauntlet.chickpea-qa.example rejected this key. The key may be incomplete, or Chickpea may be sending it where the service doesn't look for it. Paste the whole key and try again. If it still fails, ask the Agent or coding agent that sent this link to check how the service takes its key." Fix: "Saved the connection. Gauntlet's saved key works with these settings, so it is ready now." |
| mcp-bearer-sent-twice | admin | n/a | n/a | - | A management MCP call sent twice is an MCP row. |
| mcp-bearer-sent-twice | slack | n/a | n/a | - | A management MCP call sent twice is an MCP row. |
| mcp-bearer-sent-twice | mcp | pass | connected | one_live_link | Send the person this link in a message now: a link only in this result never reaches them. They finish there. Never ask for the key or password itself. get_setup_status with a setupToken says when it is done. [first link: cancelled then done; second: done; page: Key saved. Chickpea checked it, and it works. You can close this window.] |
| inspect-mcp-open | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-mcp-open | slack | pass | inspected | mcp/streamable-http/none | (inspect_connection: mcp/streamable-http/none. 2 tools listed without a key.) |
| inspect-mcp-open | mcp | pass | inspected | mcp/streamable-http/none | (inspect_connection: mcp/streamable-http/none. 2 tools listed without a key.) |
| inspect-mcp-bearer | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-mcp-bearer | slack | pass | inspected | unknown/key | (inspect_connection: unknown/key.) |
| inspect-mcp-bearer | mcp | pass | inspected | unknown/key | (inspect_connection: unknown/key.) |
| inspect-oauth-dcr | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-oauth-dcr | slack | pass | inspected | mcp/streamable-http/sign_in/dcr | (inspect_connection: mcp/streamable-http/sign_in/dcr.) |
| inspect-oauth-dcr | mcp | pass | inspected | mcp/streamable-http/sign_in/dcr | (inspect_connection: mcp/streamable-http/sign_in/dcr.) |
| inspect-oauth-cimd | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-oauth-cimd | slack | pass | inspected | mcp/streamable-http/sign_in/cimd | (inspect_connection: mcp/streamable-http/sign_in/cimd.) |
| inspect-oauth-cimd | mcp | pass | inspected | mcp/streamable-http/sign_in/cimd | (inspect_connection: mcp/streamable-http/sign_in/cimd.) |
| inspect-oauth-needs-client | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-oauth-needs-client | slack | pass | inspected | mcp/streamable-http/sign_in_needs_client/needs_client | (inspect_connection: mcp/streamable-http/sign_in_needs_client/needs_client.) |
| inspect-oauth-needs-client | mcp | pass | inspected | mcp/streamable-http/sign_in_needs_client/needs_client | (inspect_connection: mcp/streamable-http/sign_in_needs_client/needs_client.) |
| inspect-oauth-legacy | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-oauth-legacy | slack | pass | inspected | mcp/streamable-http/sign_in/dcr | (inspect_connection: mcp/streamable-http/sign_in/dcr.) |
| inspect-oauth-legacy | mcp | pass | inspected | mcp/streamable-http/sign_in/dcr | (inspect_connection: mcp/streamable-http/sign_in/dcr.) |
| inspect-sse-only | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-sse-only | slack | pass | inspected | mcp/sse/none | (inspect_connection: mcp/sse/none.) |
| inspect-sse-only | mcp | pass | inspected | mcp/sse/none | (inspect_connection: mcp/sse/none.) |
| inspect-mcp-modern-only | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-mcp-modern-only | slack | pass | inspected | mcp/streamable-http/unknown | (inspect_connection: mcp/streamable-http/unknown. gauntlet.chickpea-qa.example speaks only a newer MCP version that Chickpea can't use yet.) |
| inspect-mcp-modern-only | mcp | pass | inspected | mcp/streamable-http/unknown | (inspect_connection: mcp/streamable-http/unknown. gauntlet.chickpea-qa.example speaks only a newer MCP version that Chickpea can't use yet.) |
| inspect-rest-api | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-rest-api | slack | pass | inspected | api/key | (inspect_connection: api/key.) |
| inspect-rest-api | mcp | pass | inspected | api/key | (inspect_connection: api/key.) |
| inspect-rest-basic | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-rest-basic | slack | pass | inspected | api/key | (inspect_connection: api/key. Suggests Basic.) |
| inspect-rest-basic | mcp | pass | inspected | api/key | (inspect_connection: api/key. Suggests Basic.) |
| inspect-openapi | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-openapi | slack | pass | inspected | openapi/key | (inspect_connection: openapi/key. Gauntlet REST API, 2 servers, 7 operations. Suggests GET and HEAD at gauntlet.chickpea-qa.example/rest/bearer/v1 with Authorization, check /rest/bearer/v1/me.) |
| inspect-openapi | mcp | pass | inspected | openapi/key | (inspect_connection: openapi/key. Gauntlet REST API, 2 servers, 7 operations. Suggests GET and HEAD at gauntlet.chickpea-qa.example/rest/bearer/v1 with Authorization, check /rest/bearer/v1/me.) |
| inspect-openapi-30 | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-openapi-30 | slack | pass | inspected | openapi/key | (inspect_connection: openapi/key. Gauntlet Key API, 1 server, 4 operations. Suggests GET and HEAD at gauntlet.chickpea-qa.example/rest/x-api-key/v1 with x-api-key, check /rest/x-api-key/v1/me.) |
| inspect-openapi-30 | mcp | pass | inspected | openapi/key | (inspect_connection: openapi/key. Gauntlet Key API, 1 server, 4 operations. Suggests GET and HEAD at gauntlet.chickpea-qa.example/rest/x-api-key/v1 with x-api-key, check /rest/x-api-key/v1/me.) |
| inspect-openapi-31-yaml | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-openapi-31-yaml | slack | pass | inspected | openapi/key | (inspect_connection: openapi/key. Gauntlet YAML API, 1 server, 4 operations. Suggests GET and HEAD at gauntlet.chickpea-qa.example/rest/bearer/v1 with Authorization, check /rest/bearer/v1/me.) |
| inspect-openapi-31-yaml | mcp | pass | inspected | openapi/key | (inspect_connection: openapi/key. Gauntlet YAML API, 1 server, 4 operations. Suggests GET and HEAD at gauntlet.chickpea-qa.example/rest/bearer/v1 with Authorization, check /rest/bearer/v1/me.) |
| inspect-swagger-20 | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-swagger-20 | slack | pass | inspected | openapi/key | (inspect_connection: openapi/key. Gauntlet Swagger API, 1 server, 3 operations. oauth: A sign-in for an API isn't supported yet; ask whether the service also offers an API key or token. Suggests GET and HEAD at gauntlet.chickpea-qa.example/rest/x-api-key/v1 with x-api-key, check /rest/x-api-key/v1/me.) |
| inspect-swagger-20 | mcp | pass | inspected | openapi/key | (inspect_connection: openapi/key. Gauntlet Swagger API, 1 server, 3 operations. oauth: A sign-in for an API isn't supported yet; ask whether the service also offers an API key or token. Suggests GET and HEAD at gauntlet.chickpea-qa.example/rest/x-api-key/v1 with x-api-key, check /rest/x-api-key/v1/me.) |
| inspect-openapi-query-key | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-openapi-query-key | slack | pass | inspected | openapi/unknown | (inspect_connection: openapi/unknown. Gauntlet Query Key API, 1 server, 1 operation. queryKey: A key in the query string isn't supported yet. Suggests no connection.) |
| inspect-openapi-query-key | mcp | pass | inspected | openapi/unknown | (inspect_connection: openapi/unknown. Gauntlet Query Key API, 1 server, 1 operation. queryKey: A key in the query string isn't supported yet. Suggests no connection.) |
| inspect-openapi-basic | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-openapi-basic | slack | pass | inspected | openapi/key | (inspect_connection: openapi/key. Gauntlet Basic API, 1 server, 1 operation. Suggests GET and HEAD at gauntlet.chickpea-qa.example/rest/basic/v1 with Basic, check /rest/basic/v1/me.) |
| inspect-openapi-basic | mcp | pass | inspected | openapi/key | (inspect_connection: openapi/key. Gauntlet Basic API, 1 server, 1 operation. Suggests GET and HEAD at gauntlet.chickpea-qa.example/rest/basic/v1 with Basic, check /rest/basic/v1/me.) |
| inspect-openapi-private-servers | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-openapi-private-servers | slack | pass | inspected | openapi/key/blocked_url | (inspect_connection: openapi/key/blocked_url. Gauntlet Internal API, 4 servers, 1 operation. Suggests no connection. Every server the document names is one Chickpea won't send a key to: Private and internal IP addresses are not allowed.) |
| inspect-openapi-private-servers | mcp | pass | inspected | openapi/key/blocked_url | (inspect_connection: openapi/key/blocked_url. Gauntlet Internal API, 4 servers, 1 operation. Suggests no connection. Every server the document names is one Chickpea won't send a key to: Private and internal IP addresses are not allowed.) |
| inspect-openapi-oversized | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-openapi-oversized | slack | pass | inspected | openapi/unknown/inconclusive | (inspect_connection: openapi/unknown/inconclusive. The document at gauntlet.chickpea-qa.example is larger than Chickpea reads in one look (5 MB in all), so it wasn't read.) |
| inspect-openapi-oversized | mcp | pass | inspected | openapi/unknown/inconclusive | (inspect_connection: openapi/unknown/inconclusive. The document at gauntlet.chickpea-qa.example is larger than Chickpea reads in one look (5 MB in all), so it wasn't read.) |
| inspect-docs | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-docs | slack | pass | inspected | docs | (inspect_connection: docs.) |
| inspect-docs | mcp | pass | inspected | docs | (inspect_connection: docs.) |
| inspect-docs-linked-spec | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-docs-linked-spec | slack | pass | inspected | docs/openapi/key | (inspect_connection: docs/openapi/key. Gauntlet REST API, 2 servers, 7 operations. Suggests GET and HEAD at gauntlet.chickpea-qa.example/rest/bearer/v1 with Authorization, check /rest/bearer/v1/me.) |
| inspect-docs-linked-spec | mcp | pass | inspected | docs/openapi/key | (inspect_connection: docs/openapi/key. Gauntlet REST API, 2 servers, 7 operations. Suggests GET and HEAD at gauntlet.chickpea-qa.example/rest/bearer/v1 with Authorization, check /rest/bearer/v1/me.) |
| inspect-url-secret | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-url-secret | slack | pass | refused | credential_in_url | That address looks like it carries a key or token, so Chickpea didn't contact it. Ask the person for the address without the secret part; a key goes through Chickpea's setup page, never in a URL. |
| inspect-url-secret | mcp | pass | refused | credential_in_url | That address looks like it carries a key or token, so Chickpea didn't contact it. Ask the person for the address without the secret part; a key goes through Chickpea's setup page, never in a URL. |
| inspect-url-secret-query | admin | unsupported | unsupported | - | Admin's custom connection form doesn't inspect a URL before it connects. |
| inspect-url-secret-query | slack | pass | refused | credential_in_url | That address looks like it carries a key or token, so Chickpea didn't contact it. Ask the person for the address without the secret part; a key goes through Chickpea's setup page, never in a URL. |
| inspect-url-secret-query | mcp | pass | refused | credential_in_url | That address looks like it carries a key or token, so Chickpea didn't contact it. Ask the person for the address without the secret part; a key goes through Chickpea's setup page, never in a URL. |
| compat-1.0-api | admin | n/a | n/a | - |   |
| compat-1.0-api | slack | n/a | n/a | - |   |
| compat-1.0-api | mcp | pass | connected | ok | Key saved. Chickpea checked it, and it works. You can close this window. [check_agent: ok, "It answered."] |
| compat-1.0-mcp | admin | n/a | n/a | - |   |
| compat-1.0-mcp | slack | n/a | n/a | - |   |
| compat-1.0-mcp | mcp | pass | connected | ok | Key saved. Chickpea checked it, and it works. You can close this window. [check_agent: ok, "Answered and listed 2 tools."] |
