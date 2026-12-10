# Who may DM an Agent in no Channel

A user Agent that has no Slack Channel answers DMs from its creator only. An
Owner or Admin who wants to try a teammate's new Agent has to add it to a
Channel first, which also opens it to people it is not ready for. This note
adds a per-Agent setting that its creator controls. With the setting, the
workspace's Owners and Admins can DM the Agent too. Risk class of the
implementation: T3 (a stored Agent field that an access decision reads).

## The rule

`unplacedDmAccess` on a user Agent is `creator_only` or `creator_and_admins`.
It applies only while the Agent has no active Channel grant. After the Agent
joins a Channel, its placement decides who may DM it, as before.

| Asker | `creator_only` | `creator_and_admins` |
| --- | --- | --- |
| Creator, full member | allowed | allowed |
| Owner or Admin, full member | denied | allowed |
| Member | denied | denied |
| Guest, Slack Connect, or no membership | denied | denied |

Group DMs do not change. An Agent answers in a group DM only when every
workspace member may use it, so it never answers in a group DM while it is in
no Channel.

## Defaults

- A stored Agent without the field reads as `creator_only`. Existing Agents
  keep the access their creators were told about, and creator-less fixture
  Agents stay unreachable.
- A new Agent created by a member in Admin or through the management tools
  starts at `creator_and_admins`.

## Who may change it

Only the Agent's creator may change the setting. An Owner or Admin can edit
everything else about an Agent, but they cannot change this setting. If they
could, it would protect nothing from them. An Agent without a creator keeps
its stored value.

## Storage

The field is a nullable `config_agents.unplaced_dm_access` column added with
`addColumnIfMissing`, and the storage contract version for `config_agents` goes
up. Code before this change does not know the column. An older build that
serves during a deploy leaves the stored value as it is when it saves an
Agent. An Agent that an older build creates during that time reads as
`creator_only`. That outcome fails closed, and the creator can turn the
setting on.

## Where the rule is read

`resolvePrivateAgentAccess`, `resolveTurnAgentAccess`, and
`listPrivatelyUsableAgents` share one evaluation. That evaluation now reads the
asker's workspace role along with their membership. Each caller passes the role
it already holds: Slack turns and App Home, management tools, and scheduled
DMs. `check_agent` uses the same rule when it says whether a person can DM the
Agent.

## What Owners and Admins gain

They gain nothing that their role does not already give them in Admin. They
can already read and edit the Agent's instructions and memory, and they can
add the Agent to a public Channel. Personal connections stay with their owners.
An Admin who DMs the Agent uses team connections and their own personal
accounts, never the creator's.

## Out of scope

- Changing the setting from the management tools (`update_agent`). Admin is
  the only place to change it for now.
- Any change to DM access after the Agent joins a Channel.
