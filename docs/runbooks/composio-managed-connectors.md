# Composio-managed connectors

Chickpea can delegate OAuth credentials, refresh, and API execution to Composio while keeping authorization and product behavior inside Chickpea. New Gmail, Google Calendar, Google Drive, Google Sheets, Google Docs, Google Slides, Search Console, Google Analytics, and Notion connections use this managed path. Existing Native Notion connection records remain readable and editable so installations can upgrade without breaking saved Agents, but the native preset is no longer offered for new connections.

Self-hosters opt in by supplying their own Composio project key. Without that key the adapter is dormant and Chickpea's native API and MCP connection lanes continue to work.

## Security boundary

Chickpea owns:

- team versus personal ownership and account selection;
- stable per-organization or per-membership Composio user IDs;
- the capability ceiling granted to each account and Agent binding;
- the read or read-and-write lane of each connection, and current-member authorization;
- schedule dependency state, local revocation state, and reconnect UX;
- the small, stable tool surface exposed to the model.

Composio owns OAuth credentials, token refresh, Connect Link, and upstream Google API execution. Chickpea persists only the opaque connected-account reference and the non-secret policy. The remote principal and account reference are omitted from the durable runtime plan and model context.

Every invocation re-reads the live Chickpea account and Agent binding, pins one exact Composio account, and executes one reviewed Composio tool at a dated toolkit version. Multiple accounts that could satisfy the same tool group fail closed instead of making an implicit account choice.

Connector writes do not ask for a per-call confirmation. The connection's access lane is the write boundary. A connection gets write access only when that connector's write lane is ready in this deployment and the setup link's capability ceiling includes write capabilities; otherwise it is read-only. A read-only connection never receives write tools, and a write-lane capability runs whenever the Agent judges that it fits the task. Assign each capability's lane carefully, because a tool that changes data but sits in the read lane would run on a read-only connection. Saved Agent instructions can still ask the Agent to confirm first; no host-side gate enforces that.

An Agent's binding starts with every capability in its account's ceiling. On a ready connection, **Edit tools** in the Agent's Connections tab changes that Agent's binding to any non-empty set of the catalog's capabilities that the account's sign-in covers, grouped by read and write lane. A sign-in issued on the write lane covers every capability; one on the read lane covers only reads, so a read-only connection offers only its read capabilities. A sign-in recorded before its lane was stored has the lane its account group needs. Composio issues each credential from the auth config for its toolkit and lane, and that config alone sets the provider scopes, so a capability the catalog gained after the sign-in needs no new sign-in. Choosing one the account's ceiling does not list adds it to the ceiling first and logs `chickpea.managed_connection.capabilities_added`; only its owner widens a personal connection's ceiling. Owners and Admins edit team connections; a member edits their own personal ones. The sign-in and other Agents' bindings stay as they are, and a reconnect keeps the choice because it rewrites only the account. `GET /admin/api/agents/:id/connections` lists each attached managed account's `choosableCapabilities`. `PUT /admin/api/agents/:agentId/connections/:connectionAccountId/managed/capabilities` takes the account revision and the chosen capability IDs, and refuses an empty choice, a capability the sign-in does not cover or the catalog does not list, or a stale revision. The management MCP's `update_connection` `addTools` adds any capability the editor would offer, writes included on a write-lane sign-in, by the same rule (`choosableCapabilities`), the same owner rule and the same log line, and `get_agent` lists them as `availableTools`. On a read-lane sign-in it refuses a write and says a reconnect keeps the lane, so a write needs a new sign-in.

## Readiness matrix

Every row requires an active project key plus its deterministic managed-auth configuration. Normal OSS setup prepares those configurations from one key in **Settings → Connectors**; lane-specific environment IDs are compatibility overrides, and the webhook is optional. Every override must belong to the active project and be enabled, Composio-managed, and unrestricted. An invalid override disables only that lane; it does not disable the provider or other connectors.

Compatibility overrides also work with an encrypted project key saved in Admin.
Run connector preparation after changing an override. Preparation verifies it
against that key, persists the selected ID, and leaves other access lanes on
their defaults. A temporary inspection failure reports partial setup and keeps
only an exact, previously verified ID. Without that matching durable ID the lane
stays unavailable; it never substitutes a broader default. Explicit Admin retries
re-inspect immediately, and an incompatible result removes the lane. Runtime
requests use the persisted IDs without repeating provider setup.

| Connector/toolkit | Lanes | Admin selection | Additional hosted prerequisite |
|---|---|---|---|
| Gmail / `gmail` | Read, write | Exact team or personal account | Accept broad managed-app grant for launch |
| Calendar / `googlecalendar` | Read, write | Exact team or personal account | Accept broad managed-app grant for launch |
| Drive / `googledrive` | Read, write | Exact team or personal account | Accept broad managed-app grant for launch |
| Sheets / `googlesheets` | Read, write | Exact team or personal account | Disposable artifact canary |
| Docs / `googledocs` | Read, write | Exact team or personal account | Disposable artifact canary |
| Slides / `googleslides` | Read, write | Exact team or personal account | Disposable artifact canary |
| Search Console / `google_search_console` | Read | One or more sites | Selected/unselected resource denial canary |
| Analytics / `google_analytics` | Read | One or more GA4 properties | Selected/unselected resource denial canary |
| Notion / `notion` | Read, write | Provider OAuth page/database picker | Sibling-denial acceptance is a launch gate |
| HubSpot / `hubspot` | Read, write | Exact portal | Accept managed-app warning; triggers remain off |
| Gong / `gong` | Read | One or more workspaces | Accept documented company-wide endpoints |
| Google Ads / `googleads` | Read, write | One or more non-manager clients | Basic/Standard token plus permissible-use declaration |
| YouTube / `youtube` | Read, write | One or more channels; writes require one unambiguous actor | Quota/audit posture; expect managed-app shared quota |

## Curated Google surface

Each Google service is a separate connection and consent flow. Choosing **Read and write** adds the write capabilities to the read capabilities; it does not expose the rest of the Composio toolkit.

| Service | Chickpea capability | Composio tool | Model tool |
|---|---|---|---|
| Gmail | `gmail.profile.read` | `GMAIL_GET_PROFILE` | `gmail_get_profile` |
| Gmail | `gmail.messages.search` | `GMAIL_FETCH_EMAILS` | `gmail_search_messages` |
| Gmail | `gmail.drafts.create` | `GMAIL_CREATE_EMAIL_DRAFT` | `gmail_create_draft` |
| Gmail | `gmail.messages.send` | `GMAIL_SEND_EMAIL` | `gmail_send_message` |
| Calendar | `calendar.calendars.list` | `GOOGLECALENDAR_LIST_CALENDARS` | `google_calendar_list_calendars` |
| Calendar | `calendar.events.list` | `GOOGLECALENDAR_EVENTS_LIST` | `google_calendar_list_events` |
| Calendar | `calendar.events.create` | `GOOGLECALENDAR_CREATE_EVENT` | `google_calendar_create_event` |
| Calendar | `calendar.events.update` | `GOOGLECALENDAR_PATCH_EVENT` | `google_calendar_update_event` |
| Calendar | `calendar.events.delete` | `GOOGLECALENDAR_DELETE_EVENT` | `google_calendar_delete_event` |
| Drive | `drive.files.search` | `GOOGLEDRIVE_FIND_FILE` | `google_drive_search_files` |
| Drive | `drive.files.metadata` | `GOOGLEDRIVE_GET_FILE_METADATA` | `google_drive_get_file_metadata` |
| Drive | `drive.files.read` | `GOOGLEDRIVE_PARSE_FILE` | `google_drive_read_file` |
| Drive | `drive.files.create` | `GOOGLEDRIVE_CREATE_FILE_FROM_TEXT` | `google_drive_create_text_file` |
| Sheets | `sheets.spreadsheets.search` | `GOOGLESHEETS_SEARCH_SPREADSHEETS` | `google_sheets_search` |
| Sheets | `sheets.spreadsheets.metadata` | `GOOGLESHEETS_GET_SPREADSHEET_INFO` | `google_sheets_get_metadata` |
| Sheets | `sheets.values.get` | `GOOGLESHEETS_VALUES_GET` | `google_sheets_get_values` |
| Sheets | `sheets.tables.query` | `GOOGLESHEETS_LOOKUP_SPREADSHEET_ROW` | `google_sheets_lookup_row` |
| Sheets | `sheets.spreadsheets.create` | `GOOGLESHEETS_CREATE_GOOGLE_SHEET1` | `google_sheets_create` |
| Sheets | `sheets.values.update` | `GOOGLESHEETS_VALUES_UPDATE` | `google_sheets_update_values` |
| Sheets | `sheets.values.append` | `GOOGLESHEETS_SPREADSHEETS_VALUES_APPEND` | `google_sheets_append_values` |
| Sheets | `sheets.rows.upsert` | `GOOGLESHEETS_UPSERT_ROWS` | `google_sheets_upsert_rows` |
| Sheets | `sheets.sheets.add` | `GOOGLESHEETS_ADD_SHEET` | `google_sheets_add_sheet` |
| Docs | `docs.documents.search` | `GOOGLEDOCS_SEARCH_DOCUMENTS` | `google_docs_search` |
| Docs | `docs.documents.get` | `GOOGLEDOCS_GET_DOCUMENT_BY_ID` | `google_docs_get` |
| Docs | `docs.documents.text` | `GOOGLEDOCS_GET_DOCUMENT_PLAINTEXT` | `google_docs_get_text` |
| Docs | `docs.documents.export_pdf` | `GOOGLEDOCS_EXPORT_DOCUMENT_AS_PDF` | `google_docs_export_pdf` |
| Docs | `docs.documents.create` | `GOOGLEDOCS_CREATE_DOCUMENT` | `google_docs_create` |
| Docs | `docs.documents.create_markdown` | `GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN` | `google_docs_create_markdown` |
| Docs | `docs.documents.insert_text` | `GOOGLEDOCS_INSERT_TEXT_ACTION` | `google_docs_insert_text` |
| Docs | `docs.documents.update_markdown` | `GOOGLEDOCS_UPDATE_DOCUMENT_MARKDOWN` | `google_docs_update_markdown` |
| Docs | `docs.documents.update_section_markdown` | `GOOGLEDOCS_UPDATE_DOCUMENT_SECTION_MARKDOWN` | `google_docs_update_section` |
| Slides | `slides.presentations.get` | `GOOGLESLIDES_PRESENTATIONS_GET` | `google_slides_get_presentation` |
| Slides | `slides.pages.get` | `GOOGLESLIDES_PRESENTATIONS_PAGES_GET` | `google_slides_get_page` |
| Slides | `slides.pages.thumbnail` | `GOOGLESLIDES_GET_PAGE_THUMBNAIL2` | `google_slides_get_thumbnail` |
| Slides | `slides.presentations.create` | `GOOGLESLIDES_CREATE_PRESENTATION` | `google_slides_create` |
| Slides | `slides.presentations.create_markdown` | `GOOGLESLIDES_CREATE_SLIDES_MARKDOWN` | `google_slides_create_markdown` |
| Slides | `slides.presentations.copy_template` | `GOOGLESLIDES_PRESENTATIONS_COPY_FROM_TEMPLATE` | `google_slides_copy_template` |
| Slides | `slides.presentations.batch_update` | `GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE` | `google_slides_update` |

Gmail search omits bodies, snippets, previews, raw payloads, and attachment data unless the model explicitly requests body access. Artifact searches return compact ID/title/link metadata. Sheets ranges and Markdown are bounded, and Slides accepts only reviewed create-slide, insert-text, and replace-all-text operations. Composio's deprecated Sheets batch update, SQL-like table query, arbitrary batch bodies, sharing, and delete tools are absent. Selected capabilities authorize execution within their resource scopes; explicit read-only grants remain enforced. The model interprets the requested task without a request-word classifier. Connector output is size-bounded before it returns to the model.

