# payload-plugin-positions

Positions for Payload: scoped, dated grants people hold on a site, an organization or a project, with host-defined types, grant rules and an audit trail.

**Status:** early, 0.x. 0.2.2 is the latest release. Releases go to npm as `@extantape/payload-plugin-positions`. The 207 tests run against a real Payload with an in-memory MongoDB. It hasn't been tried in a real app, and the admin screens haven't been looked at in a browser.

## Agreed scope

The scope agreed with Captive Origins:

- **A position is a scoped, dated grant** that opens tools or portals: on a site, an organization or a project.
- **One grant table** holds the person, the position type, the scope, start and end dates, who granted it, and an audit trail.
- **The host passes in** the position types, the scope kinds and who may grant each. Each defaults to nobody.
- **A hook can refuse a grant.** A host uses it so minors never hold positions.

## What it does

- A **grant** holds a user, a position type, a scope (a kind and an id, such as `project` and `p-1`), a start and end date (ISO dates only. `0`, `1`, words and dates that don't exist, such as `2026-02-30`, are refused. A time needs a zone, `Z` or an offset like `+02:00`, because a time with none would be read in the server's zone. A plain date is read as midnight UTC), who granted it, a status and notes. A position with no scope, such as one for a whole site, is a type marked `unscoped`.
- **Statuses:** active, paused, revoked, expired. Revoked and expired are final; grant again to renew. Grants can't be deleted, not even by server code that skips access. Grants change one at a time, by id: an update by `where` (bulk) is refused.
- **History.** Every grant, accept, pause, resume, end-date change, revoke and expiry adds a row to `position-grant-history`: what changed, who did it (as `collection:id`), and a copy of the grant (without its notes). Only the plugin can add rows, and rows can't be changed or deleted through Payload. Someone with direct database access can still change anything.
- **`canRead` and `canReadPrivate`:** a non-empty object that `canRead` returns, or that `canReadPrivate` returns for the history, counts as a Payload `where`. `{}`, `[]` and anything else that isn't `true` or a non-empty object is a no, the same as `false`. For notes, `canReadPrivate` must answer exactly `true`; an object there is a no. For the history `canReadPrivate` is called with `grant: undefined`, so a rule like "true unless the scope is X" is also true for the history. Check for the grant before you say yes. A `where` on notes is always refused, because which rows match would tell the asker what the notes say.
- **Notes and history** are read through their own option, `canReadPrivate`, not `canGrant`, so a granter limited to one scope doesn't read everything. Without it, nobody reads them through the API. For notes it is asked per grant and must answer exactly `true`. For the history it may also answer with a Payload `where` on the rows, such as `{ 'snapshot.scopeId': { equals: 'p-1' } }`. Holders can't read their own notes, and someone who can't read a grant's notes can't overwrite them either. Notes are capped at 2000 characters and scope ids at 200.
- **Transactions.** At startup the plugin asks the database adapter for a transaction and rolls it straight back. If the adapter hands none out (Mongo with `transactionOptions: false`, for one), startup fails, because a history failure couldn't undo its change. Set `allowWithoutTransactions` to accept that. It and `allowSelfGrant` must be exactly `true` or `false`, or left out; anything else (the string `'false'`, `1`, `null`) is refused at setup. The probe only asks the adapter: a standalone Mongo with default options passes it and then fails closed on each write, because every change also checks that its own request has a transaction. That per-request check is what stands behind the startup one. The startup check can be skipped, because Payload 3.92 doesn't run `onInit` on `getPayload({ disableOnInit: true })`, and after a failed start the next `getPayload` call with the same key gets the cached instance without running it. Don't rely on startup alone.
- **Fails closed.** Without a `canGrant` that answers exactly `true`, nobody can grant. A throw or any other answer is a no. `canRevoke` (default: the same as `canGrant`) covers revoking, pausing and shortening an end date. Resuming a paused grant, or moving an end date later or to none, is a grant, so it needs `canGrant` and can't be done for your own account. Anyone refused gets the standard Forbidden answer. A self-grant, self-resume or self-extension gets "You can’t do that for your own account." (unless `allowSelfGrant` is on). Two changes to one grant at the same moment (two accepts, or an accept and a revoke) let at most one through. A change refused this way gets "This grant was just changed. Check it and try again." with a 403. `canRead` and `canReadPrivate` must answer `true`, `false` or a real `where` with at least one condition; `{}`, `[]` and anything else is no.
- **No duplicates.** A grant can't be duplicated by anyone, server code included; make a new grant instead. The collection sets `disableDuplicate: true`, so the admin has no Duplicate action and Payload offers no REST duplicate route or GraphQL mutation for grants. The plugin also refuses any create that carries `duplicateFromID`, before the source is looked up, so the setting being changed by other config doesn't turn duplication on while the plugin's hooks are in place and start-up runs. At start-up it puts the setting back and runs the refusal again after any `beforeOperation` hook added later. With start-up skipped (see Transactions), duplication can come back if other config turns `disableDuplicate` off and also adds `duplicateFromID` in a later hook or replaces the grants' `beforeOperation` hooks. Fields or hooks of yours that fill in data after create access has run are yours to check. Payload 3.92 ignores `duplicateFromID` in the query of a REST create, so that is an ordinary create from the body.
- **Self-grants refused.** Nobody grants, resumes or extends a position for their own account unless the host sets `allowSelfGrant: true`.
- **Accepting a grant.** Every grant is saved as `pending`, the same for every holder, and gives nothing until the holder accepts it. The holder (or server code with no user) sets the status to `active`; nobody else can. The holder can also set a pending grant to `revoked` to decline it, and can change nothing else. A resume of a paused grant, or an extension of an active one, puts the grant back to `pending` in the same way, so the holder accepts again. **Extending an active grant puts it back to pending, so the holder loses the position until they accept again.** A granter who can't revoke can suspend someone this way. Hosts should tell the holder when a grant they hold goes back to pending. Nobody can set a grant to `pending` themselves, over any API: only the plugin does, on create, resume and extension. Server code is held to the same rule: passing `status: 'pending'` throws, and any status passed on create is replaced with `pending`. A status that is not one of the five values (`null` and empty included) is refused on update.
- **Host veto.** `refuseGrant` is required: pass a function, or exactly `false` for no veto (`null`, `0`, `''` and anything else is refused at setup). It runs when the holder accepts, never when someone grants, resumes or extends, so a granter can't use it to learn that someone is, say, a minor. It sees the grant as it stands, with `endsAt` as `null` for no end, and `action` is always `grant`. A holder who is vetoed gets the standard Forbidden answer and the grant stays pending. The granter sees the same `pending` grant whether the holder has not answered or was refused, and no audit event or history row is written for a refused accept. Server code with no signed-in user sees the host's reason, so it can log it. A granter can still see that a grant stays pending for a long time. **Don't relay the veto's reason to the granter, and never accept on the holder's behalf** (for example from a granter's session, or with a service account that acts for them). Either one gives the granter back the answer the plugin keeps from them. **Changed in 0.2.0:** before, the veto ran when the grant was made and its refusal told the granter who was barred.
- **Audit hooks** before and after grant, accept, revoke, expiry, pause, resume and end-date change. A failing `before` hook stops the change. A failing `after` hook is logged. If it failed on a database call made with `e.req` inside the change's transaction, that transaction is gone, so the change is undone and the call fails (see Lost transactions).
- **Helpers** that respect start and end dates: `hasPosition` and `positionsOf`.
- **Answering several grants at once** with `pendingOf` and `answerGrants` (see below).
- **Invites by code or email, and contact addresses** (see below).
- One live grant per holder, position and scope, enforced by a unique index on a `liveKey` field, so two requests at once can't both get in. **The index has to exist.** On Mongo, set `ensureIndexes: true` on `mongooseAdapter` (it is off by default). On SQL adapters, run a migration that adds a unique index on `position_grants.live_key`.
- **The plugin wraps the adapter's `db.create` for the grants collection.** Two identical grants at once both pass the check for a live one, and the unique `liveKey` index stops the second. Payload's `afterError` hook never sees the Local API, and a check beforehand can't close the race, so the wrapper turns exactly three errors into the same 403 the check gives: a duplicate key on `liveKey`, a validation error on `liveKey`, and a write conflict (code 112). Any other error, including a duplicate on another index, passes through unchanged. It also wraps `db.create` and `db.updateOne` to stop a grant or a history row being written after its transaction is gone, and wraps `payload.create` and `payload.update` so one request changes one grant at a time (see Lost transactions). The database wrappers are tested on Mongo only. SQL adapters are untested, so check how yours reports a unique violation before relying on it.
- **A host `where` from `canRead` may dot into the accounts collection** (`holder.email`, or a field inside a row, group or array). Paths are read from the accounts collection's own field list. A path that names no field gives no rows, not an error.
- **Needs database transactions.** The history row is written in the same transaction as the change, so if it fails the change is undone. Without transactions (a standalone Mongo, or `transactionOptions: false`) the plugin refuses every change. Set `allowWithoutTransactions: true` only if you accept a grant that can be saved without its history row.
- **Lost transactions.** When a database call fails inside a request's transaction, Payload rolls the whole transaction back, even if your code catches the error and carries on. While a grant is created or updated, the plugin checks for this after your veto, audit hooks and own hooks on the grants and history. The call fails with a 403, "The database transaction was lost during this change. Check the grant, then try again.", and no history row is kept. A loss before the plugin's first check gets "This can’t be done right now." (with `allowWithoutTransactions`, a single change goes ahead without a transaction).

  **One request changes one grant at a time.** Changes that share a request share its transaction, so whichever finishes first would commit the other's half-done work. A second `payload.create` or `payload.update` of a grant on a request whose first is still running is refused with a 403, "Another grant change on this request is still running. Wait for it, then try again." Await each one before the next, or give each its own request. A change your hooks make while another is running is allowed if they await it.

  Limits:
  - **A single change runs its `after` audit hook before Payload commits.** If the hook itself, a later `afterChange` or `afterOperation` hook of yours, or the commit then undoes the change, the hook has already run, so an email sent from it can announce a change that was never saved. `answerGrants` with no transaction of your own runs them after the commit.
  - **Other work sharing the request isn't held back.** The one-at-a-time rule covers `payload.create` and `payload.update` of grants. A copy of the request counts as another request. Another database call of yours running alongside on the same request can still fail and roll the transaction back while a grant is being written, so await your own calls too.
  - **Part of the check is set up at start-up.** With start-up skipped (see Transactions), nothing refuses a second change on one request, a field hook or a later `beforeChange` hook of yours that loses the transaction can leave the grant saved with no history row, and one on the history can leave a history row for a change that was undone (the call still fails), and a later `afterOperation` hook that loses it lets a single change report success.
  - **A rollback made through a copy of the request** is seen only because the adapter lists its open transactions (`db.sessions`). That is tested on Mongo only.

