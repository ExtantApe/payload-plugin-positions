# payload-plugin-positions

Positions for Payload: scoped, dated grants people hold on a site, an organization or a project, with host-defined types, grant rules and an audit trail.

**Status:** early, 0.x. 0.3.0 is the latest release. Releases go to npm as `@extantape/payload-plugin-positions`. The 326 tests run against a real Payload with an in-memory MongoDB. It hasn't been tried in a real app, and the admin screens haven't been looked at in a browser.

## Agreed scope

The scope agreed with Captive Origins:

- **A position is a scoped, dated grant** that opens tools or portals: on a site, an organization or a project.
- **One grant table** holds the person, the position type, the scope, start and end dates, who granted it, and an audit trail.
- **The host passes in** the position types, the scope kinds and who may grant each. Each defaults to nobody.
- **A hook can refuse a grant.** A host uses it so minors never hold positions.

## What it does

- A **grant** holds a user, a position type, a scope (a kind and an id, such as `project` and `p-1`), a start and end date (ISO dates only. `0`, `1`, words and dates that don't exist, such as `2026-02-30`, are refused. A time needs a zone, `Z` or an offset like `+02:00`, because a time with none would be read in the server's zone. A plain date is read as midnight UTC), who granted it, a status and notes. A position with no scope, such as one for a whole site, is a type marked `unscoped`.
- **Statuses:** pending, active, paused, revoked, expired. A new grant is pending until the holder accepts it (see Accepting a grant). Revoked and expired are final; grant again to renew. Grants can't be deleted, not even by server code that skips access. Grants change one at a time, by id: an update by `where` (bulk) is refused.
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
- **Granting from an invitation** with `canAcceptInvite` and `grantFromInvite`, the `canAccept` and `grant` of an Invitations offer (see below).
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

## Granting from an invitation

Invites live in the Invitations plugin, `@extantape/payload-plugin-invitations`. It sends the link, checks who opens it and records the answer. Positions gives it two functions: `canAcceptInvite` for the offer's `canAccept`, and `grantFromInvite` for its `grant`. **Set both.**

```ts
import { invitations } from '@extantape/payload-plugin-invitations'
import { canAcceptInvite, grantFromInvite } from '@extantape/payload-plugin-positions'

// One mapping from an offer to a grant's terms, used by both.
const termsOf = (offer) => ({ position: offer.kind, scopeKind: 'project', scopeId: offer.target?.value ?? null })

invitations({
  offers: [{ value: 'editor', label: 'Editor on a project', relationTo: ['projects'] }],
  // Required: runs your refuseGrant before the link is spent or any answer is recorded.
  canAccept: ({ req, invitation, offers, user }) =>
    canAcceptInvite({ inviter: invitation.invitedBy ?? null, holder: user, positions: offers.map(termsOf), req }),
  grant: ({ req, invitation, offer, user }) =>
    grantFromInvite({ inviter: invitation.invitedBy ?? null, holder: user, position: termsOf(offer), req }),
  // ...send, linkUrl and the rest, as the Invitations README says.
})
```

**Why `canAccept` is required.** Invitations spends the link and records the offer as accepted before it calls `grant`, and it keeps that record when `grant` refuses. Without `canAccept`, staff would see a child's invitation marked accepted with no grant behind it, and could work out that your veto refused them. `canAcceptInvite` runs your `refuseGrant` veto for the holder and every offered position first, the same way the accept path does: on the plugin's own request, signed in as the holder. It answers exactly `true` when every veto lets the grant through, and `false` for anything else, including a veto that throws, a holder it can't find or one from another collection. It never throws and writes nothing. Invitations then refuses with its one plain message, and the link stays unspent. Don't write your own age check here; use the helper, so the two can't drift apart.

