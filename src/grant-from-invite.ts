import { commitTransaction, createLocalReq, Forbidden, initTransaction, killTransaction, type Payload, type PayloadRequest } from 'payload'

import { holdAfterHooks, stillIn, transactionsRequired, type PositionRules } from './collection.js'
import { idOf } from './helpers.js'
import { GRANTS, type PositionGrant } from './types.js'

/** What the grant gives: the same terms a new grant takes. */
export type InviteTerms = {
  position: string
  scopeKind?: string | null
  scopeId?: string | number | null
  startsAt?: string | null
  endsAt?: string | null
}

export type GrantFromInviteArgs = {
  /** The account that sent the invitation, as an id or as `{ id }`. Only the id is used; the account is read again. */
  inviter: string | number | { id: string | number } | null | undefined
  /** The account taking the offer, as an id or as `{ id }`. */
  holder: string | number | { id: string | number }
  /** The grant's terms. */
  position: InviteTerms
  /** The request the offer is being answered on. Its signed-in user, if any, is never taken as the inviter. */
  req: PayloadRequest
}

type Runtime = { rules: PositionRules; users: string; allowSelfGrant: boolean; allowWithoutTransactions: boolean }
const runtimes = new WeakMap<object, Runtime>()

/** Called from the plugin's start-up. Without it `grantFromInvite` refuses. */
export function registerGrantFromInvite(payload: Payload, rt: Runtime): void {
  runtimes.set(payload, rt)
}

const setUser = (req: PayloadRequest, user: unknown) => {
  ;(req as { user: unknown }).user = user
}

/** An account's id, or null. An object naming another collection than the plugin's users is null too. */
const accountId = (value: unknown, users: string): string | number | null => {
  if (value && typeof value === 'object') {
    const collection = (value as { collection?: unknown }).collection
    if (collection !== undefined && collection !== users) return null
  }
  return idOf(value)
}

const termsOf = (p: InviteTerms) => ({ position: p.position, scopeKind: p.scopeKind ?? null, scopeId: p.scopeId ?? null, startsAt: p.startsAt ?? null, endsAt: p.endsAt ?? null })

/**
 * The yeses `canAcceptInvite` gave, per caller's request: one entry per holder and terms. Only a yes is recorded, so an
 * entry is the answer itself. `grantFromInvite` needs one on the same request and uses it up.
 */
const yeses = new WeakMap<object, Set<string>>()
const yesKey = (holderId: string | number, t: ReturnType<typeof termsOf>) =>
  JSON.stringify([String(holderId), t.position, t.scopeKind, t.scopeId === null ? null : String(t.scopeId), t.startsAt, t.endsAt])
function takeYes(req: object, holderId: string | number, terms: ReturnType<typeof termsOf>): boolean {
  const key = yesKey(holderId, terms)
  const yes = yeses.get(req)
  if (!yes?.has(key)) return false
  yes.delete(key)
  return true
}

/**
 * The host's veto for the holder, asked as the accept path asks it: on the plugin's own request, signed in as the holder.
 * True only when it lets the grant through. A throw or any answer but null or nothing is false, and the reason is dropped.
 */
async function vetoAllows(rt: Runtime, work: PayloadRequest, holder: object, holderId: string | number, terms: ReturnType<typeof termsOf>, inviterId: string | number | null): Promise<boolean> {
  setUser(work, holder)
  try {
    await rt.rules.vetoed(work, { ...terms, holder: holderId, status: 'pending', grantedBy: inviterId } as unknown as PositionGrant, 'grant')
    return true
  } catch {
    return false
  }
}

export type CanAcceptInviteArgs = {
  /** The account taking the offers, as an id or as `{ id }`. */
  holder: string | number | { id: string | number }
  /** The terms of each position offered, as `grantFromInvite` will get them. */
  positions: InviteTerms[]
  /** The account that sent the invitation, if known. The veto sees it as the grant's `grantedBy`. */
  inviter?: string | number | { id: string | number } | null
  req: PayloadRequest
}

/**
 * The body of a host's `canAccept` for Invitations offers of positions. It runs the host's `refuseGrant` veto for the
 * holder and each position, the same way the accept path does, before Invitations spends the link or records an answer.
 * Exactly `true` when every veto lets the grant through. `false` for anything else: a veto that throws, a holder it can't
 * find or from another collection, no positions, or a plugin that wasn't started. It never throws and writes nothing.
 */
export async function canAcceptInvite(args: CanAcceptInviteArgs): Promise<boolean> {
  try {
    const payload = args?.req?.payload
    const rt = payload ? runtimes.get(payload) : undefined
    if (!payload || !rt) return false
    const holderId = accountId(args.holder, rt.users)
    const hasInviter = args.inviter !== undefined && args.inviter !== null
    const inviterId = hasInviter ? accountId(args.inviter, rt.users) : null
    const list: unknown = args.positions
    if (holderId === null || (hasInviter && inviterId === null)) return false
    if (!Array.isArray(list) || list.length === 0 || list.some((p) => !p || typeof p !== 'object')) return false
    const work = (await createLocalReq({}, payload)) as PayloadRequest
    const holderDoc = await payload.findByID({ collection: rt.users as never, id: holderId as never, depth: 0, overrideAccess: true, req: work }).catch(() => null)
    if (!holderDoc) return false
    const holder = { ...(holderDoc as object), collection: rt.users }
    const all = (list as InviteTerms[]).map(termsOf)
    for (const terms of all) if (!(await vetoAllows(rt, work, holder, holderId, terms, inviterId))) return false
    // The yes is kept on the caller's request, which Invitations hands to `grant` next, so `grantFromInvite` can require it.
    let yes = yeses.get(args.req)
    if (!yes) yeses.set(args.req, (yes = new Set()))
    for (const terms of all) yes.add(yesKey(holderId, terms))
    return true
  } catch {
    return false
  }
}