## On its own, and with others

**On its own:** Positions needs only Payload and a database with transactions. Position types, scope kinds, who may grant and the veto all come from your config. It doesn't depend on any other plugin.

**Needs:** Payload `^3.80.0` as a peer dependency. No other EXTANT APE plugin is required.

**Works with:**
- **Organizations:** a scope is a kind and an id, so `organization` can be a scope kind whose ids are that plugin's organizations. Your site makes the connection.
- **Audit Trail:** the after hooks can call Audit Trail's `recordEvent`. That's your own code, and neither plugin imports the other.

**Color Theory:** none needed. It has no screens of its own, and its collections use Payload's standard admin, which takes Color Theory's admin colors when its `applyToAdmin` option is on.

## Install or build

Releases go to npm as `@extantape/payload-plugin-positions`.

```
npm install @extantape/payload-plugin-positions
```

To work on it:

```
npm install
npm test
npm run build
```

## Use

```ts
import { positions, hasPosition, expireGrants } from '@extantape/payload-plugin-positions'

positions({
  users: 'users', // default
  positionTypes: [
    { value: 'editor', label: 'Editor' },
    { value: 'steward', unscoped: true },
  ],
  scopeKinds: [{ value: 'project' }, { value: 'group' }],
  canGrant: ({ user }) => user.role === 'staff',
  refuseGrant: ({ holder }) => (holder.restricted ? 'Not available for this account.' : null), // or false
  audit: { afterGrant: (e) => console.log(e.event, e.grant.id) },
})

await hasPosition(payload, user, 'editor', { kind: 'project', id: 'p-1' }) // true or false
await positionsOf(payload, user) // [{ id, position, scope, startsAt, endsAt }]
await expireGrants(payload) // run from a job: marks ended grants expired and runs the expiry hooks
```