**`grantFromInvite` refuses unless `canAcceptInvite` said yes first.** Invitations hands the same request to `canAccept` and then to `grant`, so a yes from `canAcceptInvite` is kept on that request, for that holder and those terms, and `grantFromInvite` needs it and uses it up. Use the same mapping from an offer to terms in both, as `termsOf` does above. **If you leave out `canAccept`, every grant is refused:** each invitation is recorded as accepted with no grant behind it, the same for every person, so the record says nothing about who your veto refused. Checked against Invitations 0.1.0 and the codes branch (PR #4), which both pass one request object to `canAccept` and `grant`.

**Calling it without Invitations.** Call `canAcceptInvite` and then `grantFromInvite` with the same `req`, and give the grant only when the first answers `true`. There is no option to skip the first step.

`grantFromInvite({ inviter, holder, position, req })` makes the grant **in the inviter's name** at the moment the offer is accepted, and the holder accepts it, in one transaction with a history row each. `position` takes the same terms as a new grant. It returns `{ grant: id }`.

Nothing is taken on trust from when the invitation was sent. Before anything is written it checks again:

1. `canGrant` for the inviter and these terms. Only an exact `true` passes, so an inviter who has lost the right since can't have the offer taken.
2. The inviter isn't the holder, unless you set `allowSelfGrant`.
3. Your `refuseGrant` veto for the holder, signed in as the holder. Only `null` or nothing goes ahead. A throw or any other answer is a no. It runs before any write, so `beforeGrant` never runs for a holder it refuses.

Each refusal, and an inviter or holder it can't find, throws the **same plain Forbidden**, built from the plugin's own request, with no reason. Nothing is written and no audit hook runs. Invitations then tells the person only that the offer was refused.

**Refusals that still leave an accepted record.** Invitations records the offer as accepted before it calls `grant`, so whenever `grant` refuses, staff see an accepted offer with no grant. Your veto can't cause that, because `canAcceptInvite` runs it first. These can:

- the inviter has lost `canGrant`, or is the holder (both about the sender);
- the holder already holds the position here;
- the terms are invalid, such as an unknown position, a scope the position doesn't take, or an end date already past;
- `canAccept` is missing, so no yes was kept (every grant refused);
- a failing `before` hook, or a database failure.

- **The inviter is an argument.** `req.user` is never taken as the inviter, and the inviter's account is read again by id, so fields passed with it count for nothing. `req` can have nobody signed in.
- **One users collection.** An inviter or holder passed as an object whose `collection` isn't the plugin's `users` is refused. Give Invitations the same users collection (`usersSlug`) as Positions.
- **Someone who already holds the position** gets the grant path's own 403, "That account already holds this position here.", after the three checks pass. Nothing is kept. Your `beforeGrant` hook may have run by then.
- **Transactions.** It opens one of its own on a fresh request and never joins the caller's, so a refusal or a failure leaves the Invitations answer as it was. With transactions off it refuses with the `transactions-required` marker before any check, unless you set `allowWithoutTransactions`. A failing `before` hook undoes the grant and the accept together. The `after` hooks run once the commit has gone through.
- **A grant outlives a rollback of yours.** Because it commits on its own, a grant stays if your own transaction around the Invitations answer is rolled back afterwards. Revoke it by hand if that happens.
- **With `allowWithoutTransactions` on**, nothing is rolled back: if the accept step fails (a failing `beforeAccept` hook, say), the grant is left pending in the inviter's name. The holder can accept it later, or you can revoke it.
- **No time floor.** Invitations owns timing and refusals to the person.
- **The scope.** `offer.target.relationTo` is a collection slug; map it to one of your `scopeKinds`.

**Tested:** against a real Payload with an in-memory MongoDB, with a made-up site (27 tests). **Not tested:** against the real Invitations plugin. The example above follows its `grant` and `canAccept` types in 0.1.0, and its source was read to check that one request reaches both, but the two have not been run together.

## Limits

Invites live in the separate Invitations plugin, `@extantape/payload-plugin-invitations`, so this plugin has no invite collections of its own (see Granting from an invitation). A verification step, expiry reminders and syncing a user's role list are not built. Expiry runs when the host calls `expireGrants`; until then the helpers already refuse an ended grant.

## License

MIT. Copyright (c) 2026 EXTANT APE. See `LICENSE`.

Contributions arrive as pull requests from `co/` branches in this repo. Only the owner merges.
