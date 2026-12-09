# Test audit

## 2026-12-09: release count check
Before 0.3.0 the suite was run and counted: 326 tests pass (the earlier 195 was a stale count, so README and changelog now say 326). No new gaps; the release adds no code.

Kept by this repo's owning session, per `~/Code/CLAUDE.md`, "Test self-audits". Newest first.

## 2026-12-08: second security review of grantFromInvite

- Promises checked: `grantFromInvite` refuses, with the plain Forbidden, before any check or write, unless `canAcceptInvite` said yes on the same request for the same holder and terms, and each yes is used once; a scope id given as a number matches the same id as text; a spoofed holder object never reaches the veto, also through `req.user`; a getter that throws gives the plain refusal from `grantFromInvite` and `false` from `canAcceptInvite`.
- Added: 5 tests (195 in all), committed failing before the code, a no-yes case in the identical-refusals test, and every other test now gives its yes first, as Invitations does. Checked by mutation: removing the yes check, not using the yes up, merging the passed holder object into the holder for either function (A6), and removing the outer catch of either function (A7) each fails at least one test. The veto's own `holder` argument is always read again by the grant path, so only `req.user` could carry a spoofed holder; the spoof test uses a veto that reads `req.user`.
- Skipped: a run against the real Invitations plugin (its source was read: one request object reaches `canAccept` and `grant` in 0.1.0 and in the codes branch).

## 2026-12-08: security review of grantFromInvite

