# Connection gauntlet

A rerunnable measuring stick for custom connections. It has three parts:

- **A synthetic target** (`target/`): one Hono app that answers every auth shape and transport the custom connections program covers, on one origin, by path. The runner calls it in process. The same app deploys as a Worker.
- **A scenario manifest** (`scenarios.ts`): each thing a person or agent asks Chickpea to connect, the inputs they give, the world-class result, and the verdict each door got at the committed baseline.
- **A runner** (`run.ts`): drives Core's own code in process through three doors and prints a scoreboard. No LLM. A full run takes about a second.

`baseline.md` is the scoreboard for the tree it is committed with. It names no commit, so the same tree always writes the same file. Later units diff against it.

## Run it

```sh
npm run gauntlet                          # print the scoreboard
npm run gauntlet -- --only mcp-open,rest-429
npm run gauntlet -- --check               # also exit 1 when a verdict differs from the manifest's `today`, or a full run differs from baseline.md
npm run gauntlet -- --write               # also rewrite baseline.md (full in-process run only)
npm run gauntlet -- --json
GAUNTLET_TARGET=https://<deployed target> npm run gauntlet   # against a deployed target, over the real network
```

## What each door runs

| Door | How |
|---|---|
| `mcp` (management MCP) | For real. `connect_service` through the MCP server a plugin calls, then the setup link it returns: the runner claims the link and submits the form as the person would, or presses Continue for a sign-in. After a failure it reads `get_setup_status`, which is what the coding agent can learn. |
| `slack` | For real. `apply_workspace_changes`, `save_connection_key` and `request_setup` through the Slack tool adapter, with the person's message as the tools see it. A held change is approved through the Slack host's approval handler. An MCP key goes through the Add key form's save (`saveSlackFormKey`), or, in the `*-pasted` and `*-in-chat` rows, through `try_connection` and `save_connection_key` as a key pasted in chat; a sign-in goes through the setup link. |
| `admin` | Admin's own routes (`src/admin/routes.ts`), with the owner signed in, called with the bodies Admin's page sends (`assets/admin-ui/admin.js`): a custom MCP server's Test connection then create, a custom API's create with the read path the person names (the one save rule), Edit connection, Replace key, and a sign-in's start. A sign-in that needs the person's own OAuth app continues on the setup page Admin hands off to. What Admin's form can't express is `unsupported`. |

Every row runs in a fresh in-memory workspace.

### The network seam

Core runs its Workers network lane, the one Chickpea Cloud runs. Every guard still runs: URL validation, the egress scope with its private-range check, the MCP origin pin and redirect rules, and the OAuth endpoint checks. Only the platform fetch underneath is replaced:

- API checks get `connectionCheck: { cloudflare: true }`, so the egress scope resolves DNS over HTTPS.
- MCP discovery uses `createMcpGuardedFetch({ cloudflare: true })`, which skips Node's DNS pinning (an in-process target has no address to pin).
- The OAuth start gets `fetchFn`.
- `harness.ts` routes `globalThis.fetch`: DNS over HTTPS answers a public address, the target's origin goes to the Hono app, and anything else is refused.

No production code changed to make this work.

## Verdicts

| Verdict | Meaning |
|---|---|
| `pass` | The outcome and code match the expectation, and the person is told what `says` requires. |
| `partial` | Saved but unproven where a proven save was expected; or the right outcome for a different reason or without telling the person. |
| `fail` | A different outcome, or a code the expectation lists in `failIf`. |
| `unsupported` | The door has no way to take the inputs. The row says why. |
| `n/a` | The row is not about this door. |
| `error` | The runner itself broke. The run exits 1. |

Outcomes: `inspected`, `connected`, `saved_unverified` (in use without proof), `saved_pending` (saved, not in use until a check answers 2xx), `sign_in_ready`, `refused`, `unsupported`. Codes are the check kind, the setup failure code, the OAuth client kind (`dcr`, `cimd`, `preregistered`), or an inspection result.

`inspect-*` rows call `inspect_connection` on one target URL at the Slack and MCP doors; Admin's custom connection form doesn't inspect a URL. Their code is what it found: the kind, then for an MCP server its transport, auth plan and OAuth registration (`mcp/sse/none`, `mcp/streamable-http/sign_in/dcr`), `api/<plan>`, `unknown/<plan>` (a bare 401 says only that it takes a key), or `docs`. An OpenAPI digest's code is the kind, `openapi` after `docs` when a docs page led to the spec, the auth plan, and its first problem: `openapi/key`, `docs/openapi/key`, `openapi/unknown/inconclusive` (too large to read). A URL it refuses for carrying a secret is `refused` with `credential_in_url`.

## Add a scenario

1. If the shape is new, add a route to `target/app.ts`. Use only the fake values in `target/credentials.ts`, and build every URL from the request's origin so the Worker serves it too.
2. Add a row to `SCENARIOS` in `scenarios.ts`: the inputs, the `expected` outcome (door-neutral unless `expectedAt` says otherwise), and a placeholder `today`.
3. If the row uses a new kind of input, teach each door in `doors.ts` to take it, or return `unsupported` with the reason and the file that says so.
4. Run `npm run gauntlet -- --only <id>`, then set `today` to what each door got.
5. Run `npm run gauntlet -- --check --write` and commit `baseline.md` with the change.

## When a unit improves a door

1. Change the door's adapter in `doors.ts` if the unit adds an input. For example, U2a's next-only `mcpTransport` on `connect_service` moved the `mcp-sse-only` row at the MCP door from `unsupported` to `pass`: the adapter sends it, and the frozen surface's schema still refuses it.
2. Run `npm run gauntlet -- --check`. It lists every verdict that moved.
3. Update `today` for the rows that moved, run `npm run gauntlet -- --write`, and commit the new `baseline.md`. The PR's diff of `baseline.md` is the unit's evidence.

Never hand-merge `baseline.md`. On a conflict, take either side and run `npm run gauntlet -- --write` on the merged tree.

## Deploy the target

The target deploys as a throwaway Worker with one Durable Object, which holds legacy SSE sessions, the drift version, and whether the revocable shapes revoked their key between requests. `POST /control/drift` and `POST /control/revoke` flip them, with the control token from `target/credentials.ts`. While revoked, `/mcp/oauth-revocable`'s authorization server also refuses to renew its sign-in (`invalid_grant`); its tokens expire after one second, so every use renews them.

```sh
npx wrangler deploy --config qa/connection-gauntlet/target/wrangler.jsonc --name <run-owned name>
GAUNTLET_TARGET=https://<run-owned name>.<subdomain>.workers.dev npm run gauntlet
npx wrangler delete --name <run-owned name>
```

Keep the deployed URL, the account, and the removal command outside this repository. The drift server's switch (`POST /control/drift`) takes the control token in `target/credentials.ts`.

## Known limits

- The Admin door drives Admin's routes, not its page: a change to `assets/admin-ui/admin.js` shows here only when `doors.ts` changes the body it sends with it. A plain `mcp-oauth-*` sign-in at the Admin door stops at the authorization redirect, at engine level.
- No door re-lists a connected MCP server's tools today. `mcp-drift` reports `no_relist` and shows what a re-key would grant.
- `mcp-oauth-*` rows stop at the authorization redirect, except `mcp-oauth-preregistered`: there the person enters their app's client ID and secret where the page asks, and the runner follows the sign-in through the target's authorize and token endpoints, back to Chickpea's callback, to a connection with its tools listed (`signInWithOAuthApp` in `harness.ts`).