### Growth analytics resource boundary

Search Console and Google Analytics are read-only and resource-scoped. OAuth completion alone leaves the connection pending with no Agent tools. An Admin must choose one or more provider-discovered Search Console sites or GA4 properties. Chickpea stores opaque local handles plus safe labels; it does not expose the provider site URL, property ID, connected-account reference, or principal to the Agent. The provider adapter resolves a selected handle and inserts the real resource reference immediately before an exact-account call. An unknown, removed, or unselected handle fails before dispatch.

| Service | Chickpea capability | Composio tool | Model tool |
|---|---|---|---|
| Search Console | `search_console.sites.get` | `GOOGLE_SEARCH_CONSOLE_GET_SITE` | `google_search_console_get_site` |
| Search Console | `search_console.sitemaps.list` | `GOOGLE_SEARCH_CONSOLE_LIST_SITEMAPS` | `google_search_console_list_sitemaps` |
| Search Console | `search_console.sitemaps.get` | `GOOGLE_SEARCH_CONSOLE_GET_SITEMAP` | `google_search_console_get_sitemap` |
| Search Console | `search_console.urls.inspect` | `GOOGLE_SEARCH_CONSOLE_INSPECT_URL` | `google_search_console_inspect_url` |
| Search Console | `search_console.analytics.query` | `GOOGLE_SEARCH_CONSOLE_SEARCH_ANALYTICS_QUERY` | `google_search_console_query_analytics` |
| Google Analytics | `analytics.properties.get` | `GOOGLE_ANALYTICS_GET_PROPERTY` | `google_analytics_get_property` |
| Google Analytics | `analytics.metadata.get` | `GOOGLE_ANALYTICS_GET_METADATA` | `google_analytics_get_metadata` |
| Google Analytics | `analytics.quotas.get` | `GOOGLE_ANALYTICS_GET_PROPERTY_QUOTAS_SNAPSHOT` | `google_analytics_get_quota` |
| Google Analytics | `analytics.reports.run` | `GOOGLE_ANALYTICS_RUN_REPORT` | `google_analytics_run_report` |
| Google Analytics | `analytics.reports.realtime` | `GOOGLE_ANALYTICS_RUN_REALTIME_REPORT` | `google_analytics_run_realtime_report` |
| Google Analytics | `analytics.reports.pivot` | `GOOGLE_ANALYTICS_RUN_PIVOT_REPORT` | `google_analytics_run_pivot_report` |
| Google Analytics | `analytics.reports.funnel` | `GOOGLE_ANALYTICS_RUN_FUNNEL_REPORT` | `google_analytics_run_funnel_report` |

Search Console site creation/deletion and sitemap submission are absent. Analytics administration, event ingestion, property/user management, and arbitrary filter bodies are absent. Date ranges are capped at 366 days; dimension, metric, row, offset, and pagination inputs are schema-bounded. When Analytics returns quota counters, the smallest remaining value is copied into connector telemetry without logging the report payload.

## Curated Notion surface

The page/database picker in Notion's own OAuth screen sets what a sign-in can reach. The grant includes descendants that Notion makes available beneath the selected pages or databases. To change that selection, sign in again on the same managed account: in the Agent's Connections tab, open the connection's menu and choose **Change Notion pages** (Settings › Connectors › Connected accounts offers the same button). Notion's picker opens with the pages already shared, so the person checks pages to add and unchecks pages to remove. The connection ID, Agent binding, and capability ceiling stay the same; Chickpea re-validates the new account and refreshes the page list Admin shows. Asking the Agent in Slack to connect Notion again issues a link for the same connection.

Chickpea can limit one Agent to some of those pages, and it checks the limit on every Notion call.

- **Pages for one Agent.** An Agent's binding may hold an "Only these pages" choice under `notionPages`, at most 256 canonical Notion page and database ids. Without a choice, the Agent reaches everything its sign-in reaches. With one, the Agent reaches a page only when the page or one of its ancestors is chosen. A choice on one Agent never narrows another Agent on the same sign-in. Only a page that the sign-in lists as a root can be chosen. When someone signs in again and Notion's complete list no longer names a chosen page, Chickpea removes that page from every choice on the sign-in, so sharing it again later does not bring it back unasked.
- **Refusal.** A page outside the choice, a page the sign-in cannot see, and a scoped page or database read that fails for any reason other than a rate limit or a cancelled request all return the same `validation_failed` tool error, "That Notion page isn't available to this Agent." Search drops the results it cannot place inside the choice. For a limited Agent it reports no count, no cursor, and no sign that more results exist. A limited Agent also gets the refusal, before anything is sent, when it creates a page whose title or Markdown names another Notion object (`<page>`, `<database>`, `<data-source>`, `<synced_block>`, `<synced_block_reference>`, `<mention-page>`, `<mention-database>`, `<mention-data-source>`). `<page url>` moves an existing page under the new one, and the other tags embed or mention pages the walk never checked. Appended blocks travel as rich text, not Markdown, and are not checked. The block that an append names to follow passes the same check as the block it appends to.
- **Accepted limits.** Content inside an allowed page, such as mentions, synced blocks, linked views, and relation rows, is outside the boundary. No Notion tool reads a data source's database, and Chickpea places a data source only by the data source's own parent. A limited Agent's data source query therefore passes only after a search through the same provider instance returned that data source within the last 5 minutes. A limited Agent sees only the first page of search results, filtered to the pages it may reach. Chickpea does not send a cursor that a limited Agent names, so the Agent cannot page further, and the page can come back short or empty while Notion holds more pages the Agent may reach.
- **Lookup cost.** An Agent without a choice makes no extra calls. For a limited Agent, Chickpea walks parent links up to 24 levels with `NOTION_RETRIEVE_PAGE`, `NOTION_FETCH_DATABASE`, and `NOTION_FETCH_BLOCK_METADATA`, and stops at the first chosen page. Each lookup is one Composio tool execution and counts toward Composio usage. The workspace, a parent the sign-in cannot see, an unknown parent, a cycle, a failed lookup, and the depth limit all refuse. Reads reuse parent links cached for 5 minutes per provider instance, up to 4,096 links. The cache holds links, never verdicts, so a changed choice applies to the next call. Writes look up every link again. Page and database reads check the parent in their own response, and search spends at most 12 lookups per call. Chickpea rechecks the Agent's authority before every lookup, and a choice that changes during a request refuses the rest of it.

| Chickpea capability | Composio tool | Model tool |
|---|---|---|
| `notion.content.search` | `NOTION_FETCH_DATA` | `notion_search` |
| `notion.pages.get` | `NOTION_RETRIEVE_PAGE` | `notion_get_page` |
| `notion.pages.markdown` | `NOTION_GET_PAGE_MARKDOWN` | `notion_get_page_markdown` |
| `notion.databases.get` | `NOTION_FETCH_DATABASE` | `notion_get_database` |
| `notion.databases.query` | `NOTION_QUERY_DATABASE` | `notion_query_database` |
| `notion.data_sources.query` | `NOTION_QUERY_DATA_SOURCE` | `notion_query_data_source` |
| `notion.pages.create` | `NOTION_CREATE_NOTION_PAGE` | `notion_create_page` |
| `notion.pages.update_properties` | `NOTION_UPDATE_ROW_DATABASE` | `notion_update_page_properties` |
| `notion.pages.append_blocks` | `NOTION_ADD_MULTIPLE_PAGE_CONTENT` | `notion_append_page_blocks` |

Search and reads return bounded, normalized data. Page-property writes accept only reviewed scalar property types, and block appends accept a bounded text-oriented block vocabulary. Archive, delete, sharing, permission administration, arbitrary page updates, and raw block trees are absent. Admin may show a bounded list of the page and database labels that a row's Agent may reach. Those labels are display only, and no authorization decision reads them.

New Notion connections use the managed path. Existing Native Notion records remain readable and editable but do not appear as a new-connection catalog option. If one Agent owns both a legacy and managed Notion account, an unnamed Notion request withholds both account paths and asks the member to choose a label; naming one account selects only that path.

### Personal and team Notion connections

Notion keeps one page list per person for Composio's Notion app. If one Notion account backed both a personal and a team connection, team Agents could reach the pages that person shared for personal use. So in a workspace, one Notion account backs connections of one owner kind only. Per-Agent page limits are not affected.

A connection's signer is the member who last completed its sign-in (`signIn.signedBy`): whoever connected it, or whoever signed in to it again, including with **Change Notion pages**. Every Agent sharing a sign-in has its signer, so whoever adds an Agent to a sign-in does not become its signer. A connection saved before Chickpea recorded signers falls back to its owner for a personal connection and its creator for a team connection. Chickpea identifies the Notion person who signed in with `NOTION_GET_ABOUT_ME`. When that call names no one, the sign-in records the signer's membership instead, and that person cannot be compared with anyone. When the call fails, the sign-in fails and saves nothing, so a recorded person always comes from its own sign-in. A person carried over from an earlier sign-in could be a different Notion account.

- **Before Notion opens.** This check applies to new connections, from Admin and from Slack setup links. If the person starting the sign-in signed a live Notion connection of the other kind in the workspace, Chickpea does not open Notion. It explains the rule and offers Cancel or **Continue with a different Notion account**. Continuing sends `differentAccount`, which skips only this check.
- **After sign-in.** This check applies to new connections and to every reconnect, including **Change Notion pages**, from both doors. Chickpea refuses the sign-in when a live Notion connection of the other kind has the same Notion person. It also refuses when either person cannot be compared and the person signing in signed that connection. A refusal deletes the new Composio connected account and saves nothing. A refused reconnect leaves the existing connection unchanged. Admin and the Slack setup link answer `409 managed_sign_in_mix_refused`.
- **Residual.** The pages someone checks in Notion's picker during a refused sign-in stay shared with Composio's Notion app for that Notion account. When the refused sign-in used the same account as the other connection, that connection can reach them. The refusal message says so only when Chickpea compared the two Notion persons, and tells the person to remove the pages in that connection's menu with **Change Notion pages**. When a person could not be compared, the message says Chickpea could not tell whether it was the same account.
- **Shared Notion logins.** Two teammates who share one Notion login pass the first check, because neither signed the other's connection. The after-sign-in check catches them by Notion person, with the same residual.
- **Not caught.** A mix is missed when a person cannot be compared and the person signing in did not sign the other connection: a sign-in that Notion does not name, or an older connection with no recorded person signed by someone else. When another Admin signs in to a team connection again, they become its signer. If they used the earlier signer's Notion account and Notion names nobody, a personal sign-in by the earlier signer is missed.

Connections that mixed owner kinds before this check are left as they are.

## Curated HubSpot surface

HubSpot is bound to one exact Composio connected account. During validation, Chickpea calls `HUBSPOT_GET_ACCOUNT_INFO` through that account and requires a valid portal ID. Portal/account selectors never appear in Agent input. Every later call pins the same Chickpea principal, connected-account reference, and toolkit version server-side.