/**
 * The body of a host's `grant` function for an Invitations offer of a position. It makes the grant in the inviter's name
 * at the moment the offer is accepted, and the holder accepts it, in one transaction of its own with a history row each.
 *
 * It refuses unless `canAcceptInvite` said yes on this same request, for this holder and these terms, and uses that yes
 * up. Invitations passes one request to `canAccept` and then `grant`, so a host that leaves out `canAccept` gets every
 * grant refused. Called without Invitations, call `canAcceptInvite` first with the same `req`.
 *
 * Nothing is trusted from the time the invitation was sent. Before anything is written it checks, again: that `canGrant`
 * answers exactly `true` for the inviter and these terms; that the inviter isn't the holder (unless the host set
 * `allowSelfGrant`); and the host's `refuseGrant` veto for the holder, where only `null` or nothing goes ahead. Each of
 * these refusals, and an inviter or holder that can't be found, is the same plain Forbidden with no reason.
 *
 * A holder who already holds the position here gets the grant path's own refusal, "That account already holds this
 * position here.", and nothing is kept. With no transaction to open it refuses with the `transactions-required` marker
 * before any check, unless the host set `allowWithoutTransactions`. It never joins the caller's transaction, so a
 * refusal or a failure here leaves the caller's work as it was. Timing is the Invitations plugin's to own.
 */
export async function grantFromInvite(args: GrantFromInviteArgs): Promise<{ grant: string | number }> {
  const req = args?.req
  const payload = req?.payload
  const rt = payload ? runtimes.get(payload) : undefined
  if (!payload) throw new Forbidden()
  // A request of the plugin's own, so neither the caller's user, its language nor its transaction is used.
  const work = (await createLocalReq({}, payload)) as PayloadRequest
  const no = () => new Forbidden(work.t)
  if (!rt) throw no()
  let inviterId: string | number | null
  let holderId: string | number | null
  let terms: ReturnType<typeof termsOf>
  try {
    inviterId = accountId(args.inviter, rt.users)
    holderId = accountId(args.holder, rt.users)
    const p = args.position
    if (inviterId === null || holderId === null || !p || typeof p !== 'object') throw no()
    terms = termsOf(p)
  } catch {
    // Whatever the arguments threw (a getter, say), the answer is the plain refusal.
    throw no()
  }

  try {
    await initTransaction(work)
    const transaction = await work.transactionID
    // First, so an answer about transactions says nothing about the holder.
    if (!transaction && !rt.allowWithoutTransactions) {
      payload.logger.error('positions: refusing a grant from an invitation because the database has transactions off. Turn them on, or set allowWithoutTransactions.')
      throw transactionsRequired()
    }
    // Only after canAcceptInvite said yes on this same request, for this holder and these terms. Used once.
    if (!takeYes(req, holderId, terms)) throw no()

    const find = (id: string | number) => payload.findByID({ collection: rt.users as never, id: id as never, depth: 0, overrideAccess: true, req: work }).catch(() => null)
    const inviterDoc = await find(inviterId)
    const holderDoc = await find(holderId)
    if (!inviterDoc || !holderDoc) throw no()
    const inviter = { ...(inviterDoc as object), collection: rt.users }
    const holder = { ...(holderDoc as object), collection: rt.users }

    // 1. The inviter may make this grant now. Only an exact `true` passes.
    setUser(work, inviter)
    if (!(await rt.rules.canGrant(work, { data: { ...terms, holder: holderId } as Partial<PositionGrant>, change: 'grant' }))) throw no()
    // 2. Not their own account, unless the host opted in.
    if (!rt.allowSelfGrant && String(inviterId) === String(holderId)) throw no()
    // 3. The host's veto, signed in as the holder as at an accept, so no hook runs for a holder it refuses.
    if (!(await vetoAllows(rt, work, holder, holderId, terms, inviterId))) throw no()

    // The grant path itself: made by the inviter (canGrant and the self-grant rule asked once more), accepted by the holder
    // (the veto asked once more), each with its history row and audit hooks.
    let id!: string | number
    const grantAndAccept = async () => {
      setUser(work, inviter)
      const made = (await payload.create({ collection: GRANTS as never, data: { ...terms, holder: holderId } as never, depth: 0, overrideAccess: false, req: work })) as unknown as { id: string | number }
      setUser(work, holder)
      await payload.update({ collection: GRANTS as never, id: made.id as never, data: { status: 'active' } as never, depth: 0, overrideAccess: false, req: work })
      id = made.id
    }
    // Without a transaction (allowWithoutTransactions) there is nothing to hold the after hooks for: they run as each step is saved.
    if (!transaction) {
      await grantAndAccept()
      return { grant: id }
    }
    // The after hooks wait until the commit has gone through, so nothing is announced for a grant that was undone.
    const after = await holdAfterHooks(work, transaction, async () => {
      await grantAndAccept()
      await stillIn(work, transaction)
    })
    await commitTransaction(work)
    for (const hook of after) await hook()
    return { grant: id }
  } catch (error) {
    await killTransaction(work)
    throw error
  }
}