- Promises checked: `canAcceptInvite` answers exactly `true` only when the veto lets every offered position through, and `false` for a vetoed minor, a veto that throws or answers oddly, a holder it can't find or from another collection, no positions, bad input and start-up skipped, writing nothing and never throwing; both functions ask the veto signed in as the holder, so `beforeGrant` never runs for a vetoed holder; an inviter or holder from another collection is refused; a veto's own error or reason never gets out; with `allowWithoutTransactions`, a failed accept leaves the grant pending, as the README says.
- Added: 9 tests (190 in all), committed failing before the code, and a check added to the existing no-transactions test. Checked by mutation: removing the sign-in as the holder, the collection check or the veto in `canAcceptInvite` each fails at least one test. Removing only the catch around the early veto does not fail a test, because the veto refusal is already the plain Forbidden when the request is signed in; removing the catch and the sign-in together fails six.
- Skipped: a test that the Forbidden comes from the plugin's own request rather than the caller's `req.t` (both give the same English message here; a second language isn't set up in the test site).

## 2026-12-08: invites cut, grantFromInvite added

- Removed: `test/invites.test.ts` (39 tests) with the invite code it covered, by owner ruling that invites live in the Invitations plugin. This supersedes the two invite entries below, which stay as the record. Its requirements are handed to Invitations in `docs/k931-requirements.md`. The plugin test again expects exactly the two collections.
- Promises checked for `grantFromInvite`: the grant is made in the inviter's name and accepted for the holder with history rows; the inviter comes from the argument and never from `req.user`, and its account is read again; `canGrant` is asked again and only an exact `true` passes; no self-grant; the `refuseGrant` veto runs for the holder before anything is written or any hook runs, with a throw or any answer but `null` or nothing refused; every refusal is the same Forbidden; an existing holder gets the grant path's refusal and nothing is kept; a failure part way keeps nothing; no transaction gives the marker before any check, unless `allowWithoutTransactions`; start-up skipped refuses.
- Added: `test/grant-from-invite.test.ts`, 13 tests (181 in all), committed failing before the code. Checked by mutation, one at a time: removing the `canGrant` check, the self-grant check, the veto or the transaction check, or reading the inviter from `req.user`, each fails at least one test. The `canGrant` check is also made by the grant's own create access, so removing it only fails the test that a refused inviter runs no veto and no hook.
- Skipped: a run against the real Invitations plugin (not a dependency here; the README says so); SQL adapters.

## 2026-12-08: review fixes for invites

- Promises checked: a wrong code spends a try only when someone is signed in; a confirmation whose tries run out between its checks and its write is refused; a helper whose transaction never opens refuses with the marker and writes nothing; a position notice never reaches a holder the veto refuses, gives the same 0 as an unconfirmed address and writes nothing, and a veto that throws is a no.
- Added: four tests (207 in all), written before the `notifyHolder` fix. Checked by removing each guard in turn (spending the try before the caller check, the `triesLeft > 0` condition on the confirming write, the transaction check in the helpers, the veto in `notifyHolder`): each fails its test.
- Skipped: a veto on `addContact` (not wanted: the address is the person's own, and nothing is sent to it but its confirmation).

## 2026-12-08: invites, claims and contact addresses

- Promises checked: invites and contacts are written only by the plugin, never through Payload, server code included; a code has at least 128 random bits, is shown once and stored only as a hash; an email invite never hands its code to the inviter or stores the address; a claim needs a signed-in person who is the user passed in; the order open, tries, intended holder, veto, then grant and accept in one transaction with history rows; five wrong codes end an invite, also when they arrive together; unknown, malformed, wrong, used, revoked, expired, wrong-person and vetoed claims get one identical answer; a vetoed claim writes nothing and runs no hook, and its answer never says why; unknown and wrong codes do the same hashing work and take at least the floor; a veto, `canGrant` or `sendMail` that throws or answers anything but the go-ahead is a no; the inviter can't claim their own invite, and one who has lost `canGrant` can't have it claimed; two claims at once let one through; revoking goes through `canRevoke`; contact confirmation is for the holder only, with five tries; an unconfirmed address gets no position mail; `pendingFor` lists only the caller's own; the caller's request keeps its context and gets no transaction.
- Added: `test/invites.test.ts`, 35 tests (203 in all), written before the code (commit "Write the invite, claim and contact tests first"). Checked by mutation, one change at a time: no try spent, no email binding, no early veto, readable hashes, no plugin-only guard, no floor, no caller check, no open check in the claim lock, and hashing only for known codes. Each fails at least one test. The claim-lock check first survived (the two-at-once test is caught by the database's write conflict), so a test for a claim that passed its checks before another committed was added.
- Skipped: SQL adapters; the admin screens for the two collections in a browser; real mail delivery; a hand check on a real site; timing under heavy load (the floor test checks a 200 ms floor on a quiet machine, with a 60 ms tolerance between averages). Covered: start-up skipped, where every invite and contact helper refuses.

## 2026-12-08: a history row after a lost transaction

- Promises checked: no history row is kept for a change whose transaction was lost.
- Added: one test (168 in all) where a host hook on the history loses the transaction before the row is written, for a single accept and a batch decline. Without the fix it leaves an `accept` and a `revoke` row beside pending grants.
- Skipped: the same with start-up skipped, where the README lists it as a limit.

## 2026-12-07: shared requests, allow options and the sweep

- Promises checked: no grant is saved without its history row when changes share a request; an option that loosens a rule is on only for exactly `true`; the sweep reports no expiry that was rolled back.
- Added: five tests (167 in all) for a second change on a busy request (five rounds, with the first losing the transaction), changes in turn including the expiry a create makes on the way, stray option values refused at setup, and a sweep that loses a transaction with and without a caller's.
- Changed: two bulk accept tests no longer expect `updatedAt` to equal `createdAt` on a new grant, since the two can differ by a millisecond. They still check that a refusal leaves `updatedAt` as it was.
- Skipped: a host's own database calls running beside a grant change on one request (documented as a limit), the one-at-a-time rule with start-up skipped, SQL adapters.

## 2026-12-07: a transaction lost during a change

- Promises checked: no history row is kept, and no change is reported as saved, when its transaction is gone, single or in a batch; a batch runs no `after` hook then; nothing is written when the loss comes before the write.
- Added: ten tests (162 in all) for a loss in the veto, the `before` and `after` audit hooks, host `afterRead`, `afterChange`, `afterOperation` and field hooks, a hook on the history, and a rollback through a copy of the request. The batch tests showed an `accept` row beside a pending grant before the fix. This replaces the claim below that a refused batch writes nothing, which held only for a loss before the write.
- Known and documented: a single change runs its `after` hook before the commit, so a loss in that hook or a later one comes after the announcement. The tests for a later `afterChange` and `afterOperation` hook pin that.
- Skipped: SQL adapters, a lost transaction with start-up skipped or with `allowWithoutTransactions`.

## 2026-12-07: hook ordering and caller identity in a batch

- Promises checked: a refused or failed batch runs no `after` hook; a refused batch writes nothing, even when a host hook loses the transaction; the person answering comes from the signed-in request.
- Added: six tests (152 in all), each failing before the fix, and the lost-transaction test now covers a `before` hook, which found a grant being saved outside the transaction.
- Skipped: SQL adapters, a multi-process run, a caller's own commit failing after the hooks have run (the plugin can't see that commit).

## 2026-12-07: answering several grants at once

- Promises checked: only the holder's own pending grants are listed and answered; no user never means server code; one veto or failure undoes everything, the caller's writes included; a decline gives nothing; a revoke that gets there first stands; input is bounded; no transaction means no batch.
- Added: fifteen tests (146 in all). Checked by removing the ownership check, the user check, the transaction, the lost-transaction guard and the rollback, one at a time: each removal fails at least one test.
- Skipped: SQL adapters, a multi-process run, a commit that itself fails (the adapter's own behaviour).

## 2026-11-27: grants can't be duplicated

- Promise checked: no duplicate of a grant is ever made, by a person or server code, over any path. A refusal writes nothing, looks nothing up and answers the same for any id. Ordinary creates work, and create access sees their data.
- Added (131 tests): `disableDuplicate` on; the REST duplicate route and GraphQL mutation for a full and a scoped granter; `payload.duplicate` and `payload.create` with `duplicateFromID`, each with a user with and without `overrideAccess` and as plain server code. Each path runs with a real, an unknown and a badly formed id and checks one answer, no database read of grants, no grant or history row, no `beforeGrant` call and an unchanged source. Also: REST create with `duplicateFromID` in the query (never a copy, an ordinary create from the body); host config that turns `disableDuplicate` off, with and without start-up; a later host hook that adds `duplicateFromID`, with the other hooks kept and replaced; ordinary creates over REST, GraphQL, the Local API and server code, refused outside a scoped granter's scope. Checked by reverting the source change: eleven of the thirteen tests fail (the REST query and ordinary create tests cover behaviour that already worked).
- Skipped: a later hook that adds `duplicateFromID` with `disableDuplicate` off and start-up skipped (documented limit), SQL adapters, the admin in a browser (the button's absence rests on Payload's own setting).

## 2026-11-27: updates stay inside reads

- Promise checked: nobody gets back, or changes, a grant they can't read, over any write path that returns a record, and the host's read rule counts as well as `canRead`. Fail closed when the read rule throws or answers `false`.
- Added: one helper runs every write path (REST PATCH by id with five bodies, REST PATCH by `where`, REST duplicate, Local API with `overrideAccess: false`, GraphQL `updatePositionGrant`) and checks each refuses, returns no grant field, and leaves the row and history byte-identical. It runs with no `canRead`, a `canRead` where, a throwing and a `false` `canRead`, a host-wrapped read rule, and for a holder against someone else's pending grant. Positive cases: a revoker inside their read limits, a holder accepting and declining their own pending grant, a granter who reads everything (118 tests). Checked by reverting the fix: both new instance tests fail.
- Changed: the shared test site now has a `canRead` that lets the revoke-only account read every grant, so the older revoke-only tests keep testing what they were written for. The default read rule is covered by its own instance.
- Skipped: versions, drafts and restore (the plugin doesn't enable versions), SQL adapters, the admin in a browser.

## 2026-11-24: ninth review fixes

- Promises checked: with transactions off, a refusal that comes after the field checks leaves the row and the response byte-identical; only a duplicate on `liveKey` (E11000, ValidationError or WriteConflict 112) reads as "already holds", and every other database error passes through; a host where resolves against the users collection's field list, so fields in rows, groups, tabs and arrays match and unknown or too-deep paths give no rows; the lock is taken after the veto and after every host before hook.
- Added: opt-out refusals for oversized notes and a throwing host hook, injected driver errors for the duplicate mapping, nested and unknown where paths, and `claimLast` with gate tests (115 tests). Checked by reverting the fix: 6 of the new tests fail on 0.2.0. The independent review also mutated the code (no `claimLast`, claim above the veto, claim above the host hooks, no early return, the transient label mapped again, unknown fields resolving) and each mutation fails at least one test.
- Skipped: SQL adapters (the README says so). Polymorphic relationships and blocks in the users collection give no rows by design, and have a probe in the review rather than a test here.

## 2026-11-23: eighth review fixes

- Promises checked: a refused update leaves the row byte-identical and never takes the lock, so a granter can't learn who was vetoed from a "just changed" refusal or from `updatedAt`; a host where on a missing related field gives no rows; two identical grants at once give one grant and the "already holds" refusal.
- Added: a veto held open while a granter edits (ordering is deterministic, no loop), a spy showing refused updates never write the row, a byte-identical row after four kinds of refusal with transactions off, `holder.bogus` and similar wheres (and `holder.email`, `holder.id` still work), identical simultaneous grants with transactions (write conflict) and without (duplicate key), a four-way concurrent accept still giving a winner (105 tests). Checked by reverting the fix: 6 of the new tests fail.
- Skipped: SQL adapters, a real multi-process run.

## 2026-11-23: seventh review fixes

- Promises checked: a refused accept leaves nothing behind, in any update path; a failing history write can't commit a grant change; a host where on a field a collection lacks gives no rows, not a 500; interface labels end with no period.
- Added: bulk accept refused over the Local API (minor, adult, staff, server code) and REST, with status, `updatedAt`, history and audit unchanged; a single accept by a minor leaves no bump; a failing history write for a single and a bulk update leaves the grant as it was; dotted and unknown fields in host wheres for grants and history; a label check (98 tests). Two older tests changed from expecting per-row errors to expecting the bulk refusal. Checked by reverting the fix: 6 tests fail.
- Skipped: the admin's edit-selected action in a browser (none here), SQL adapters. A client's own where on an unknown field already gets a 4xx from Payload, so it has a small test and no fix.

## 2026-11-23: sixth review fixes

- Promises checked: a grant only changes status to one of the five values, over every API, for users and server code, single and bulk; a history read with a host where on a missing field returns no rows; the create form doesn't offer a status.
- Added: null, empty, unknown and non-string status (Local API with users and server code, bulk Local API, REST single and bulk, GraphQL) with the grant, history and audit unchanged and the grant still revocable; the create form condition; a history where on a field the history lacks, and where on its own fields (91 tests). Checked by reverting the fix: 4 of the new tests fail.
- Skipped: the admin form in a browser (none here), SQL adapters.

## 2026-11-23: fifth review fixes

- Promises checked: only the plugin sets pending; a pause can't be lifted without `canGrant`, the self-grant check and the veto; a host `where` uses Payload's operators only.
- Added: both repros (revoke-only user, paused self-holder), active to pending (no history row, no audit event), create with pending for a user and server code, REST and GraphQL, a pending grant re-saved as pending, resume and extension still going to pending, and bogus operators for grants and history (87 tests). Checked by reverting the fix: 7 of the new tests fail.
- Test hygiene: the shared server stops with `doCleanup` and `force` in a `finally`; extra instances close in a `finally`.
- Skipped: the admin form with no default on `status` (no browser here).

## 2026-11-23: fourth review fixes

- Promises checked: an extension never undoes a pause; two changes at once give one winner and a clean 403, not a 500; read answers count only as `true`, `false` or a real `where`; the accept hooks run around an accept; the test run leaves no Mongo behind.
- Added: extending a paused grant (later date, then none), `beforeAccept` and `afterAccept` (order, refused accept, failing hook), four concurrent accepts and accept against revoke over five rounds each, and a wider list of bad read answers (79 tests). Checked by removing the lock: the two concurrency tests fail on a Mongo write conflict.
- Test hygiene: every extra instance closes in a `finally`; the shared server stops with `doCleanup` and `force` even when closing Payload throws. After two full runs, no `mongod` was left and no `mongo-mem-*` folder from this repo.
- Skipped: a write conflict on a SQL adapter (no SQL adapter in this repo's tests).

## 2026-11-23: pending grants and the veto at accept

- Promises: every grant is pending and identical for any holder; the veto runs only at accept and its answer doesn't reach the granter; only the holder or server code accepts; `refuseGrant` is a function or exactly `false`; `{}` and `[]` read answers are no; the revoke-only refusal is Forbidden.
- Covered: each, in `test/plugin.test.ts` (74 tests), including local API and REST comparisons of a grant to a minor and to an adult on create, resume and extension.
- Gaps skipped (and why): timing differences between vetoed and unvetoed accepts (no promise made).

## 2026-11-23: after the veto change

- Promise checked: a granter can't tell a vetoed grantee from a grant they may not make.
- Added: same message and status through the local API and REST, for a veto reason, a throwing veto, a resume and an extension; nothing written and no history row; server code still sees the reason (66 tests).
- Skipped: timing differences (a vetoed grant does a few more queries); a plugin can't make the host's veto constant-time.

## 2026-11-23: after the follow-ups

- Promises checked: the plugin refuses to start without transactions and every change still checks its own request; `canReadPrivate` is given no grant when there is no document and can't be used to filter on notes; dates must be real and zoned; the veto sees a null end date; notes and history stay closed over REST and GraphQL when the host gave no `canReadPrivate`.
- Added: the startup check against a mock shaped like the adapter and against a real adapter with transactions off; the per-request check with start-up skipped; a `where` on notes refused; impossible dates and zoneless times; null end date seen by the veto; REST and GraphQL with `canReadPrivate` unset (63 tests).
- Test hygiene: every instance a test builds is closed in a `finally`, including one whose start-up failed.
- Fixed: a flaky NoSuchTransaction (about 1 in 7) came from the duplicate lookup's page count racing its find to start the transaction; the lookup now has no count, with a test that pins `pagination: false`.
- Skipped: a standalone Mongo that passes the probe (needs a second server setup; the per-request test covers the same refusal).

## 2026-11-22: after review

- Added: resume and extend gates, self-grants, delete refusal, notes access and limits, collection-keyed helpers, history, bulk, REST and GraphQL refusals (46 tests).
- Skipped: GraphQL and REST success paths (framework behavior).

## 2026-11-22: first version

- Promises: fails closed without `canGrant`; host veto; scope and date validation; helpers respect dates; revoke and expiry are final and audited; no deletes; holders read only their own.
- Covered: each of those, in `test/plugin.test.ts` (31 tests).
- Gaps skipped (and why): large tables (no promise made); admin screens (no browser test yet).

## 2026-11-22: first audit (starter kit)

- Promises: none yet.
- Covered: none yet.
- Gaps added: none.
- Gaps skipped (and why): none.