| Chickpea capability | Composio tool | Model tool |
|---|---|---|
| `hubspot.account.get` | `HUBSPOT_GET_ACCOUNT_INFO` | `hubspot_get_account` |
| `hubspot.objects.search` | `HUBSPOT_SEARCH_CRM_OBJECTS_BY_CRITERIA` | `hubspot_search_objects` |
| `hubspot.objects.get` | `HUBSPOT_READ_CRM_OBJECT_BY_ID` | `hubspot_get_object` |
| `hubspot.owners.list` | `HUBSPOT_RETRIEVE_PAGE_OF_CRM_OWNERS` | `hubspot_list_owners` |
| `hubspot.pipelines.list` | `HUBSPOT_RETRIEVE_ALL_PIPELINES_FOR_SPECIFIED_OBJECT_TYPE` | `hubspot_list_pipelines` |
| `hubspot.associations.list` | `HUBSPOT_LIST_OBJECT_ASSOCIATIONS` | `hubspot_list_associations` |
| `hubspot.association_types.list` | `HUBSPOT_LIST_ASSOCIATION_TYPES` | `hubspot_list_association_types` |
| Contact/company/deal/ticket create | `HUBSPOT_CREATE_CRM_OBJECT_WITH_PROPERTIES` | Typed `hubspot_create_*` tools |
| Contact/company/deal/ticket update | `HUBSPOT_PARTIALLY_UPDATE_CRM_OBJECT_BY_ID` | Typed `hubspot_update_*` tools |
| `hubspot.notes.create` | `HUBSPOT_CREATE_NOTE` | `hubspot_create_note` |
| `hubspot.tasks.create` | `HUBSPOT_CREATE_TASK` | `hubspot_create_task` |
| `hubspot.meetings.create` | `HUBSPOT_CREATE_MEETING` | `hubspot_create_meeting` |
| `hubspot.associations.create` | `HUBSPOT_CREATE_OBJECT_ASSOCIATION` | `hubspot_create_association` |

Search is limited to contacts, companies, deals, tickets, notes, tasks, meetings, and calls. Chickpea accepts one bounded filter group, one sort, a page size of at most 100, and only the reviewed common property set for each object type. That set includes each object's create and modify timestamps (`createdate` and `lastmodifieddate` on contacts, `createdate` and `hs_lastmodifieddate` on companies, deals, and tickets, `hs_createdate` and `hs_lastmodifieddate` on activities) and `hs_object_id`, a stable key for walking records in ID order. HubSpot returns unsorted search results oldest first and stops any one search at 10,000 results, so an Agent sorts by create date to reach the newest records. Creates and updates use typed fields that Chickpea converts to a provider property map; the model cannot submit arbitrary/custom property dictionaries. Returned records include stable IDs, selected allowlisted properties, display names, timestamps, pipeline/stage values where requested, and a pagination cursor. Creates, updates, and associations are available only on a connection with write access. A timeout after dispatch is ambiguous and must be verified by stable record ID/search before retrying.

Privacy/GDPR operations, archive/delete/merge, bulk and import APIs, schema and pipeline administration, workflows, marketing publication, raw API passthrough, and triggers are absent. As of 2026-08-23, Composio says its default HubSpot OAuth app is still awaiting HubSpot approval, so users may see a **Connecting an unverified app** warning. The connection can work after explicit acceptance. Composio-managed auth can remove only optional scopes already present on that app; use a custom auth config later if Chickpea needs its own approved branding or a different scope set. HubSpot triggers are intentionally disabled because Composio requires each user to provide a HubSpot app ID and developer API key, and Chickpea has no trigger-ingestion contract.

Track two upstream migration deadlines in staging canaries: HubSpot's legacy v1 OAuth endpoints are deprecated on 2027-02-16, and legacy v4 APIs become unsupported on 2027-03-30. Before either date, confirm the pinned Composio toolkit has migrated to HubSpot's supported date-based API and rerun portal validation plus disposable read/write canaries.

## Curated Gong surface

Gong is read-only and requires an Admin to select at least one provider-discovered workspace after OAuth. Until that selection is saved, the connection stays pending and no Gong tools reach Agents. Chickpea stores local opaque workspace handles and safe labels; Agent inputs never contain Gong workspace IDs, the Composio connected-account ID, or the Composio principal. The provider adapter resolves the selected local handle immediately before an exact-account call.

| Chickpea capability | Composio tool | Model tool |
|---|---|---|
| `gong.workspaces.list` | `GONG_LIST_ALL_COMPANY_WORKSPACES_V2_WORKSPACES` | `gong_list_workspaces` |
| `gong.users.list` | `GONG_LIST_USERS_V2_USERS` | `gong_list_users` |
| `gong.calls.list` | `GONG_LIST_CALLS_V2_CALLS` | `gong_list_calls` |
| `gong.calls.get` | `GONG_RETRIEVE_CALL_DETAILS_V2_CALLS` | `gong_get_call` |
| `gong.transcripts.get` | `GONG_RETRIEVE_CALL_TRANSCRIPTS_V1_CALL_TRANSCRIPTS` | `gong_get_transcript` |
| `gong.interactions.stats` | `GONG_RETRIEVE_INTERACTION_STATS_V1_STATS_INTERACTION` | `gong_get_interaction_stats` |
| `gong.coaching.metrics` | `GONG_RETRIEVE_COACHING_METRICS_V1_STATS_COACHING` | `gong_get_coaching_metrics` |
| `gong.scorecards.list` | `GONG_LIST_SCORECARDS_V2_SETTINGS_SCORECARDS` | `gong_list_scorecards` |
| `gong.scorecards.activity` | `GONG_RETRIEVE_SCORECARDS_ACTIVITY_V1_STATS_SCORECARDS` | `gong_get_scorecard_activity` |
| `gong.tasks.list` | `GONG_LIST_TASKS_V1_TASKS` | `gong_list_tasks` |
| `gong.trackers.list` | `GONG_LIST_TRACKERS_V2_SETTINGS_TRACKERS` | `gong_list_trackers` |
| `gong.call_outcomes.list` | `GONG_LIST_CALL_OUTCOMES_V2_SETTINGS_CALL_OUTCOMES` | `gong_list_call_outcomes` |

Call, coaching, interaction, and scorecard ranges are capped at 90 days. Task filters and every page/cursor are schema-bounded. Transcripts are normalized to at most 100 segments and 100,000 characters per result; text remains untrusted external content and receives no instruction authority. Connector telemetry records only sanitized result byte counts, latency, call counts, safe provider metadata, and outcomes. It never records transcript text or tool arguments.

The selected workspace is a strict Chickpea authorization gate, but several Gong company settings/statistics endpoints do not accept a workspace parameter. For those capabilities, selection does not narrow Gong's upstream response below the connected company's permissions. Treat `users`, interaction statistics, scorecard definitions/activity, and call-outcome definitions as company-visible reads gated by an Admin-selected workspace, not as proof of provider-enforced workspace isolation. Calls, transcripts, coaching, tasks, and trackers pass the selected workspace upstream where Gong supports it; call-detail responses additionally fail closed unless their returned workspace matches the selection. If a customer needs strict upstream workspace isolation for every read, omit the company-wide capabilities from that Agent binding.

User administration, permission changes, CRM registration, data/privacy deletion, raw API access, triggers, and every Gong write are absent. Toolkit version changes require contract review because Gong schemas and workspace coverage vary by endpoint.

## Manifest connectors

Freshdesk and the other toolkits listed in `src/connections/catalog/composio-headers.ts` are compiled from reviewed manifests instead of hand-written capability files. Each toolkit has one manifest, `src/connections/catalog/manifests/<toolkit>.json`, and one dated metadata snapshot, `src/connections/catalog/manifests/snapshots/<toolkit>/<version>.json`. The manifest pins the toolkit version, the sign-in mode, the catalog copy, a `validationCapability`, the reviewer's decisions, and every capability with its Composio tool, lane, effect class, bounded input schema, and result cap. A hand-written connector for the same toolkit takes precedence over its manifest.

`npm run connectors:composio -- generate` writes two catalog modules from every committed manifest but the held ones. `composio-headers.ts` holds what the catalog lists before any manifest loads: each manifest's copy, sign-in mode, preset, version, validation call, and each capability's ID, tool name, lane, effect, side-effect label, and result cap. `composio-details.ts` imports each whole manifest with `import()`, so a toolkit's tool descriptions and input schemas load only when it is first used. The Worker's static closure carries the headers and none of the manifests: turn staging and the Slack Agent object's start load the toolkits a turn's plan names, and a routine run's object loads every toolkit when it starts. The check fails when either module is stale.

A reviewed manifest can be held out of the catalog. Google Maps is held because every Maps read needs input, so it needs `validationArguments` that nobody has chosen and checked yet; Composio's own current-user check looks up a fixed place ID. LinkedIn is held because its only write, posting, publishes by default: `lifecycleState` defaults to `PUBLISHED` and `visibility` is required, so no withheld argument can hold a post as a draft, and every connector ships read and write tools. A held manifest is listed with its reason in `HELD_COMPOSIO_MANIFESTS` in `src/connections/catalog/composio-manifests.ts`, and the generator leaves it out. The check still validates it, and it never reaches the catalog, the presets, or the Worker bundle. To ship it, remove it from the held list, run `npm run connectors:composio -- generate`, and add its logo. Trello was held until a live probe on 2026-10-27 showed its Connect Link reaching Trello's authorize page. The probe ran on Cobalt, serving `f474e973`, a probe-only build that shipped Trello; started alone, Trello's Connect Link reached `trello.com/1/OAuthAuthorizeToken`. The "Link session not found or expired" page that held Trello in #496 came from the probe itself: a later managed start in the same browser revoked the earlier pending link, as Composio does by design, so probe one Connect Link at a time.

The generator chooses capabilities from the tools Composio marks `important`, plus any slug a reviewer lists in `review.add`, minus any slug in `review.drop` (each with a reason). A slug in both lists fails the draft, so each tool records one decision:

- **Read lane.** The tool carries only `readOnlyHint`, and its name and description pass a write-verb lint. The lint checks the leading verb of the tool name, strong markers anywhere in the name (`DELETE`, `MARK`, `SEND`, `ARCHIVE`, and similar), and the leading verb of the description, read past a leading adverb such as "Permanently". Every irreversible verb in the next item counts. "Execute" counts in a name but not in a description, because "Executes a SOQL query" opens many read tools. A description that calls the result a temporary, public, shareable, signed, expiring, or pre-authenticated link or URL, says a URL expires, is external, is temporary, or is valid, says something expires after, in, or within a time or is valid for a number ("15" or "an") of seconds, minutes, hours, or days, or calls it short-lived, time-limited, unauthenticated, or presigned, is also a hit, because anyone holding such a link can open it, as with Figma's rendered-image URLs and OneDrive's thumbnail URLs. A lint hit excludes the tool. It is never moved to the write lane.
- **Write lane.** The tool carries `createHint` or `updateHint` and not `destructiveHint`. Some verbs make a write irreversible whatever its create or update hint says:
  - Deletes and their synonyms: `DELETE`, `REMOVE`, `ERASE`, `DESTROY`, `PURGE`, `TRASH`, `ARCHIVE`, `CANCEL`, `VOID`, `REVOKE`, `MERGE`, `TRANSFER`, `DROP`, `WIPE`, `TRUNCATE`, `DISCARD`, `TERMINATE`, `EXPIRE`, `UNLINK`, `DETACH`, `CLEAR`, and `EMPTY`.
  - One-way actions: `RESET`, `ROTATE`, `REGENERATE`, `OVERWRITE`, `SUBMIT`, `APPROVE`, `REJECT`, `DECLINE`, `FINALIZE`, `EXECUTE`, and `DEPLOY`.

  A tool whose name contains one of these verbs, including a past participle such as `CANCELLED` or `SUBMITTED`, is classed `destructive`. `CLEAR` and `EMPTY` count only as the first word of the name, because `CREATE_EMPTY_BOARD` uses them as adjectives. A description that starts with one of these verbs, after any leading adverb, also counts. The draft report lists each tool the lint made destructive. Names that touch users, roles, permissions, settings, passwords, credentials, secrets, tokens, API keys, or webhooks are `administrative`; names that touch payments, invoices, orders, or budgets are `spend_or_budget`; send, reply, comment, email, and similar names are `external_publish`. Destructive, administrative, spend, and external-publish tools are all excluded unless a reviewer adds the slug to `review.add`.