`expireGrants` returns how many it expired and leaves a grant that fails for the next run. If you pass a `req` that already holds a transaction, a failure rolls that whole transaction back, so the sweep stops and throws. The `after` hooks of the earlier expiries have already run by then. A job with no transaction of its own avoids this.

Pass `req.user` or a user id. A user document is only accepted when its `collection` is the plugin's users collection, so an id from another collection can't match. `hasPosition` answers for exactly the scope you give. Leave the scope out to ask about an unscoped position. No user, a paused, revoked or expired grant, a date outside the window, or an error reading grants all give `false`. `positionsOf` throws if grants can't be read. Pass `{ at }` to check another moment and `{ req }` to stay in a transaction.

By default staff who pass `canGrant` read every grant and everyone else reads their own. `canRevoke` and `canRead` can change who revokes and who reads. A person can only change a grant they can also read: `canRevoke` and the read rule (`canRead`, or the host's own `read` access on the collection) must both allow it.

## Answering several grants at once

```ts
import { answerGrants, pendingOf } from '@extantape/payload-plugin-positions'

await pendingOf(payload, req.user) // [{ id, position, scope, startsAt, endsAt }]
await answerGrants(payload, req.user, { accept: [first, second], decline: [third] }, { req })
// { accepted: [first, second], declined: [third] }
```

`pendingOf` lists the grants waiting for that person, oldest first. A grant past its end date is left out. It takes the same users as `positionsOf` and gives an empty list for none. Like the other helpers it reads past access rules, so pass the person who is asking. `req` and `at` work as they do there.

`answerGrants` accepts and declines in one database transaction. Each answer is the same update a single accept or decline makes, as that user and with access rules on, so the veto, audit hooks and history apply (the `after` hooks wait, see below). Declining sets the grant to `revoked` and gives nothing.

- **All or nothing.** One veto or failure undoes every answer and throws what a single accept would throw. A vetoed holder gets the standard Forbidden.
- **Only your own pending grants.** Another person's id, an unknown one and one already answered or revoked all get Forbidden, even from someone who may revoke it.
- **A signed-in request is required.** Pass `req`, and pass its `req.user` as `user`. The object you pass as `user` never signs anyone in: a bare id, no user, no `req`, a `req` with nobody signed in and a `req` signed in as someone else are all refused. Where you have a signed-in user and no request, such as after `payload.auth`, make one with `createLocalReq({ user }, payload)`. Never call it for someone who didn't ask.
- **Bounds.** At most `MAX_ANSWERS` (100) ids in a call, and `pendingOf` lists at most that many; answer them and ask again. An id in both lists is refused. Empty lists do nothing.
- **Transactions.** It needs one, even with `allowWithoutTransactions`.

**Joining your own transaction.** Pass a `req` that already has one (Payload's `initTransaction`) and `answerGrants` writes inside it without committing, so you can save the answers together with your own changes, such as accepting an invitation. You commit. If `answerGrants` throws for any reason, it has already rolled your transaction back, your own writes included. Let the error through and write nothing more with that `req`, or the later writes are saved on their own.

**`after` hooks wait for the whole answer.** `afterAccept` and `afterRevoke` run only once every grant has gone through. A veto, a validation error, a failed write, a lost transaction or a failing `before` hook on any grant means none of them runs.

- When `answerGrants` makes its own transaction, they run after the commit, and a failed commit runs none, so an email sent from one can't announce an answer that was undone. Writes they make with `e.req` are saved on their own.
- When it joins yours, they run before it returns, inside your transaction, because it can't tell when you commit. If a later write of yours or your commit fails, they have already run. The same goes for an `after` hook that loses your transaction (a failed database call on `e.req`): the call fails and everything is rolled back, after that hook and the ones before it have run.
- `before` hooks run as each grant is reached, so earlier ones have run when a later grant is refused. Don't send anything from them. The same goes for your own collection hooks on the grants, `afterChange` included: only the plugin's `audit` hooks wait.

**A revoke at the same moment.** A revoke that reaches a grant first stands, and the whole answer is refused. If the answer reached it first, the revoke gets "This grant was just changed. Check it and try again." and has to be run again. With several grants, each one is held until the whole answer commits.

## Invites and contact addresses

**Status:** new and not released yet. The invite tests run against a real Payload with an in-memory MongoDB. Nobody has tried invites by hand on a real site yet, and no real mail has been sent through them.

An invite offers a position to someone who doesn't hold a grant yet, and may not have an account yet. There are two kinds:

- **A code invite** gives you a code once, to pass on however you like. Whoever claims it with the code gets the position.
- **An email invite** sends the code to an address through your `sendMail`, and never hands it back to the person who made it. Only someone who has that same address confirmed as their contact address for the position can claim it, so a forwarded link is no use to anyone else.

```ts
import { addContact, claimInvite, confirmContact, createInvite, notifyHolder, pendingFor, revokeInvite } from '@extantape/payload-plugin-positions'

positions({
  // ...as above, plus:
  sendMail: async (mail) => {
    // mail.kind is 'invite', 'confirmContact' or 'position'. Put mail.code in a link to your own page.
    await yourMailer.send({ to: mail.to, template: mail.kind, code: mail.code })
    return true // only an exact true counts as sent
  },
})

const { code } = await createInvite({ position: 'editor', scopeKind: 'project', scopeId: 'p-1', req }) // a code invite
await createInvite({ position: 'editor', scopeKind: 'project', scopeId: 'p-1', email: 'someone@example.com', req }) // an email invite
await claimInvite({ code, user: req.user, req }) // { grant: id }, made and accepted
await revokeInvite({ invite: id, req })
await pendingFor(req.user, { req }) // the signed-in person's own pending grants
```

**Making one.** `createInvite` needs someone signed in whom `canGrant` allows. `canGrant` is asked with `change: 'invite'` and `holder: null`, since nobody holds it yet. The terms are checked the same way as a grant's. A code is 48 letters, shown in groups of four: 80 random bits to find the invite and 160 to prove it. Only a keyed hash of the code is stored, and an email invite stores a keyed hash of the address, never the address. An invite is open for 30 days.

**Claiming one.** `claimInvite` runs from your own route, after your own checks, and needs a signed-in person (your site makes the account first). It goes in this order:

1. The invite is open and not past its date.
2. It has tries left. A wrong code spends one, and **five wrong codes end the invite**. Make a new one then.
3. The person is the one it was meant for: anyone, for a code invite, and someone with the address confirmed, for an email invite.
4. Your `refuseGrant` veto, before anything is written or any hook runs.
5. The grant is made in the inviter's name, with `canGrant` asked again now that the holder is known, and the person accepts it. Both go in one transaction, with a history row each. The inviter can't claim their own invite unless `allowSelfGrant` is on.

**Every refusal is the same.** A wrong code, an unknown one, a used, revoked or expired invite, the wrong person and a vetoed person all get the same 403 Forbidden with the same body. A vetoed person, a minor for example, is never told why, and nothing is written for them: the invite stays open with all its tries. Unknown and wrong codes get the same hashing work, and every refusal takes at least `refusalFloorMs` (250 by default), so the time it takes doesn't tell them apart either. The claim runs on a request of its own, so it never joins your transaction or leaves anything in your `req.context`.

**Pending grants.** `pendingFor(user, { req })` lists the signed-in person's own pending grants, so they can accept from a list as well as from a code. `user` must be the person signed in on `req`; anyone else, a bare id or nobody is refused. It shows nothing about any veto.

**Revoking one.** `revokeInvite` goes through `canRevoke`, asked with `change: 'revokeInvite'` and the invite's id. Only an open invite can be revoked.

**Contact addresses.** Each person can keep one contact address per position type, for mail about that position. `addContact` saves it and sends a confirmation link through `sendMail`. `confirmContact` takes the token from that link, only from the person who added it, signed in. A token lasts 7 days and five wrong tries end it. `removeContact` takes the address away. Replacing an address unconfirms it until the new one is confirmed. If the mail can't be sent, nothing is saved.

**Position mail.** `notifyHolder({ grant, about, req })`, with `about` one of `offered`, `ending` or `ended`, sends a notice to the holder's confirmed address for that position type. An address that isn't confirmed gets nothing, and neither does a holder your `refuseGrant` veto refuses: the veto runs for every notice, the same way as at a claim, so a stored address of a minor is never mailed an offer. Both give the same answer, 0, so an adult who can see that count can't tell a vetoed holder from an unconfirmed address. Call it from your own code after your change has committed. The plugin never sends mail itself, and it only ever asks `sendMail` for invites, confirmations and these notices. **Never send sign-in or security mail to contact addresses**; those belong to the account's own email.

**Who can see what.** Invites, and the people's contact addresses, can't be created, changed or deleted through Payload, by anyone, server code included. Only the plugin's own helpers write them, each write in a transaction. Invites are read only by people `canReadPrivate` answers exactly `true` for. Contact addresses are read by their owner and by those people. The code and address hashes are never shown to anyone.

**Audit hooks:** `beforeInvite` and `afterInvite`, `beforeClaim` and `afterClaim`, `beforeInviteRevoked` and `afterInviteRevoked`, `beforeContactConfirmed` and `afterContactConfirmed`. They get the invite (never its code or address) or the contact (never its address). A failing `before` hook stops the change. The grant's own hooks and history run for the grant a claim makes. Its `after` hooks run after the claim commits.

Limits:

- **A wrong code from a real invite is one database write slower** than an unknown one. The refusal floor hides that as long as the work takes less than the floor, which on an ordinary server it does by a wide margin.
- **Someone has to be signed in to spend a try.** A wrong code with nobody signed in is refused without spending one.
- **An invite past its 30 days still shows `open`** in the admin until someone tries it. It can't be claimed.
- **Changing Payload's `secret` ends every open invite and confirmation link**, because the hashes are keyed with it.
- **A claim by someone who already holds the position** gets the same refusal as everything else, and the invite stays open. Your `refuseGrant`, `beforeClaim` and `beforeGrant` can run before that claim is refused, because it is only found when the grant is written.
- **Without start-up** (see Transactions) none of the invite or contact helpers work: they refuse.
- `addContact` sends a mail each time it is called. Limit how often your route can call it.
- Tested on Mongo only.

## Limits

A verification step, expiry reminders sent on a schedule and syncing a user's role list are not built. Expiry runs when the host calls `expireGrants`; until then the helpers already refuse an ended grant.

## License

MIT. Copyright (c) 2026 EXTANT APE. See `LICENSE`.

Contributions arrive as pull requests from `co/` branches in this repo. Only the owner merges.
