# Meta Ads

Chickpea connects to Meta's official Ads MCP server at
`https://mcp.facebook.com/ads`. Each installation uses its own Meta developer
app. Chickpea does not operate a shared Meta app or require Composio for this
connector.

## Configure the installation

1. [Create a Meta app](https://developers.facebook.com/apps/creation/). Under
   **Ads and monetization**, choose the **Create & manage ads with ads MCP
   server** use case. The use case adds Facebook Login for Business. A
   business portfolio is needed only when the app reaches ad accounts your
   business does not own or manage. [Meta's Ads MCP setup guide](https://developers.facebook.com/documentation/ads-commerce/ads-ai-connectors/ads-mcp-server/ads-mcp-server-get-started)
   has the full flow. Chickpea requests `ads_mcp_management` and `ads_read`
   for reporting. Choosing **Reporting and editing** instead requests
   `ads_mcp_management` and `ads_management`.
2. In Chickpea, open **Settings → Connectors → Meta Ads** and copy the
   callback URL. In the Meta app, open **Facebook Login for Business →
   Settings** and paste it into **Valid OAuth Redirect URIs** under **Client
   OAuth settings**. It must match exactly. Both Admin and Slack-assisted setup
   use that callback.
3. Copy the App ID from the top of the app dashboard and save it in Chickpea.
   No app secret is required by this connector. Only a Chickpea owner or admin
   can change this setting.
4. Open an Agent's **Connections** tab, add **Meta Ads**, choose Personal or
   Team ownership, choose reporting or reporting and editing access, and sign
   in to Meta.
5. Review the ad account IDs and tools that Agent may use. Sign-in alone grants
   no tools. Reporting tools require an exact ad account restriction. Meta's
   account-queryability and reporting-field helpers are separate, unchecked
   choices; the account helper returns only the approved accounts. Write tools
   are also unchecked until explicitly selected. Some tools, including
   Instagram boosting, can require additional Meta permissions and remain
   unavailable when the signed-in token does not have them.

A new Meta app starts in Development mode, and only people with a role on the
app (Admin, Developer, or Tester) can grant its permissions. Add each person
who will sign in from Chickpea to the app first.

Reporting tools answer for one approved ad account per call. Besides
campaign reporting and insights, they cover the account's change history,
custom audiences and custom conversions. Their optional filters for
particular campaigns, ads, objects, people or datasets stay unavailable, so
each answers for the whole account. The change history
(`ads_account_get_activity_logs`) names the person behind each change and
includes billing events, which Admin's tool picker states. It can run to
megabytes for one week, so the
Agent is told to start with 50 entries and narrow the time window or event
category for more. A larger answer is cut to fit the model's context. An
account connected before the change history was offered lists it after its
next Reconnect.

## Budget history

**Budget history** (`chickpea_ads_budget_history`) is a narrower read that
Chickpea offers beside the change history. Meta does not list it. Chickpea
offers it whenever Meta lists the change history with a schema that passes
Chickpea's checks, and grants it the same way, for the approved ad accounts.
An owner can grant the change history, Budget history, or both. If Meta ever
lists a tool with the same name, Chickpea offers neither.

A Budget history call may send the ad account, `start_time`, `end_time` and
`limit` only. Chickpea sends it to Meta as a change history call in the
`budget` category. The limit defaults to 100 and is capped at 200. A time or
limit sent as `null` counts as left out. Meta's
answer never reaches the model. Chickpea replaces it with one JSON text block
(no structured copy), coverage first so that a result cut to fit the model's
context keeps it:

- `coverage`: how many entries Meta returned, how many billing and other
  entries were left out, and how many duplicates were removed. Meta gives no
  paging signal, so `complete` is true only when Meta returned fewer entries
  than the limit. Billing entries count toward the limit. `reasons` adds
  `page_full`, `window_defaulted` (no `start_time`, so Meta read the last
  three months), `unreadable_change` (a change whose amounts could not be
  read, kept with `change: null`), or `events_trimmed` (the result would be
  larger than the model reads of one tool result, so it keeps the oldest
  changes that fit, counts the rest in `events_trimmed`, and is never
  complete).
- `budget_events`: each campaign or ad set budget change, oldest first. Each
  change has its old and new amounts in the currency's smallest unit (2000 is
  20.00 USD), the currency, the budget period as Meta words it, who made it,
  and the time in the ad account's time zone as Meta displays it. A change is
  recognized by its data, so it works in any language. `level` is `campaign`
  or `ad_set` for Meta's English labels and `null` otherwise. `event_key` is the
  same for the same change in every answer.

An answer Chickpea cannot read fails the call with a reason code. A Meta error
becomes a short error result without Meta's text. A 401 goes back to the MCP
client as its status alone, so the client renews the sign-in and retries once,
as it does for Meta's other tools. A connection whose
discovery predates the change history offers Budget history after its next
Reconnect.

The tool catalog is gated by the schemas returned by the latest Meta discovery.
Chickpea shows only tools whose current schemas pass its safety checks. Each
tool may send only the arguments Chickpea reviewed for it. An argument Meta adds
later stays hidden from the Agent, and a call that sends it is refused. A tool
whose schema starts to require an unreviewed argument becomes unavailable. The
current catalog supports changes to existing ad sets through
`ads_update_entity`; `ads_create_ad_set` remains unavailable because its
creation schema has not been validated. Reconnect to refresh the catalog after
Meta changes its schemas.

Before changing an existing object or creating an ad or ad set under a parent,
Chickpea uses the same OAuth token for a read-only Graph API v26 lookup of the
object's `id` and `account_id`. The write is blocked before the MCP call unless
that ownership matches an approved ad account. Other creations must name an
approved account. Audience operations whose MCP input has no ad account use
the connection's internal approved-account scope for the same check. Selecting
a write tool grants the Agent access to it; Chickpea instructs the model to make
only requested changes, but does not add an automatic confirmation to every
write call.

Meta's update service has been observed to pause an active campaign during a
budget decrease even when the request contains only the budget. Meta now stages
such an edit as an unpublished draft instead, so Chickpea changes an active
campaign's daily budget in two writes, each checked before it is sent:

1. **Stage.** `ads_update_entity` with only `daily_budget`, in cents, on a
   campaign. Graph must show the campaign `ACTIVE` with its own daily budget, in
   a USD ad account, and the new amount must differ from the current one.
   Chickpea then reads the campaign's pending drafts itself with
   `ads_get_ad_entities` and refuses if the campaign holds any other unpublished
   edit. An identical staged budget is not sent again.
2. **Publish.** `ads_activate_entity` with `object_ids` holding only that
   campaign's ID. Chickpea publishes only a change the Agent staged in the
   same conversation, or found already staged there with exactly the same
   budget. It publishes only while the campaign is still `ACTIVE` with the
   daily budget it was staged over, and only after a fresh draft read shows
   exactly that budget. Meta answers `PUBLISHING`; the Agent reads the campaign back.

Both writes need the update, campaign read, and activation tools for the ad
account; without all three, Chickpea refuses before sending anything. A stage
or publish on a campaign is refused while another is still being sent.
Chickpea never sends `publish_as_active` or `allow_partial_publish`, and never
publishes with `ignore_validation_errors`. A plain activation of an entity that
is already active is refused, because Meta would publish whatever is staged
under it.

Budget changes to active ad sets and ads, lifetime budgets, campaigns budgeted
at the ad set level, edits that combine the budget with other fields, and ad
accounts in other currencies stay blocked. Change those in Ads Manager. Paused
entities keep direct budget edits. Chickpea does not reactivate an entity
automatically after an unexpected pause.

The helpers may request bounded correlation, advertiser-request, or reporting
field-name inputs. These are provider metadata, not ad-account selectors. The
account helper may also advertise optional pagination inputs, but Chickpea does
not expose those to the Agent. Its first response must be complete; a paginated
or otherwise unfamiliar account response fails closed without exposing other
accounts. Meta currently describes account results as pages of up to 50, so an
installation with more than 50 visible ad accounts cannot use this helper until
bounded pagination is supported.

Use the deployment's stable public HTTPS origin. Callback paths generated for
individual setup sessions do not need to be registered separately. Localhost
registrations do not authorize callbacks to a deployed installation.

A self-hosted installation still needs its own Meta app. Meta's eligibility,
app roles, business verification and review requirements apply. An app for your
own business and a service accessing other businesses have different review
requirements; see [Meta's guidance](https://developers.facebook.com/blog/post/2026/07/16/meta-ads-mcp-server/)
before offering access to other businesses.

## Reconnect and change access

Use **Reconnect for reporting** or **Reconnect for reporting and editing** in
the account's menu to refresh Meta permissions or its tool catalog. Reconnect
does not silently increase an existing connection's access. The Agent cannot
use the account until sign-in completes. If you cancel at Meta, use **Sign in**
to finish connecting again.

Changing or removing the installation App ID requires accounts using the old
configuration to sign in again. Saving the same App ID preserves existing
connections. Old callbacks and refresh responses cannot restore the prior app's
authorization after a change.

Rediscovery keeps each previously selected tool that still passes those checks
with the same ad account field, including after Meta adds optional arguments to
it. A selected tool that no longer passes them is removed from the selection.
Newly discovered tools require another review. Disconnecting the
Chickpea connection removes its local authorization; it does not revoke the
Meta app globally or change access used by other applications.

Verify reporting with a read-only request before testing changes. Actual ad
creation, editing, activation, audience changes, and deletion require an
attended manual check in an approved test account.