- **Withheld arguments.** A write tool's schema is the write gate, so the generator removes these arguments from write tools:
  - Arguments that change sharing, visibility, permissions, membership, publication, or who acts or follows. Their names contain words such as `permission`, `visibility`, `private`, `public`, `invite`, `member`, `role`, `organization`, `agent`, `group`, `user`, `owner`, `assignee`, `watcher`, `follower`, `subscriber`, `collaborator`, `domain`, `webhook`, or `callback`, or their descriptions mention permissions, visibility, publication, or who can do something. A description that only names the caller's OAuth grant, such as "required for application-level permissions", does not count. Company domains count because Freshdesk joins contacts to a company by email domain.
  - Arguments that set a budget, bid, or spend amount: names with `bid`, `budget`, or `spend`, such as `bid_value`, `daily_budget`, and `spend_cap`, an amount described in microcurrency or micros, such as Reddit Ads' `goal_value`, and an option whose values name spend, such as a `goal_type` of `LIFETIME_SPEND`. A CRM field that only records a figure, such as Salesforce's `BudgetedCost`, stays.
  - Arguments that can replace an existing item: a string option with a `replace` or `overwrite` value, such as a conflict behavior, and any argument named `overwrite`. If the argument's default replaces, withholding it does not help, so the tool is classed `administrative`.
  - Arguments that address a message: names that start with `to` or `from`, or contain `cc`, `bcc`, `recipient`, `attendee`, `participant`, `reply_to`, `notify`, or a word starting with `email`, such as Dynamics' `emailaddress1`. Email addresses are withheld on create tools too, because a record's email often becomes where later replies go. This bounds who a reply reaches to people already in the connected account, such as a ticket's requester and its existing CCs; it does not stop a reply to an outsider who is already a contact, for example someone who emailed support.
  - On every tool, reads included, arguments that pick who or where the call acts, such as Dropbox's `Dropbox-API-Select-User` and `Dropbox-API-Path-Root` headers, `as_user`, `as_admin`, `on_behalf_of`, `sudo`, `run_as`, `actor`, and `delegated_user`; credentials the model would type in, such as Box's download `access_token`, an `api_key`, `api_token`, `app_key`, `session_token`, `sas_token`, `jwt`, `passcode`, or `password`, or an argument whose description calls it an API key or token, or an OAuth, access, bearer, session, auth, or authentication token (pagination tokens, record keys such as `file_key`, IDs such as Cal.com's `credentialId` unless the description calls it a token, and boolean flags such as `is_passcode_required` stay); and modes or flags that make the provider mint a shareable link, such as Dropbox export's `store_and_link`, `include_download_url`, `share_link`, `direct_link`, `embed_link`, `include_preview_url`, `thumbnail_url`, or a `format` of `url` or `presigned`. A bare `url`, `urls`, `link`, or `links` value counts only on an argument that picks the output, named with `format`, `mode`, `output`, `response`, `return`, or `delivery`, or described as an output, response, or return format, mode, or type, or as how results are returned, because Semrush's `target_type` uses `url` for the kind of target it analyzes. Enum values inside `anyOf` branches and array items count. When a link mode is the default, including inside an `anyOf` branch or a nested object, or the flag defaults to `true`, leaving the argument out would still mint the link, so the tool is excluded. A required credential excludes the tool, and a read cannot keep any of these through `review.allowArguments`.
  - Arguments that copy or attach content from another record, URL, or file: any multi-word name ending in `Source`, such as `idCardSource`, `keepFromSource`, and `fileSource`, and any name starting with `file` except a file name such as `file_name`.
  - On create tools, company and product IDs, at any depth. A Freshdesk ticket's company shows the ticket to that company's contacts who can view all its tickets, and its product picks the mailbox that sends replies. On a create, no ID names the record itself, so a required company or product ID makes the tool `administrative`.
  - On update tools, optional IDs and paths that move the record to another board, workspace, folder, company, product, or parent, including an optional object that holds the ID or path, such as Box's `parent: { id }` and OneDrive's `parent_reference: { path }`, any `parent` or `parents` argument such as `new_parent` or `parent_folder`, and any `destination` or `move` argument such as `move_to`; and requester and identity fields such as `requester_id`, any name containing `phone` (`phones`, Dynamics' `telephone1`), `mobile`, usernames, logins, social IDs, and external IDs. A required container ID usually names the record being updated, so it stays; a required identity field makes the tool `administrative`.

  Each withheld argument is listed with its reason under `withheldArguments` on the capability and in the draft report. If a required argument would be withheld, the tool is classed `administrative` and excluded. A reviewer keeps a withheld argument by listing it under `review.allowArguments` for that tool and adding the tool to `review.add`; the capability is then classed `administrative`.

  A reviewer also withholds an argument that no rule catches by listing it with a reason under `review.withholdArguments` for that tool. Pipedrive's deal update loses `is_deleted` this way, and QuickBooks' customer, vendor, and item creates lose the opening balance and inventory fields that post to the books. The draft fails when a listed argument is not in the tool's input, and listing a required argument excludes the tool.

  A reviewer narrows a string enum argument to safe values by listing the values to keep and a reason under `review.allowValues` for that tool, keyed by the argument's path, such as `updates[].status`. The model can then set only those values, and a value Composio adds later stays out. Paid-ads status updates keep only `PAUSED` this way, so Agents can pause delivery but not restart it. When the argument is required, as Reddit Ads' campaign `configured_status` is, the narrowed value is the only one a new record can have. The draft fails when the path is not a string enum that offers every listed value, including when a rule withholds the argument.
- **Preconditions.** A reviewer can keep a container-bound argument and declare a precondition on it in the manifest. Before a write that sets the argument dispatches, Chickpea calls two read capabilities from the same manifest and compares one value from each; the write fails closed, without dispatching, unless both return the same non-empty value. Trello's update-card capability uses one: `idList` must name a list on the card's current board, so a card can move between lists but not to another board. The draft report lists every argument with a precondition.
- **Always excluded.** Deprecated tools, tools whose result is a file Composio stores and returns as a download URL (`returnsHostedFile` in the snapshot, from `file_downloadable` or an `s3url` property in Composio's output schema; manifest results reach the model as data, so the model would see the URL instead of an artifact), tools without a read or write hint, tools with conflicting hints, file-upload inputs, and tools whose required argument cannot be expressed in the bounded schema subset. An unsupported optional argument is withheld with the reason `unsupported schema`.

Input schemas are bounded at derivation and checked again when the Worker parses the manifest: every string has `maxLength` (at most 20,000), every array has `maxItems` (at most 100), nesting stops at depth 4, objects are strict, and an encoded input may not exceed 100,000 characters of JSON. Results larger than the capability's cap (64 KiB by default) are trimmed and returned with `truncated: true`. A write that fails after dispatch is reported as possibly completed. Connection validation runs the manifest's `validationCapability`, a read such as who-am-I, before the account is committed. When every useful read needs input, the manifest sets `validationArguments`, fixed literal values passed to that call, such as Zoom's `user_id: "me"`. The parser checks them against the capability's input schema, so an argument the schema does not accept, a wrong type, or a missing required argument fails the manifest. The model never sets them, and the managed canary uses the same arguments.

API-key toolkits such as Freshdesk use a custom Composio auth config with the `API_KEY` scheme and no credentials. **Prepare connector defaults** creates it as `Chickpea default — <toolkit> v1` and never reuses a Composio-managed config with that name. Each person enters their key and any extra field, such as the Freshdesk subdomain, on Composio's hosted Connect Link page, so Chickpea never receives the key.

### Add a toolkit

1. Snapshot its metadata. With an exported Composio catalog, run `npm run connectors:composio -- snapshot <toolkit> --from <directory>`. The directory holds `composio-details/<toolkit>.json` and `composio-tools/<toolkit>.json`. To read metadata directly, set `COMPOSIO_API_KEY` and run `npm run connectors:composio -- snapshot <toolkit> --fetch`. The command sends only GET requests and follows the tool list cursor to the last page.
2. Run `npm run connectors:composio -- draft <toolkit>`. If every read needs input, the draft fails; run it once with `--validation-arguments '{"user_id":"me"}'` (fixed values a who-am-I or list read accepts), and the manifest keeps them for later drafts. It writes the manifest and prints the review report: the read lane, the write lane, each excluded tool with its reason, each write tool the irreversibility lint made destructive, each argument with a precondition, and each withheld argument with its reason.
3. Review the manifest diff, including each capability's `withheldArguments`. Write the `description` and a `securityDescription` that says what the connector can and cannot change, choose `preset.category` and `preset.accent`, add `preset.aliases` for any other name a person would use (Google BigQuery lists `BigQuery`), and record every addition in `review.add`, every removal in `review.drop`, every withheld argument to keep in `review.allowArguments`, every argument no rule catches but the model must not set in `review.withholdArguments`, and every enum argument the model may set only to some values in `review.allowValues`. Run `draft` again after changing review decisions. Run `npm run connectors:composio -- generate` to list the manifest in the catalog, and add a logo keyed by the toolkit slug in `src/config/connector-logos.ts`.
4. Run `npm run connectors:composio -- check`. The test suite runs the same check, which fails when a lane, effect, tool, input schema, or result cap differs from what the generator derives from the pinned snapshot, or when the generated catalog modules are stale.

To move to a newer toolkit version, take a new snapshot (the command replaces the old one), run `draft`, and review the manifest diff.

## Curated Google Ads surface

Google Ads requires two layers of operator setup: a Composio OAuth auth config containing the Google Ads developer token, and a production-capability declaration in Chickpea. The developer token never appears in an authorization request, connection record, Agent schema, runtime plan, or tool argument. Create fresh auth configs after adding or changing the token; Composio documents that older configs created before its token-field change can fail because the token is no longer accepted at connection initiation.

After OAuth, Chickpea lists accessible roots, inspects whether each is a manager, discovers its direct subaccounts, and offers only client accounts in the resource picker. OAuth completion alone leaves the connection pending. An Admin must select one or more client customers; Chickpea stores a local handle and safe label while the numeric customer ID remains execution-only. Manager IDs are never valid Agent targets, and an unselected customer fails before dispatch.

| Surface | Chickpea capabilities | Composio tool |
|---|---|---|
| Selected account | `ads.customers.get` | `GOOGLEADS_SEARCH_STREAM_GAQL` |
| Campaign read | `ads.campaigns.get`, `ads.campaigns.report` | `GOOGLEADS_GET_CAMPAIGN_BY_ID`, `GOOGLEADS_SEARCH_STREAM_GAQL` |
| Ad group/ad/keyword performance | `ads.ad_groups.report`, `ads.ads.report`, `ads.keywords.report` | `GOOGLEADS_SEARCH_STREAM_GAQL` |
| Budgets | `ads.budgets.report`, create/update amount | Search stream plus `GOOGLEADS_MUTATE_CAMPAIGN_BUDGETS` |
| Budget changes | `ads.budgets.changes` | `GOOGLEADS_SEARCH_STREAM_GAQL` on `change_event` |
| Campaign lifecycle | create paused, rename, pause, enable | `GOOGLEADS_MUTATE_CAMPAIGNS` |
| Ad group lifecycle | create paused, rename, pause, enable | `GOOGLEADS_MUTATE_AD_GROUPS` |
| Keyword lifecycle | create paused, pause, enable | `GOOGLEADS_MUTATE_AD_GROUP_CRITERIA` |
| Responsive Search ads | create paused, pause, enable | `GOOGLEADS_MUTATE_AD_GROUP_ADS` |
| Promotions | `ads.promotions.report`, `ads.promotions.plan` | `GOOGLEADS_SEARCH_STREAM_GAQL` on `customer`, `campaign`, `campaign_asset`, and `asset` |
| Promotion scheduling | `ads.promotions.schedule`, `ads.promotions.unschedule` | Those reads, one `GOOGLEADS_BATCH_MUTATE`, and a readback |

The model never provides GAQL. Each report builds a fixed query from a reviewed resource, fixed identity fields, an allowlist of eight metrics, a valid date range of at most 366 days, optional enabled/paused status, one allowlisted order field, and at most 500 rows. The provider customer ID is inserted after Chickpea authorization. Free-form fields, queries, summary settings, and raw operation arrays are absent. The campaign report also accepts up to 50 exact campaign IDs and two more metrics, the Search budget and rank lost impression shares. Each row reads each requested share as `measured` (0 to 0.9), `above_90_percent` (Google's `0.9001`, or any number above 0.9 up to 1), or `not_reported` (absent, null, or any other value). The result lists requested campaigns that returned no row under `campaignsWithoutRows`: no reportable activity in the range, excluded by status, or not in the account. Campaign IDs have no leading zero.

Every new Google Ads connection gets the budget-change report, in both lanes. It names the people who changed a budget, and its description in Admin's tool list says so. A connection made before the report was a default keeps the tools it signed in with: `get_agent` lists the report in that connection's `availableTools`, and `update_connection` `addTools` adds it. The report runs one `change_event` query for `CAMPAIGN_BUDGET` and `CAMPAIGN` changes in a dated window in the account's time zone, oldest first, at most 500 rows. Google keeps 30 days of changes, and a date-only bound is midnight in the account's time zone, so a start older than 28 days before today (UTC) is moved up and the result says `lookbackLimited`, and a window that ends before then is refused. Midnight 28 UTC days back is inside 30 days for every time zone at any hour. It returns budget amount edits (a create, a removal, or an update whose changed fields include `amount_micros` or `total_amount_micros`; one event per edit, even on a shared budget) and campaign budget reassignments, each with its stable event ID, old and new values, and the user email and client Google recorded, plus the account's time zone and currency. Other budget and campaign changes, such as a rename, are counted in `leftOut`. So is a change in a form the report cannot read: `coverage.unreadable` counts those, the page is never `complete`, and its `next` carries a mark (`v1!|`) that keeps every later page of the window incomplete. An answer with no change row the report can read fails the call, unless Google says the query matched nothing: every `results` list is empty, or a stream element carries only its query details (`fieldMask`, `requestId`, `queryResourceConsumption`) and no list. That reads as no changes. A full page is incomplete and carries `coverage.next`: the last change's time and the IDs already read at that time, at most 50. The next page reads from that time and drops those IDs. A page ends before an instant with more changes than a cursor can name. When one instant holds at least `limit` changes, paging stops there: the page has no `next`, and `coverage.stalledAt` names that instant. A larger `limit`, up to 500, reads past it. Google can take a few minutes to record a change, so `recentMinutesMayBeMissing` is true when the window may reach the account's today.

Promotions are scheduled from a plan, on explicit campaign IDs; which campaigns carry which promotion stays in the customer's Agent skill. `google_ads_plan_promotions` takes up to 20 promotions, each on 1 to 50 campaigns and at most 100 across the plan, and writes nothing. It reads one snapshot: the account's time zone and currency, the named campaigns, their non-removed promotion links (at most 10,000), and the promotion assets that end on a requested end date (at most 1,000). A read that reaches its bound refuses the plan rather than guess. A promotion's identity is every field Chickpea writes: target, percent off (sent in micros, so 20 percent is `200000`) or money off in the account's currency, code, occasion, display and redemption dates, final URL, and language. Missing redemption dates read as the display dates, which Chickpea writes when the caller gives none, and the only redemption rule Google enforces is that the redemption start is not after its end. The plan reuses an identical asset, the one with the most enabled links on the named campaigns, and creates one only when a campaign needs it, because Google Ads cannot delete an asset. An asset with a field Chickpea never writes, such as a minimum order or an "up to" discount, is never reused. The plan skips each campaign that has an enabled link to an identical asset. It lists each campaign it cannot use: not in the account, removed, paused (unless `includePausedCampaigns` is set), otherwise not enabled, or holding a paused link to the promotion. On each campaign it adds to, it retires every enabled link whose promotion ended before today in the account's time zone. It never touches paused links, live, scheduled, or undated promotions, or a campaign it does not add to. Google counts only enabled links toward its limit of 20 promotions per campaign. A campaign whose enabled links after the plan (now, minus retirements, plus additions) exceed 20 blocks the plan, and the caller drops it and plans again. The plan ID is a SHA-256 over the normalized input and the snapshot facts the plan rests on, today's date among them and campaign names not.

`google_ads_schedule_promotions` takes the same promotions and the approved plan ID, then reads and plans again. With nothing left to write it answers `already_scheduled`, or `nothing_to_schedule` when a named campaign cannot take its promotion, so a rerun after success writes nothing. A different plan ID answers `plan_changed` with the fresh plan, and a blocked plan answers `blocked`; neither writes. Otherwise it sends one `GOOGLEADS_BATCH_MUTATE` with `partial_failure: false` and `response_content_type: MUTABLE_RESOURCE`: link removals, then asset creates with temporary IDs (`-1`, `-2`, and on), then link creates, at most 1,000 operations. Google applies all of it or none. A refusal reads Google's error codes, enum-like trigger, resource counts, and failing operation index from Composio's error text, and names the failing operation, such as adding promotion 2 to campaign 1001. Google's free-text message can echo the request, so it is never shown. A quota refusal is `throttled` with Google's retry delay. The tool reports `scheduled` only after a GAQL readback shows every added link enabled and every retired link gone; otherwise it answers `applied_unverified` with the mismatches. A timeout or 5xx after the batch is dispatched is ambiguous. `google_ads_unschedule_promotion` undoes a mistake: it removes one promotion asset's enabled links, from every non-removed campaign or from the campaign IDs given, in one batch with the same refusal handling, and reads back. Paused links stay, and scheduling the same promotion again restores it. `google_ads_report_promotions` reads the enabled links on non-removed campaigns, at most 5,000 rows. For each enabled campaign with links, or each named campaign, it counts enabled links against 20 by live, scheduled, undated, and ended. It lists the promotions that are live, scheduled, undated, or ended in the last 30 days, each with its campaigns, and `coverage` says when a bound cut the answer. A connection made before these tools keeps the tools it signed in with: `update_connection` `addTools` adds the report and the plan, and the two writes need a sign-in for writes.

Every create outside promotions is single-entity and paused. Rename and pause are reversible writes. Campaign, ad-group, keyword, or ad enablement is external publication. Budget create/update is `spend_or_budget`; it requires the amount in micros and the selected account's three-letter currency, and Chickpea checks that currency against structured metadata captured during resource selection rather than parsing the display label. A customer whose currency is absent cannot be selected for a spend lane, and a budget call whose currency differs from the selected account fails before dispatch. A timeout or post-dispatch provider failure after any mutation is ambiguous: do not retry until an allowlisted report or stable resource ID proves the remote state. So is a mutation Composio reports as successful whose answer carries Google's `partial_failure_error`: Composio calls a partly refused request successful, so Chickpea fails it as ambiguous and names Google's error codes.

Billing, user/access management, account creation, conversion upload, customer lists, labels, bidding-strategy/asset/targeting passthrough, remove/delete other than taking a promotion off a campaign, partial-failure bulk mutation, raw GAQL, and arbitrary API calls are absent.

The standard path uses Composio managed OAuth and asks the user only to sign in with Google. Leave both Google Ads policy variables unset for this path: Composio's managed auth configuration owns the OAuth app and developer token, while Chickpea keeps its narrower capability and account-selection controls.

Optional Google Ads policy declarations remain fail closed when supplied:

- `COMPOSIO_GOOGLE_ADS_ACCESS_LEVEL=explorer` enables both Chickpea lanes. Google's Explorer tier allows production accounts with 2,880 operations per day. Google still prohibits account creation, user management, planning, and billing methods at this tier; none of those methods are present in Chickpea's curated connector.
- `COMPOSIO_GOOGLE_ADS_ACCESS_LEVEL=basic` or `standard` also requires `COMPOSIO_GOOGLE_ADS_PERMISSIBLE_USE`. `reporting` enables only the read lane; the write lane requires `ad_management`.
- `test` remains unavailable in a production installation because it can access only Google Ads test accounts. Unknown or partially declared policy values are also reported as `provider_prerequisite_missing`.
- Google currently documents Basic as 15,000 operations per sliding 24 hours and Standard as unlimited for most services. Basic and Standard applicants must declare a permissible-use category; Standard applications for external-user tools must be ready to provide demo access and meet Required Minimum Functionality.
- These environment values are operator assertions because Composio does not expose the developer-token tier through a connected account. Verify the tier in the Google Ads API Center before setting them. They do not enable custom auth configs: compatibility overrides must still be Composio-managed and unrestricted. Do not set them for the ordinary Composio-managed path.

The `googleads` pin `20261211_00` calls Google Ads API v26. The earlier pin, `20260721_00`, called v23, which Google plans to sunset in February 2027. A toolkit snapshot names the version in its current-user endpoint (`/v26/customers:listAccessibleCustomers`), and a Google error type names it too (`google.ads.googleads.v26.errors.GoogleAdsFailure`). For each toolkit upgrade and at least monthly, check that version against Google's [sunset dates](https://developers.google.com/google-ads/api/docs/sunset-dates) and block release if it is on the next sunset path.

## Curated YouTube surface

YouTube remains pending after OAuth until an Admin selects at least one discovered channel. Agent schemas use only Chickpea-local channel handles; the selected upstream channel ID, Composio connected-account ID, and principal are injected server-side. Public search can return another channel's content, but those results never become management authority. Before every write, Chickpea rechecks target ownership where a target exists and requires the connected credential's `mine=true` channel list to contain exactly the selected channel. A credential that can act as several Brand channels is denied rather than guessing which identity will publish.

| Surface | Chickpea capabilities | Composio tool |
|---|---|---|
| Channel | identity/statistics and bounded activities | `YOUTUBE_LIST_CHANNELS`, `YOUTUBE_GET_CHANNEL_ACTIVITIES` |
| Videos | selected-channel list and details | `YOUTUBE_LIST_CHANNEL_VIDEOS`, `YOUTUBE_GET_VIDEO_DETAILS_BATCH` |
| Captions/comments | caption metadata and comment replies | `YOUTUBE_LIST_CAPTION_TRACK`, `YOUTUBE_LIST_COMMENTS` |
| Playlists | list, create/update, and add one item | Playlist list/create/update/item tools |
| Public discovery | bounded search | `YOUTUBE_SEARCH_YOU_TUBE` |
| Publication | comment/reply, bounded upload, metadata/visibility, thumbnail | Narrow YouTube write tools |

Every write is `external_publish`, including a private playlist or upload, because it changes a durable third-party account. Writes are available only on a connection with write access and act only on the selected channel. Delete, account/permission administration, subscriptions, ratings, reports, bulk moderation, arbitrary caption content, raw API calls, and passthrough provider tools are absent.

Uploads accept only a model-visible `/workspace/...` reference. Chickpea freezes that file under a trusted random name, caps it at 8 MB, checks the declared MP4, WebM, or QuickTime signature, and keeps the bytes only for the invocation. The provider receives a Composio-staged object, never the model's path. A successful upload, video/thumbnail update, playlist mutation, or comment mutation is read back by stable ID before the tool reports verified success. If dispatch times out or read-back cannot prove the resource, the result is ambiguous and must never be retried automatically.

Chickpea reserves quota atomically across the whole Composio adapter/toolkit before dispatch, not per workspace. Google’s quota calculator, last updated 2026-06-01, defines three separate defaults: 10,000 general units, 100 `search.list` calls, and 100 `videos.insert` calls per Pacific-time day; search and video insert each cost one call in their own bucket rather than the older 100/1,600 general-unit schedule. Capability estimates include ownership/actor preflights and read-back calls. A request that fails local validation before any remote call releases every reservation. A failed ownership/actor preflight or Composio staging failure keeps any conservatively consumed general-unit allowance but releases a separate search/video-insert bucket whenever the capability tool provably never dispatched, regardless of the provider failure classification. Once the capability tool runs, reservations remain conservatively consumed. Exhaustion blocks before provider execution, and expired reservation rows are removed by usage retention. Raising a configured limit makes the YouTube lane unavailable until `COMPOSIO_YOUTUBE_QUOTA_AUDIT_APPROVED=true` records that the official audit/compliance process is complete.

These local reservations cannot manufacture upstream capacity. Composio warns that its managed/default YouTube OAuth app can share YouTube quota across users, so an otherwise healthy Chickpea budget can still receive an upstream quota error. The accepted launch choice is Composio's default app to minimize integration work. Before sustained production volume, use Composio custom auth with a Chickpea Google Cloud project so quota, consent branding, scopes, and quota-increase requests are controlled by Chickpea; reconnect existing accounts after changing auth configs. Also verify Google's upload audit posture: API projects that have not passed the required audit can have uploads forced private.

## Production project setup

Use separate Composio projects for development, staging, and production. Projects isolate API keys, connected accounts, auth configs, webhooks, and project settings.

1. Create the environment's Composio project. In Composio, open **Settings → Project Settings → API Keys** and create a project key with the permissions required for connected-account linking and inspection plus direct tool execution. The ordinary project key is the lowest-effort launch choice; if a scoped key is used, keep an end-to-end canary because Composio can add or reclassify endpoint permissions.

2. For a normal self-hosted installation, sign in to Chickpea as an owner or admin and open **Settings → Connectors**. Paste the project key once. Chickpea validates it, stores it in the encrypted credential store, and creates or reuses one deterministic Composio-managed auth configuration per toolkit named `Chickpea default — <toolkit> v1`. The standard flow never asks the operator to copy auth-config IDs.

3. For deployment-owned configuration, set `COMPOSIO_API_KEY` as a secret and `CHICKPEA_COMPOSIO_CONFIGURATION_MODE=deployment` as a deployment variable. **Settings → Connectors** reports the key as deployment-managed and never displays, replaces, or disables it. An owner/admin must choose **Prepare connector defaults** once after enabling this mode or upgrading a deployment that uses lane-specific `COMPOSIO_*_AUTH_CONFIG_ID` variables. Preparation verifies those optional compatibility overrides against the active project, persists only their non-secret IDs, and creates deterministic defaults for gaps; it never moves the project key into Chickpea's stored-settings lane. Until initial preparation finishes, existing connected accounts can still execute, but new managed authorizations remain unavailable. Chickpea logs the safe environment-variable names when this one-time preparation is required. Rotating `COMPOSIO_API_KEY` is different: Chickpea detects the fingerprint change, increments the provider generation, and pauses managed execution until an owner/admin retries preparation. That retry inspects every preserved connected account with the new key, restores matching accounts under the new lineage, marks accounts from another project for reconnection, and then prepares auth-config defaults for the new generation.

4. In **Project Settings → General**, leave **OAuth user verification** set to **Not configured**. Chickpea supplies an installation-specific callback URL for every Connect Link. Composio's project-wide verifier overrides that callback and is incompatible with Chickpea's shareable, first-completion-wins setup links. Use a separate Composio project for each Chickpea installation so each installation keeps its own accounts, settings, and return URLs.

5. Set execution log storage to **Don't store data** before sending customer data. Composio still receives tool arguments and upstream responses to execute calls; this setting controls retained payload logs.

6. Customize the project's Auth Screen with the Chickpea name and logo if desired. Google consent will still identify Composio's managed OAuth app unless Chickpea later brings its own verified Google OAuth app.

7. A webhook is optional. When Chickpea has a public HTTPS host, register `https://<chickpea-host>/webhooks/composio` and store its subscription secret as `COMPOSIO_WEBHOOK_SECRET` to receive expiry events sooner. Chickpea verifies the raw-body signature and accepts only the reviewed account-expiry event. Without a webhook, the hostless path still polls authorization, validates the exact account while connecting, pins that account and Chickpea principal on every execution, and moves the account to reconnection after a definitive authorization failure.

Composio-managed defaults are intentionally a development-effort tradeoff, not provider-level least privilege. The upstream Google or HubSpot grant can be broader than Chickpea's curated Agent capability ceiling. Revisit custom auth configs or Chickpea-owned OAuth credentials when customer requirements, provider approval, branding, or scale justify the work. Scope or auth-config changes affect only new grants, so reconnect affected accounts after changing them.

## Authorization and recovery flow

The Admin UI starts one hosted Connect Link for one saved Agent, connector, and team/personal owner. Reconnect runs the same flow on an existing account and keeps its capability ceiling. An account that needs attention shows a **Reconnect** button. A ready account is reconnected from the connection's menu: **Change Notion pages** for Notion, whose definition names its provider selection, and **Reconnect** for other connectors. Chickpea derives the Composio user ID from the immutable organization or membership ID, stores a thirty-minute consume-once attempt, and keeps its browser secret in an HttpOnly, Secure, SameSite=Lax cookie. It opens the hosted sign-in in a new tab, persists only safe resume metadata in `sessionStorage`, and polls the exact request from the original Chickpea tab. Each hosted link also receives a callback URL derived from the current Chickpea installation so the provider tab returns to Chickpea's dedicated completion page. The callback does not authorize or select an account; exact-account polling remains the authority.

Each poll checks the exact pending workspace, Agent, owner, toolkit, capability ceiling, provider generation, project lineage, request ID, and server-derived principal. A pending response schedules another bounded poll. An active exact account is validated and committed with its permanent Agent binding in one local transaction. Terminal, mismatched, expired, replayed, or stale-project results fail closed. Refreshing the Chickpea tab restores the waiting state; **Cancel** revokes only an uncommitted remote request and clears the local attempt.

The Connect Link request ID is the connected-account ID. Chickpea stores it before polling and accepts completion only when Composio returns that exact account, toolkit, and server-derived principal. It does not trust account or user identifiers from browser query parameters. Reconnect preserves the existing Agent-owned Chickpea account. Every Connect Link produces a new Composio account reference, and a fresh setup creates a separate Chickpea account for it. For a connector that allows a shared sign-in (Notion), several Agents' Chickpea accounts may hold one Composio account reference; reconnecting from any of them moves all of them to the new reference. Every tool execution still pins one exact account ID.

The generic connection-creation API does not accept managed account references. Managed records can enter Chickpea only through the browser-bound, Agent-scoped Connect Link completion flow, so a member cannot import another project's, another member's, or another Agent's opaque `ca_...` identifier.

An unknown or upgraded authorization-attempt format fails closed and emits `chickpea.managed_connection.invalid_authorization_attempt_blocked` with only any validated `adapterId`, `authorizationRef`, and `accountRef`. The member receives `managed_authorization_recovery_required` instead of being told to finish an unreachable browser flow. The durable key is `connections.managed.authorization.` followed by the first 32 hexadecimal characters of `sha256(actorMembershipId)`.

After confirming the event belongs to the affected member, a Chickpea workspace owner can reconcile it from the signed-in Admin browser console:

```js
await fetch('/admin/api/connections/managed/recover', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ actorMembershipId: 'membership_...' }),
}).then(async (response) => ({ status: response.status, body: await response.json() }));
```

This owner-only operation first preserves any reference already imported by a non-revoked Chickpea connection, deletes every other distinct validated Composio account reference with `revoke_on_delete=false`, then compare-and-set deletes the exact malformed setting. A partial provider failure preserves the setting so a retry can finish; Composio 404 responses are treated as already deleted. Success logs `chickpea.managed_connection.invalid_authorization_attempt_recovered`. If the blocked event contains no validated Composio reference, the endpoint returns 409: do not delete the setting directly, because it may be the only handle to a remote account; escalate for manual inspection.

The legacy public callback endpoint has been removed. Deployments must not configure a Composio project-level callback identity verifier for Chickpea's hostless flow, because it can make dashboard-created links behave differently. Restart any authorization that was already in flight during an upgrade from the Agent's Connections tab, then run the complete link-and-poll canary.

If authorization succeeds remotely but a later local commit fails, the remote reference remains in the durable attempt so polling can retry without creating another grant. If Chickpea cannot preserve or safely commit the reference, it deletes the otherwise orphaned Composio account before consuming the attempt and logs only bounded reference metadata. A reconnect preserves the Chickpea connection ID and its sole Agent binding. Schedules paused by an expiry remain `needs_attention` until explicitly reviewed and resumed.

Chickpea deliberately calls Composio account deletion with `revoke_on_delete=false`. Google revocation is grant-wide for a user/OAuth-client pair: the launch canary connected the same personal Calendar account twice, revoked one Composio account with `revoke_on_delete=true`, and the surviving account immediately began returning Google 401 errors. Chickpea cannot reliably identify shared grants across team and personal lanes because Composio exposes no stable non-secret upstream identity for every Google toolkit. Disconnect therefore removes the exact Composio account and its stored credential without revoking the broader Google grant. A user can revoke Composio from Google Account settings when they intend to invalidate every Chickpea connection sharing that Google OAuth client.

## Agent ownership and release preflight

Every Chickpea connection belongs permanently to one Agent. A saved account cannot be attached to or moved to another Agent, including when its binding is disabled. For a connector that allows it (Notion), the accounts of several Agents may share one Composio connected account as a sign-in group. Each Agent still has its own account and binding. The accounts in a group change together: changing pages or reconnecting from any Agent moves every account to the new connected account, and Chickpea deletes the old one once. Disconnecting one Agent revokes only that Agent's account. The connected account is deleted at Composio only when the last account that uses it disconnects. For other connectors, each Agent's setup creates a separate Chickpea account and a separate Composio connected-account reference, even for the same external identity.

A Notion sign-in group grows in two ways, and neither asks Composio for a new connected account:

- **Reuse.** When the person connecting Notion to an Agent may use an existing sign-in, Admin and the Slack setup page offer it before Notion opens. Using it creates the Agent's own account and binding in the group (`ConnectionAccountService.reuseSignIn`, through `applySignInGroup.join`). The browser names only the source connection; Chickpea never accepts a connected-account reference from it. Chickpea refuses the reuse unless all of these hold:
  - The person may edit the target Agent and create connections of the source's owner kind.
  - The new account's owner kind, owner member and Composio principal come from the person and equal the group's. Only the owner reuses a personal sign-in. Owners and Admins reuse a team sign-in; Members cannot.
  - Every account in the group is ready and in the same workspace, and the access asked for fits the lane the credential was issued on (`signIn.accessLane`).
  - The sign-in records who signed it (`signIn.signedBy`). A sign-in saved before Chickpea recorded that is not offered; reconnecting it records the signer.
  - The target Agent has no Notion connection of that owner kind yet.
  - The sign-in's Notion account does not also back a connection of the other owner kind (the personal and team rule).
  - A live validation of the source succeeds.

  The new account copies every shared field, provider generation and lineage included.
- **Fold.** When a new Notion sign-in names the same Notion person as a ready group with the same owner kind, owner member and principal, and the new credential's lane covers what the group needs, the new Agent joins that group. The whole group moves to the new connected account in one write, and the old one is deleted. A person Notion did not name (`member:` fallback) never folds.

Every Agent defaults to all pages its sign-in shares. "Choose pages for this Agent" in Admin limits one Agent to some of them. The choice lives on that Agent's binding and never narrows another Agent. Only its owner sees or chooses a personal connection's pages; Owners and Admins do so for team connections. Pages travel to the browser by handle, never by Notion ID. Owners and Admins see which other Agents use a sign-in; Members never see other Agents' names.

Google Sheets, Docs, Slides and Drive connections also default to all files the account can open. "Choose files for this Agent" in Admin limits one Agent to chosen files, found by name with the connector's own search or pasted as a link (Slides takes links only, because its toolkit has no search tool). Chickpea asks Google about every added link with the account's own sign-in and refuses the save if the account cannot open one. Files travel to the browser by their Google link only. Opening the picker checks again at most ten files that are marked unavailable or were not checked for a day, oldest check first. It marks a file unavailable only when Google answers 404, trashed, or a 403 that refuses the file; a 403 for a rate limit, a quota or a missing scope marks nothing. Search sends what was typed in a POST body, so file names and links stay out of request URLs. A file choice the store cannot read is refused, never read as all files. The same owner rule as Notion pages applies.

Both Admin and the Slack setup door record in the authorization attempt the lane a credential was issued on. If the group needs write by the time a read sign-in completes, Chickpea refuses the sign-in and deletes its connected account instead of moving the group onto it.

Before deploying the unique binding index, run these read-only checks against the configuration database. Any row from the first query stops the release; do not choose an owner or repair it automatically. Review the second result as inert legacy inventory before proceeding.

```sql
SELECT
  connection_account_id,
  COUNT(*) AS binding_count,
  GROUP_CONCAT(agent_id, ',') AS agent_ids
FROM config_agent_connection_bindings
GROUP BY connection_account_id
HAVING COUNT(*) > 1;

SELECT
  a.id,
  a.workspace_id,
  a.provider_id,
  a.owner_kind,
  a.lifecycle
FROM config_connection_accounts AS a
LEFT JOIN config_agent_connection_bindings AS b
  ON b.connection_account_id = a.id
WHERE a.lifecycle <> 'revoked'
  AND b.connection_account_id IS NULL
ORDER BY a.workspace_id, a.id;
```

Save baseline counts for non-revoked accounts, bindings, non-revoked unbound accounts, and distinct managed remote references. After deployment, monitor unique-binding conflicts, exact-binding authorization failures, managed remote-reference collisions, and failed cleanup reconciliation. A code rollback must leave `config_agent_connection_bindings_account_uidx` in place: older code is safe only while the database continues to reject cross-Agent reuse.

For the release canary, use two disposable Agents and one controlled external identity. For a connector without shared sign-ins, complete two fresh authorizations and record two Chickpea account IDs plus two distinct Composio account refs. Prove each Agent invokes only its exact account. Disconnect Agent A and prove Agent B still invokes its own account and retains its schedules. Then confirm signed-in Admin and management inspection never show Agent A's account under Agent B.

For Notion, connect Agent A, then add Agent B by reusing A's sign-in, and record two Chickpea account IDs that share one Composio account ref. Limit Agent B to one page and prove B cannot read a page outside it while A still can. Disconnect Agent A and prove Agent B keeps working on the same ref; the ref is deleted only when B disconnects too. A Member who edits Agent B must not see Agent A's name on it.

Keep `revoke_on_delete=false`: two separate Composio accounts can still depend on one upstream OAuth grant, and grant-wide provider revocation can break the surviving Agent.

## Versioned execution

Chickpea uses `tools.execute()` instead of a Composio Session for production connector calls. Composio recommends Sessions for agent-selected tools, but Chickpea programmatically translates and normalizes each provider response. Direct execution is the documented path that requires and accepts a dated toolkit version on every call, which keeps those schemas stable. The adapter also fixes the Composio user ID, connected-account ID, and raw tool slug server-side; the model cannot choose them.

Current pins live in `src/connections/providers/composio/versions.ts`:

| Toolkit | Version |
|---|---|
| Gmail | `20260817_00` |
| Google Calendar | `20260812_00` |
| Google Drive | `20260815_00` |
| Google Sheets | `20260813_00` |
| Google Docs | `20260818_00` |
| Google Slides | `20260819_00` |
| Notion | `20260819_00` |
| Google Search Console | `20260806_00` |
| Google Analytics | `20260721_00` |
| HubSpot | `20260817_00` |
| Gong | `20260721_00` |
| Google Ads | `20261211_00` |
| YouTube | `20260721_00` |

Never use `latest` or `dangerouslySkipVersionCheck` in the production adapter. Upgrade one toolkit at a time:

1. Review the toolkit changelog and the dated schemas in Composio's dashboard/docs.
2. Update the version constant, provider mapping fixtures, and normalized result fixtures together.
3. Run typecheck, provider contract tests, managed runtime tests, and workerd import/execution tests.
4. Run the connector's read canary in staging. For a write connector, run one deliberately configured representative write canary and verify the remote state exactly once.
5. Inspect `/admin/api/usage/connectors` for the canary's version, outcome, call amplification, latency, rate-limit headroom, and price version.
6. Deploy only after the canary and independent review are clean. Roll back by restoring the previous mapping/version pair and rerunning its canary.

## Connector usage and cost report

Connector measurements are separate from LLM token measurements. Every attempted managed capability produces one terminal record, including local policy denial, invalid grant, provider outage, throttling, ambiguous write, or success. Stored fields are bounded metadata; arguments, results, tokens, provider account references, resource labels, and OAuth principals are excluded. Interactive calls correlate to their Work operation and execution. Scheduled calls correlate to the durable routine usage operation.

Each call that reaches the Composio adapter also logs one content-free line. A success logs `chickpea.managed_connection.execute`. A failure logs `chickpea.managed_connection.execute_failed` with `outcome` (the report's outcome token, or `failed` for an unexpected error), `dispatched` when known, `httpStatus` for a failed Composio request, and `providerStatus` when Composio's failed result names the connected service's status. Both lines carry `adapterId`, `toolkit`, `capability`, and `providerLogId` when Composio returned one. Neither carries error text, arguments, or results. When Composio reports a call unsuccessful, the model receives Composio's own error text, so it can correct the request instead of retrying it unchanged. Only what reads as language reaches it, through an allowlist rather than a scrubber. One layer of JSON string escapes is decoded, and the Composio key and the shared credential signatures are removed. Then the value of each secret label is removed whole, even when it reads as words. A label is a name before `:` or `=`. It names a secret when any of its parts, split at `_`, `.`, `-` or a change of case, is a word such as `password`, `secret`, `token`, `key`, `session` or `cookie`, or when the name ends in one (`clientsecret`, `PHPSESSID`). The auth schemes `Bearer` and `Basic` name the credential after them. A quoted value ends at its closing quote, an object or array at its matching bracket, and any other value at the end of its line, folded lines included, or at a `,`, `;` or `&` outside quotes. A value with no end takes the rest of the text. The text then splits on whitespace, with compact JSON spaced first so that its keys and values split apart. A chunk stays only when, inside its edge punctuation, it is a word of up to 20 letters in a word's case (any script, camelCase or an acronym), a number of up to four digits, or an identifier: words joined by `_`, `.` or `-`, up to 64 characters and two digits, such as `hs_lead_status`, `body.parent.page_id` or `INVALID_ARGUMENT`. Every other chunk, such as a URL, a `key=value` pair, an email address, a long number, a removed value or a generated key, becomes one `[…]` with its neighbours. The model reads at most 1,000 characters, cut between chunks, of the first 16,384. A credential that reads as words and has no secret label still reaches the model: a plain word, a passphrase, or a random key of 20 or fewer characters with no digit that happens to read as a word.

Authenticated Admins can query a bounded report:

```text
GET /admin/api/usage/connectors?from=<unix-ms>&to=<unix-ms>
GET /admin/api/usage/connectors?from=<unix-ms>&to=<unix-ms>&workspace=T...&agent=agent_...&toolkit=gmail
```

The report groups by workspace, Agent, toolkit, Chickpea capability, and outcome. It includes logical attempts, distinct connection accounts observed in the requested window, remote/provider tool-call counts, total sanitized result bytes, estimated variable cost, average latency, minimum reported rate-limit headroom, and maximum `Retry-After`. Raw connector attempts are retained for 90 days. Every response includes `retainedFrom` and `isComplete`; clients must treat `isComplete: false` as a truncated report rather than a zero-usage period. It covers Agent capability invocations only. Admin-time authorization, account validation, resource discovery and selection, reconnect, revocation, and webhook handling are excluded even when those paths call billed Composio tools. The distinct-account figure and estimated cost are therefore usage-window diagnostics, not a replacement for reconciling Composio's Connected Accounts inventory, operation logs, or invoice.

The immutable `composio-2026-08-15` price version records the current public list-price structure. A managed direct call is estimated at $0.0006 before free allowances, monthly credits, shared-connection charges, negotiated discounts, or optional add-ons. Managed connected accounts above their allowance, triggers, ZDR, white-labeling, and own-app rates remain separate price components. Chickpea never combines this estimate with model token cost. Update pricing by adding a new effective-dated version; do not rewrite historical measurements.

Composio rate limits are organization-wide, use a fixed one-minute window, and cover tool execution plus other authenticated API calls. Record `X-RateLimit-Remaining` when available. On 429, honor `Retry-After`; do not probe the account or blindly retry a write whose outcome may be ambiguous.

## Local and staged verification

The generic live verifier creates an in-memory Chickpea Agent, account, binding, and usage store, then runs one catalog capability through the production adapter. It defaults to the read-only Gmail profile canary and prints only result keys/size plus safe provider and measurement metadata. A scoped key must cover exact connected-account inspection and the selected direct tool execution; verify the complete hosted-link and polling flow separately before relying on a narrowed production key:

```bash
read -s COMPOSIO_API_KEY
export COMPOSIO_API_KEY
export COMPOSIO_USER_ID='your-stable-chickpea-user-id'
export COMPOSIO_CONNECTED_ACCOUNT_ID='ca_...'
npm run verify:composio:live
```

Select another catalog connector/capability with `COMPOSIO_CONNECTOR`, `COMPOSIO_ACCESS_LANE`, `COMPOSIO_CAPABILITY`, and `COMPOSIO_ARGUMENTS_JSON`. Resource-scoped connectors accept the same durable shape through `COMPOSIO_RESOURCE_CONSTRAINTS_JSON`. Any capability whose effect is not `read` fails before provider dispatch unless `COMPOSIO_ALLOW_WRITE_CANARY=1` is also set. Review the arguments and remote target first; the verifier emits a data-modifying warning before dispatch.

Canonical productivity canaries use the same command and an account connected to that exact toolkit:

```bash
# Safe search reads need no resource ID.
COMPOSIO_CONNECTOR=google-sheets COMPOSIO_CAPABILITY=sheets.spreadsheets.search \
  COMPOSIO_ARGUMENTS_JSON='{"query":"Chickpea canary","maxResults":5}' \
  npm run verify:composio:live

COMPOSIO_CONNECTOR=google-docs COMPOSIO_CAPABILITY=docs.documents.search \
  COMPOSIO_ARGUMENTS_JSON='{"query":"Chickpea canary","maxResults":5}' \
  npm run verify:composio:live

# Supply a disposable presentation ID for the Slides read canary.
COMPOSIO_CONNECTOR=google-slides COMPOSIO_CAPABILITY=slides.presentations.get \
  COMPOSIO_ARGUMENTS_JSON='{"presentationId":"<disposable-presentation-id>"}' \
  npm run verify:composio:live

# The Notion account must have been authorized against only a disposable test page.
COMPOSIO_CONNECTOR=notion COMPOSIO_CAPABILITY=notion.content.search \
  COMPOSIO_ARGUMENTS_JSON='{"query":"Chickpea Notion canary","pageSize":10}' \
  npm run verify:composio:live
```

Search Console and Analytics canaries use the same verifier. Set `COMPOSIO_RESOURCE_CONSTRAINTS_JSON` to a staging copy of the exact saved resource constraints, then pass only its local `siteHandle` or `propertyHandle` in `COMPOSIO_ARGUMENTS_JSON`. Use a seven-day range and at most ten rows. Never pass the upstream site URL or property ID as a model argument.

For a representative write, set `COMPOSIO_ACCESS_LANE=write`, choose one create/update capability, provide a disposable target in `COMPOSIO_ARGUMENTS_JSON`, and set `COMPOSIO_ALLOW_WRITE_CANARY=1`. Verify the remote artifact before cleanup; do not retry an ambiguous write.

Before making managed Notion the recommended path in an environment, run the complete least-privilege acceptance with two disposable sibling pages or databases:

1. Connect managed Notion from Chickpea and select only sibling A in Notion's picker.
2. Through the Agent tools, search/read sibling A, create one child page under A, and read it back.
3. Prove sibling B is absent from search and a direct read of B is denied. The tool must not widen the grant or retry with another account.
4. Reconnect the exact managed account, select only sibling B, and prove B is readable while A is no longer readable.
5. Disconnect that exact managed account and verify only its owning Agent's connection and dependent schedules are affected. Do not grant-wide revoke the provider credential during this check.

Record the account labels, provider log IDs, toolkit version, and pass/fail outcomes without retaining page content or provider object IDs. Treat a failed boundary check as a Notion launch blocker rather than bypassing the managed authorization boundary.

Before enabling Search Console or Analytics for customers, repeat each read canary with one selected and one accessible-but-unselected resource. The selected handle must work and the unselected handle must fail before a provider call. Exercise multi-page resource discovery, then revoke provider access to the selected site/property and verify the next call fails closed and the connection requires attention. Confirm the runtime plan still exposes no Search Console mutation or Analytics administration/event-ingestion capability.

Before enabling HubSpot for customers, connect a disposable portal and record the unverified-app warning shown during managed OAuth. Verify the returned portal identity, search a disposable contact/company/deal, page the results, and read back only requested common properties. On a connection with write access, create and update one disposable note/task or CRM record, then verify the stable ID before any retry. Attempt an unreviewed property, another portal selector, a write tool on a read-only connection (`COMPOSIO_ACCESS_LANE=read`), and an excluded delete/workflow/privacy/bulk/trigger capability; each must fail before dispatch or be absent. Inspect connector usage for one provider call per operation and no CRM content in telemetry.

Before enabling Gong for customers, connect a disposable company, exercise multi-page workspace discovery, and select one workspace. Prove an unknown or accessible-but-unselected local handle fails before dispatch. List a short call window, fetch one call, and page a bounded transcript containing instruction-like text; the text must remain ordinary tool data. Confirm transcript content is absent from logs and connector usage while `totalResultBytes` increases. Exercise the company-wide reads separately and verify the Admin-facing scope warning is acceptable for that workspace. Attempt a Gong write, raw API call, permission change, and data-erasure operation; each must be absent.

Before enabling Google Ads, verify Basic/Standard access and reporting/ad-management permissible use in the API Center, then set the two readiness declarations. Connect a manager with one disposable client account and prove the manager and another accessible-but-unselected client cannot be used as action targets. Run every report family over seven days and at most ten rows. On a connection with write access, create a disposable budget and paused Search campaign/ad group/keyword/responsive Search ad, read each stable ID, and enable only the deliberately safe test entity. Send one budget call whose currency differs from the selected account and prove it fails before dispatch, then pause the enabled entity and read back state. Simulate a timeout after dispatch and prove the action is reported ambiguous without retry. Inspect Cloud API metrics for the underlying Google Ads API version and the connector report for call amplification, throttling, and no query/result content. Do not run this canary against a production-spend account.

Before enabling YouTube, connect a disposable channel, select it through Chickpea, and prove a second accessible-but-unselected channel cannot be a management target. Exercise channel/video/playlist reads and one public search whose results belong to another channel; no write tool may accept that result as authority. On a connection with write access, upload a tiny private or unlisted disposable video from `/workspace`, verify the returned ID through the automatic read-back, update metadata, create a private playlist, add the video, post only a deliberately disposable comment if appropriate, and inspect the connector report for the expected quota reservations and call amplification. Run path-escape, wrong-signature, oversize, Brand-channel ambiguity, near-exhausted quota, and simulated post-dispatch timeout cases; each must fail closed or return ambiguous without a retry. Record cleanup instructions and delete provider artifacts only through a separately approved action. Verify current Google Cloud quota/audit status and expect managed-app shared-quota errors even when Chickpea's local budget has headroom.

For local webhook testing, use Composio's signed forwarder against the real handler:

```bash
composio dev triggers listen --forward "http://localhost:8787/webhooks/composio"
```

Before enabling a customer workspace, prove in staging:

- read-only and read/write consent for every enabled Google service;
- personal and team ownership, including two Google accounts for one member;
- wrong-user polling rejection, stale-project rejection, and completion replay rejection;
- expired-account webhook, fail-closed tool calls, reconnect-in-place, and schedule review;
- exact remote-account deletion, duplicate-account survivor behavior, provider outage behavior, result redaction, and the absence of write tools on read-only connections;
- p50/p95 connector latency, Composio operation volume, rate-limit headroom, and hosted cost from the connector usage report.

## Operational limits

- The adapter exposes only reviewed Chickpea capabilities. Do not turn the full Composio catalog into an unreviewed model tool catalog.
- The exact `@composio/core` SDK and every parsed toolkit version are pinned. Contract tests and a staged canary are required before upgrading either or widening capabilities.
- Direct `tools.execute()` adds Composio's direct-execution unit price after its allowance. Chickpea accepts that charge so programmatically parsed schemas stay pinned and exact-account execution remains explicit.
- Composio allocates a connected account before returning its ID, so an isolate loss in that narrow response-before-persistence window can leave an account that Chickpea never learned about. Reconcile the Composio project's Connected Accounts inventory at least monthly and after any authorization outage: filter to Chickpea principals (`chickpea:` user IDs), compare every `ca_...` ID with non-revoked Chickpea managed accounts and unresolved authorization events, wait at least forty minutes after creation, and delete only IDs absent from both sets with `revoke_on_delete=false`. Never use grant-wide revocation for this cleanup.
- Keep the active Composio project configuration available until every managed account is disconnected. Chickpea intentionally refuses a local-only disconnect when the project key is absent because it cannot delete the remote Composio account.
- A person's Disconnect (Admin, the management MCP or Slack) that fails before Chickpea asks Composio to delete the account leaves the account and its schedules as they were. That covers a missing or unconfigured provider, which returns the actionable restore-credentials error, and a dependent-schedule conflict.
- Once the deletion request was sent, any failure leaves the account fail-closed in `needs_attention` with dependent schedules paused, so Disconnect still stops the Agent at once while Composio is down. This covers a refusal, a timeout and an unreadable reply, because Composio may have deleted the account before it failed. The person is told the Agent no longer uses the connection but its sign-in was not removed yet, and that disconnecting again finishes it. Admin answers `502 removal_incomplete`, management calls fail with `removal_incomplete` (5.0: `temporarily_unavailable`), and the Slack receipt says it in words. A retry against an account Composio already deleted gets 404, which counts as deleted.
- Every other revoke stays fail-closed whatever the failure: a host's revocation of an installation's access, an Agent deletion, and the cleanups setup makes when a sign-in it created must not be kept.
- The Worker artifact carries the Composio SDK cost even when the adapter is dormant. Keep it within the provider-adapter size budget.
- Native Google records are a migration fallback only. Do not bulk-delete them until every affected account has been reconnected through Composio and scheduled work has been checked.
- A native Google account spanning several services is withheld from all of them when any managed connector duplicates one service and the request does not identify a unique account. Migrate Gmail, Calendar, and Drive together when practical; otherwise give the native account a distinctive label that users can name during the transition.

References: [authentication and stable user IDs](https://docs.composio.dev/docs/authentication), [Connect Link SDK](https://docs.composio.dev/reference/sdk-reference/typescript/connected-accounts), [connected accounts and callback identity verification](https://docs.composio.dev/reference/v3/api-reference/connected-accounts), [deferred auth completion](https://docs.composio.dev/reference/api-reference/connected-accounts/postConnectedAccountsCompleteAuth), [receiving and verifying webhooks](https://docs.composio.dev/docs/setting-up-triggers/subscribing-to-events), [scoped project keys](https://docs.composio.dev/reference/authenticating-to-composio/project-api-key-permissions), [toolkit versioning](https://docs.composio.dev/docs/tools-direct/toolkit-versioning), [rate limits](https://docs.composio.dev/reference/v3/rate-limits), [pricing](https://composio.dev/pricing), [Gmail](https://docs.composio.dev/toolkits/gmail), [Google Calendar](https://docs.composio.dev/toolkits/googlecalendar), [Google Drive](https://docs.composio.dev/toolkits/googledrive), [Google Sheets](https://docs.composio.dev/toolkits/googlesheets), [Google Docs](https://docs.composio.dev/toolkits/googledocs), [Google Slides](https://docs.composio.dev/toolkits/googleslides), [Google Search Console](https://docs.composio.dev/toolkits/google_search_console), [Google Analytics](https://docs.composio.dev/toolkits/google_analytics), [HubSpot](https://docs.composio.dev/toolkits/hubspot), [HubSpot OAuth v1 deprecation](https://developers.hubspot.com/changelog/v1-oauth-api-deprecation), [HubSpot v4 end of support](https://developers.hubspot.com/changelog/deprecating-support-for-hubspot-v4-apis), [Gong](https://docs.composio.dev/toolkits/gong), [Google Ads](https://docs.composio.dev/toolkits/googleads), [Google Ads access levels and permissible use](https://developers.google.com/google-ads/api/docs/api-policy/access-levels), [Google Ads API sunsets](https://developers.google.com/google-ads/api/docs/sunset-dates), [YouTube](https://docs.composio.dev/toolkits/youtube), [YouTube quota costs](https://developers.google.com/youtube/v3/determine_quota_cost), [YouTube quota and compliance audits](https://developers.google.com/youtube/v3/guides/quota_and_compliance_audits), [Notion](https://docs.composio.dev/toolkits/notion), and [Notion OAuth authorization](https://developers.notion.com/guides/get-started/authorization).

### Authorization while a request is waiting

Managed invocations keep the admitted account, provider identity, capability and
resource policy. Chickpea rechecks current actor and binding eligibility after
quota reservation and before Composio preflight calls, file staging requests,
file uploads and capability dispatch, including session-based execution.
Changed resource constraints require a fresh invocation; an in-flight request
never adopts additional resources or a replacement account. A local denial
reports definite non-dispatch, counts completed preflight requests and releases
only unused quota under the existing quota policy.

These checks stop revocations observed before dispatch. They cannot atomically
cancel a remote request already sent. Post-write verification continues against
the admitted account so a completed write is not reported as a local denial.
