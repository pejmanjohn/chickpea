# Sign in with Slack admits by membership

A hosted customer's Owner promoted a Member to Admin. The Member had only
used Chickpea from Slack and had never opened Admin. When they then used Sign
in with Slack, Slack verified them, and Chickpea answered "That Slack account
cannot access Chickpea". This note changes the rule Chickpea admits by. Risk
class of the implementation: T3, an authentication boundary.

## Admission depended on the order of events

`admitMemberLogin` in `src/identity/store.ts` admitted an active membership
in only two shapes:

- it has an `active` auth operation, from an earlier sign-in; or
- its role is `member` and its Slack binding has no Better Auth identity yet.

Everyone else got `auth_operation_unavailable`, which the hosted and the
standalone sign-in both show as `user_mismatch`. So the same Admin could sign
in or not depending on whether the promotion came before or after their first
sign-in. The rule dates from the first Core version, and no test covered the
order. The same rule, and a missing expiry on standalone, refused three more
cases:

- an Owner promoted before their first sign-in, including the Owner an
  operator assigns under hosted runbook R17;
- a member who signed in, was removed, and was restored to active: removal
  tombstones their operation, and their binding already holds a Better Auth
  identity;
- on standalone, a person whose earlier sign-in stopped after admission: the
  unfinished operation blocked every later one, since standalone never runs
  the hosted retention sweep.

The opposite gap also existed. A sole Owner whom Slack deactivated keeps
`status = 'active'` with a suspended access overlay. Admission ignored the
overlay and issued a session that resolved to no principal.

## The rule

Sign in with Slack admits the person Slack verified as the exact team and
user of an active, unsuspended membership of this installation, whatever its
role and history. A login operation records that proof and the Better Auth
identity it is tied to. Role and status are read from the membership on every
request (`src/auth/better-auth-principal.ts`), as before.

## Changes

- `admitLogin` (was `admitMemberLogin`) refuses a membership that is not
  active or has a suspended overlay. It reuses an active operation as before.
  Otherwise it expires the person's unfinished login operations and creates a
  `login` operation stamped with the membership's current role. Moving the
  expiry here gives standalone the behavior the hosted path already had.
- `bindLoginBrowserIdentity` drops the `member`-only check and applies the
  same access check. An empty binding is written as before. A binding that
  already holds Better Auth IDs must equal the reconciled IDs exactly, and is
  not written; anything else is `external_identity_conflict`.
- `bindableLoginOperation` and the standalone `completeLoginAdmission` stop
  requiring `chickpeaRole === 'member'`. The standalone check now requires
  `kind === 'login'`.
- Cloud's Sign in with Slack callback needs only the Core pin. Cloud has two
  more `signInSlackMember` callers that pass a proof Slack did not sign, so
  they inherit the wider rule; see the next section.

## Security

People who sign in with Slack and are newly admitted are active roster
entries that an Owner or the operator rule created, verified by Slack for
the exact team and user, with the bot's `users.info` eligibility check
unchanged. The operation's role is read only to check it is a valid role
(`src/auth/admission-operation.ts`), so stamping `admin` or `owner` grants
nothing by itself. Removal still tombstones active operations and ends
sessions. A removed or suspended person is refused at admission, at binding
and on every request. Issuance checks only the operation, so it refuses a
removed person, whose operation is tombstoned, but not a suspended one. That
person's session resolves to no principal, as on `main`. The equality check
keeps a restored person on the browser identity they already had; the
binding's Better Auth columns are also unique. One sign-in at a time can be
live per person: the newer one expires the older, whose binding then fails.

A suspension between binding and session issuance still leaves a session that
works again after reactivation. That exists today and is out of scope.

Cloud's two callers without Slack proof start first sign-ins too:

- The operator support entry. On `main` it could not enter as an Owner who
  had never signed in. Cloud's runbook makes "an Owner who has signed in to
  Admin before" the grant's policy, so Cloud checks that explicitly with the
  pin instead of relying on Core's old rule.
- The app-directory review sign-in. Its configured member could already sign
  in first and then be promoted; now the promotion can come first. Cloud's
  runbook text changes with the pin.

## Stored data and mixed versions

No migration, no storage contract entry and no RPC type changes. The
`chickpea_role` CHECK already allows all three roles, and old login rows are
`member` and read the same. The meaning changes under an unchanged type:

- A new Worker with a still-held old identity store refuses as today until
  the store reloads, at most about five minutes.
- An old Worker with a new store works on hosted. Standalone's old
  `completeLoginAdmission` answers `invalid_state` once for a new non-Member
  operation, and the retry replaces it.

## Left out

- A restored first Owner repeating the install callback, and invitations for
  people who already hold an active membership.
- The install callback for a Slack-deactivated sole Owner. `activateInstallerOwner`
  checks status and not the overlay, so it can still issue a session that
  resolves to no principal.
- An invitation for a member who was removed before they ever signed in. It
  answers `invitation_unavailable`, as on `main`, because the invitation path
  requires the binding to hold the reconciled IDs. The Owner can restore and
  then promote instead.
- Copying the binding's Better Auth user ID onto the operation so reconcile
  can pass `expectedUserId`. Without it, a binding whose Better Auth account
  row was lost out of band is refused only after reconcile creates a new
  Better Auth user, and the refusal is thrown rather than shown as a refused
  sign-in. No product path deletes that row: removal ends sessions and grants
  only.
- A retention sweep for standalone, new UI, and new copy.

## Review

Fable 5.2 and Gemini 4 Neon each designed the fix from the same brief,
without seeing the other. Both chose this rule, the same four call sites,
the overlay check and the restore case. Gemini also proposed expiring
unfinished sign-ins on removal and stamping the live role at activation.
Neither changes who is admitted, since binding rechecks status and sessions
read the live role, so both are left out.
