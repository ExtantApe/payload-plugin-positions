# Changelog

## Unreleased

- **A holder can see and answer several pending grants at once.** New `pendingOf(payload, user, { req, at })` lists a person's pending grants that can still be accepted. New `answerGrants(payload, user, { accept, decline }, { req })` accepts and declines them in one transaction, using the same update as a single accept or decline, so the veto, audit hooks and history are unchanged. One refusal undoes them all. It can join the caller's transaction, and rolls that back when it refuses. At most 100 ids a call (`MAX_ANSWERS`). It needs a transaction even with `allowWithoutTransactions`. No upgrade steps.

Tested: the full suite against a real Payload with an in-memory MongoDB (146 tests), the typecheck and the build. Fifteen new tests cover another person's grant, a missing user, vetoes and failures part way, joining and rolling back a caller's transaction, a revoke before and during an answer, and the input bounds. Not tested: SQL adapters, more than one server process, a host app.

## 0.2.2 (2026-11-28)

**Upgrade change: grants can’t be duplicated.** Every duplicate is now refused, for everyone, server code with `overrideAccess` included. To give someone a position, make a new grant.

- If your server code duplicates grants with `payload.duplicate` or `payload.create` with `duplicateFromID`, change it to a plain `payload.create` with the fields you want.
- The grants collection has `disableDuplicate: true`, so the admin has no Duplicate action, and Payload doesn’t offer the REST duplicate route or the GraphQL `duplicatePositionGrant` mutation. If other config turns the setting back on, the plugin still refuses.
- `payload.create` with `duplicateFromID` gets a 403, “Grants can’t be duplicated. Make a new grant instead.” `payload.duplicate` gets Payload’s own 400, “cannot be duplicated”. The source is never looked up, so the answer is the same for any id.
- Payload 3.92 ignores `duplicateFromID` in the query of a REST create, so that stays an ordinary create from the body sent.

Tested: the full suite against a real Payload with an in-memory MongoDB (131 tests). Thirteen tests cover each duplicate path with and without `overrideAccess`, with real, unknown and badly formed ids, later host config and hooks, start-up skipped, and ordinary creates; eleven fail without the change. Not tested: SQL adapters, the admin in a browser, a live site.

**Upgrade change.** An update to a grant now has to fall inside what that person may read, as well as what `canRevoke` allows. Before, `canRevoke` alone decided, and the updated grant came back in full. Who is refused now that wasn't before:

- With no `canRead`, a person `canRevoke` allows but `canGrant` doesn't (when asked with no grant data) reads only their own grants, so they can now change only their own. Give them a `canRead` that returns `true` or a `where` covering the grants they look after.
- With a `canRead` that returns a `where`, a person can change only the grants that `where` matches. A `canRead` that returns `false` or throws stops every update by that person.
- A host that replaces or wraps the grants collection's `read` access gets the same: the rule as it stands at run time limits updates too. A throw or any answer but `true` or a real `where` is a no.
- A holder accepting or declining their own pending grant is still allowed, as long as they can read it (they can by default).

A refused update gets a 403 with no grant data, and leaves the row, `updatedAt` and the history as they were. This applies over REST, GraphQL and the Local API with `overrideAccess: false`. Server code with `overrideAccess` and the expiry sweep are unchanged.

Tested: the full suite against a real Payload with an in-memory MongoDB (118 tests). New tests cover REST PATCH by id and by `where`, duplicate, the Local API and GraphQL, with no `canRead`, a `canRead` where, a `canRead` that throws or answers `false`, and a host-wrapped read rule; both fail on 0.2.1. Not tested: SQL adapters, the admin in a browser, versions and drafts (the plugin doesn't turn them on).

- The Payload dev dependencies used by the tests move to 3.94.2, which brings mongoose 8.24.7 and clears `npm audit`. The peer range is unchanged, and mongoose isn't in the published package. Tested: the full suite (131 tests) and the typecheck on 3.94.2. Not tested: a host app on 3.94.2.

## 0.2.1 (2026-11-26)

- A write refused for a missing transaction (the database stopped handing them out, or server code passed `disableTransaction`) now throws a 403 whose data is exactly `{ refusal: 'transactions-required' }`. The message is unchanged. Review tools such as whitehat count only that shape, or a bare 401, 403 or 404, as a refusal, so this guard showed as not checked before. Tested: the no-transaction test now checks the shape (115 in all); it fails on the old code. Not tested: a live site.
- **With `allowWithoutTransactions` and no transaction, the write lock is skipped.** It can't be rolled back there, so it only left an `updatedAt` bump behind after a later refusal.
- **The write lock now runs after hooks a host adds to the grants' `beforeChange`**, not just after the plugin's own checks. A host hook that throws leaves the row unclaimed.
- **Duplicate-grant mapping is narrower.** The wrapper on the adapter's `db.create` for grants maps only a duplicate key on `liveKey`, a validation error on `liveKey` and a write conflict (code 112). The transient-transaction label and bare "unique constraint" text no longer match, and a duplicate on another index passes through unchanged. The README says why the wrapper exists.
- **A host `where` with a nested path reads the accounts collection's flattened fields.** `holder.nickname` inside a row, `holder.profile.city` in a group and `holder.tags.label` in an array now match. A three-segment path that names no field (`holder.a.b`, `holder.email.x`) gives no rows, not a 500.

Tested: the full suite against a real Payload with an in-memory MongoDB. Ten new tests (115 in all); six fail on 0.2.0.
Not tested: SQL adapters, more than one server process, the admin in a browser.

## 0.2.0 (2026-11-23)

**Breaking.** Hosts have to change something to upgrade from 0.1.0:

- A grant is saved as `pending` and gives nothing until the holder accepts it. Anything that made a grant and expected `hasPosition` to be true now needs an accept step.
- `PositionStatus` gains `pending`, and `AuditName` gains `accept` (new hooks `beforeAccept` and `afterAccept`, and an `accept` history event).
- `RefuseArgs.action` is narrower: it is always `grant`, never `resume` or `extend`. A host that switched on it needs no branch for the others.
- The veto runs when the holder accepts, not when someone grants, resumes or extends.
- Server code that passes `status: 'pending'` on create or update now gets a 403 error. On create, any other status passed is replaced with `pending`.
- Bulk updates of grants (an update by `where`, over REST, the admin's edit-selected action or the Local API) are refused with a 403. Update each grant by its id. Bulk delete was already refused, and the history never allowed either.
- A `status` that is not one of the five values (`null` and an empty value included) is refused on update, for users and server code.

**Upgrade steps for hosts.**

1. Add an accept step: the holder sets their pending grant to `active` (or `revoked` to decline), or server code does it with no user. Nothing else makes a grant count.
2. Drop code that handled a 403 from the veto on create, resume or extend, and any `action` branch for `resume` or `extend`. The veto's answer now comes back only to the holder at accept, and to server code as the host's reason.
3. Do not pass the veto's reason on to the granter, and do not accept on the holder's behalf. Either one tells the granter who was refused.
4. Add `beforeAccept` and `afterAccept` audit hooks if you log the others.
5. Return only `true`, `false` or a real `where` (at least one condition) from `canRead` and `canReadPrivate`. `{}`, `[]` and any other shape are now refused.

Changes in this release:

- **The write lock is taken last, so a refused change leaves nothing behind.** It used to be taken before the field checks, `canRevoke` and the veto, so a refused accept by a vetoed minor could make a granter's edit fail with "just changed", and with `allowWithoutTransactions` it bumped `updatedAt`. Both told the granter who was vetoed. The lock now comes after every refusal, the veto and the before hooks. Writes that go ahead are protected as before.
- **A host `where` that dots into a relationship (`holder.bogus`) returns no rows** when the accounts collection has no such field, instead of a 500. `holder.email`-style filters on real fields still work.
- **Two identical grants at once give one grant and one clean refusal.** The loser used to get a bare database error from the unique key; it now gets the same 403, "That account already holds this position here.", as the ordinary check.

Tested: the full suite (105 tests, twice) against a real Payload with an in-memory MongoDB, including a veto held open while a granter edits, a spy showing refused updates never write the row, a byte-identical row with transactions off, and identical grants at once with and without transactions. Six of the new tests fail on the previous commit.
Not tested: SQL adapters, the admin in a browser, a real multi-process deployment.

- **A refused accept no longer leaves a trace in a bulk update.** The write lock taken for each update bumped `updatedAt`, and Payload's bulk update catches a row's error and commits, so a pending grant whose `updatedAt` differed from `createdAt` showed that its holder was vetoed. Bulk updates are now refused before access and before any other hook, so nothing is written. This also covers a failing history write during a bulk update, which used to commit the grant change with no history row.
- A host `where` from `canRead` on a field grants don't have (or dotted into a text field), and a `canReadPrivate` where dotted into a text field of the history (for example `grant.holder`), returned a 500. Both now return no rows.
- **Tested (seventh review):** 98 tests against a real Payload with in-memory MongoDB: bulk accept by a minor, an adult, a staff user and server code over the Local API and REST with the grant, `updatedAt`, history and audit unchanged; a failing history write for one update and for a bulk one; dotted and unknown fields in host wheres; no label ends with a period. 6 tests fail on the old code (2 old tests changed to expect the refusal, 4 new).
- **Not tested (seventh review):** the admin's edit-selected action in a browser, SQL adapters. The plugin has no buttons or custom components; its labels (collection and option names) were checked for a trailing period.
- **A null or unknown status on update is refused.** With `required` dropped from `status`, `{ status: null }` was accepted: the grant stopped counting with no history row, no audit event and no `beforeRevoke`, could not be revoked afterwards (it counted as final), was skipped by the expiry sweep, and kept its live key so a new grant for the same holder, position and scope failed. Any status that is not `pending`, `active`, `paused`, `revoked` or `expired` is now refused over REST, GraphQL and the Local API, for users and server code, single and bulk.
- The admin create form no longer shows the `status` field, since the plugin sets every new grant to pending. It shows on edit.
- A `canReadPrivate` where on a field the history rows lack (for example `scopeId`, which is only in `snapshot.scopeId`) returned a 500 on history reads. It now returns no rows.
- **Tested (sixth review):** 91 tests against a real Payload with in-memory MongoDB: null, empty, unknown and non-string status over the Local API (users and server code), REST single and bulk, GraphQL, and a bulk Local API update, each checking the grant, history and audit are unchanged; the create form condition; a history where on a missing field. 4 of the new tests fail without the fix.
- **Not tested (sixth review):** the admin create form in a browser, SQL adapters.
- **A client can't set a grant to `pending`.** A paused grant could be lifted through `pending`: the change skipped `canGrant` and the self-grant check, then the holder accepted. Active to pending also wrote no history row or audit event. A client-set `pending` is now refused on create and update over REST, GraphQL and the Local API, for users and server code. Only the plugin sets it (new grants, resumes, extensions). Re-sending `pending` on a grant that is already pending is allowed.
- **A `where` from `canRead` or `canReadPrivate` may use only Payload's operators** (equals, not_equals, in, not_in, all, exists, greater_than, greater_than_equal, less_than, less_than_equal, like, not_like, contains, near, within, intersects) plus `and` and `or`. An unknown operator such as `{ scopeId: { bogus: 'x' } }` used to match every row; it is now no.
- The `status` field has no default and is not required in the schema; the plugin sets `pending` itself on create.
- README: extending an active grant puts it back to pending and the holder loses the position until they accept; a granter without `canRevoke` can suspend someone this way, so hosts should tell the holder.
- **Tested:** 87 tests against a real Payload with in-memory MongoDB, including both repros, active to pending (no history row, no audit event), create, REST, GraphQL and the Local API with a user and server code, and unknown operators for grants and history. The new tests fail without the fix.
- **Not tested:** a real app or browser, the admin form with the new status field, SQL adapters.

- **Behavior change: a grant is pending until the holder accepts, and the veto runs at accept.** Version 0.1.0 ran the veto when a grant, resume or extension was made. A granter got 403 for a minor and 201 for an adult (403 against 200 on resume and extension), which told them who is a minor. Every grant is now saved as `pending`, the same for everyone, and the veto runs when the holder accepts it. The granter never sees the veto's answer. A resume or an extension puts the grant back to `pending`, so the holder accepts again. New `pending` status, new `accept` audit event and history event (`beforeAccept`, `afterAccept`). Hosts must have holders accept grants (set `status: 'active'` as the holder, or from server code) before they count; helpers ignore pending grants. `action` in `refuseGrant` is now always `grant`. The expiry sweep also covers pending grants.
- A holder can accept or decline (`revoked`) their own pending grant and change nothing else.
- **`refuseGrant` must be a function or exactly `false`.** `null`, `0`, `''` and other values no longer turn the veto off; they are refused at setup.
- **A `canRead` or `canReadPrivate` answer of `{}` or `[]` means no**, as in the membership and sharing plugins. Before, `{}` matched every row.
- A revoke-only user who tries to resume or extend now gets the standard Forbidden answer, not a custom message.
- Corrected the README, which wrongly said the granter couldn't learn a minor from the veto, and fixed its test count.
- **Review fixes.** Extending a paused grant (a later end date, or none) now leaves it paused; before, it went to `pending`, and the holder accepting it undid the pause. Two changes to the same grant at once (two accepts, or an accept against a revoke) used to end in a database write conflict and a 500; the loser now gets a plain 403 ("This grant was just changed. Check it and try again."). `canRead` and `canReadPrivate` count a `where` only when it is a real one: every field holds at least one operator and `and` or `or` holds a non-empty list of wheres; `{ field: {} }`, `{ and: [] }`, a bare value and anything else is no. The README warns hosts about relaying the veto's reason and accepting for the holder, and its fails-closed list gives the self-grant message. The test run stops its in-memory MongoDB and deletes its data folder even when closing Payload throws.

Tested: 79 tests. They cover identical status, body, headers and audit events for a grant to a minor and to an adult on create, resume and extension (local API and REST); the veto refusing at accept and the holder's answer not reaching the granter; who may accept or decline; each bad `refuseGrant` value refused at setup; `{}` and `[]` read answers as no; and Forbidden for the revoke-only user.
A paused grant that is extended stays paused, and only resume plus an accept brings it back; `beforeAccept` and `afterAccept` run once around an accept, not for a refused accept, and a failing `beforeAccept` stops it; four simultaneous accepts, and an accept against a revoke, five rounds each, give one winner and 403 for the rest (the test fails without the lock); `{ and: [] }`, `{ or: [{}] }`, `{ field: {} }`, bare values and non-objects are refused as read answers, and a real `or` of conditions is allowed. A mutation check (the lock removed) fails both concurrency tests.
Not tested: timing differences between a vetoed and an unvetoed accept; a write conflict on a SQL adapter (the lock is a plain write; only Mongo ran); a real app or browser.

## 0.1.0 (2026-11-23)

- The repo, with the standard Payload plugin kit. Public since 2026-11-22.
- **Core.** The `position-grants` collection (holder, position, scope kind and id, start and end, granted by, status, revoke stamp, notes), host options for position types and scope kinds, `canGrant`, `canRevoke`, `canRead` and `refuseGrant`, audit hooks before and after grant, revoke and expiry, the `hasPosition` and `positionsOf` helpers, and `expireGrants` for a scheduled sweep. Without a `canGrant` that answers exactly `true`, nobody can grant. A unique `liveKey` makes the one-live-grant rule hold under concurrent requests.
- **Review fixes.** Resuming a paused grant, or moving an end date later or to none, now needs `canGrant` (given the existing grant and what is asked) and the veto; `canRevoke` is given `id` and `data`. Audit hooks for pause, resume and end-date change. The holder reaches `canGrant` as a plain id. Self-grants, self-resumes and self-extensions are refused unless `allowSelfGrant`. Grants can't be deleted, even with `overrideAccess`. Notes are readable only by people who pass `canGrant`; notes are capped at 2000 characters and scope ids at 200. Helpers only accept a user from the plugin's users collection. `refuseGrant` is required (`false` for none). New append-only `position-grant-history`.

- **Second review.** The veto sees the grant as it would be after an extension. Notes and history are read through a new `canReadPrivate` (nobody without it; history may be narrowed by a `where`). Every change is refused without database transactions unless `allowWithoutTransactions`, so a history failure always undoes the change. README says the unique index needs `ensureIndexes: true` on Mongo or a migration on SQL.
- **Third review (low items).** Who acted is recorded with its auth collection (`collection:id` in history, `{ collection, id }` in audit events); `grantedBy` and `revokedBy` stay empty for a user outside the users collection. A user who can't read a grant's notes can't overwrite them. Dates must be ISO strings; `'1'`, words, numbers and `0` are refused instead of read as a date or as no date.
- **Follow-ups.** The transactions check now happens at startup: the plugin begins a transaction and rolls it back, and refuses to start if the adapter returns none (db-mongodb with `transactionOptions: false` returns `null`, which the old check missed), unless `allowWithoutTransactions`. The per-request check stays. `canReadPrivate` gets `grant: undefined` instead of a blank grant when there is no document (the type now says so). Dates must be real (`2026-02-30` is refused) and a time must carry a zone. A `where` on notes is refused, since which rows match would tell the asker what the notes say. The duplicate-grant lookup no longer asks for a page count: Payload's Mongo adapter sent the find and its count together as the first queries of the transaction, and they now and then raced to start it (NoSuchTransaction, about 1 in 7 requests on a fresh session). The veto always sees `endsAt` as `null` when there is no end. README notes that an object from `canRead`, or from `canReadPrivate` for the history, is a `where` and `{}` matches every row, and that the startup check can be skipped (`disableOnInit`, or a second `getPayload` after a failed start) so the per-request check is what stands behind it.

Tested: 64 tests against a real Payload and an in-memory MongoDB. They cover grant and refusal paths, scope and date validation, duplicates (six simultaneous grants, one wins), a host veto (also for server code, resume and extension), fail-closed access with six wrong kinds of answer, a revoke-only user who can't resume or extend, self-grants both ways, no deletes, notes hidden from holders and length limits, the history, date windows, revoke, pause, final states, expiry and audit order, and refusals through bulk update, REST and GraphQL. Also a veto that refuses a long extension, notes and history narrowed by scope, none without `canReadPrivate`, a failing history write undoing a grant and a pause, and refusal without transactions. Follow-ups: the startup check against a mock shaped like the adapter (`beginTransaction` returns null, undefined or throws, or an id that gets rolled back) and a real adapter with transactions off, the per-request check with start-up skipped, a `where` on notes refused, no grant passed to `canReadPrivate` for the history, impossible dates and zoneless times, the veto seeing a null end date, and notes and history hidden over REST and GraphQL with no `canReadPrivate`. Mutation checks (no resume and extend gate, no delete hook, loose `canGrant`) each fail tests.
Not tested: a standalone Mongo that passes the startup probe; a real app or the admin in a browser; a very large number of grants.
