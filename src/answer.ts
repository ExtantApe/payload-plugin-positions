import { APIError, commitTransaction, createLocalReq, Forbidden, initTransaction, killTransaction, type Payload, type PayloadRequest } from 'payload'

import { holderOf, MAX_ANSWERS } from './helpers.js'
import { GRANTS, type PayloadLike } from './types.js'

export type GrantAnswers = {
  /** Pending grants to accept. */
  accept?: (string | number)[]
  /** Pending grants to decline. */
  decline?: (string | number)[]
}

export type AnsweredGrants = {
  accepted: (string | number)[]
  declined: (string | number)[]
}

const bad = (message: string) => new APIError(message, 400, undefined, true)
const tooMany = () => bad(`Answer at most ${MAX_ANSWERS} grants at a time.`)
const plain = (v: unknown) => (typeof v === 'string' && v.length > 0 && v.length <= 200) || (typeof v === 'number' && Number.isSafeInteger(v))

/** One list of ids, without repeats. Anything that isn't a list of plain ids is refused. */
function idsIn(value: unknown): (string | number)[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw bad('Give the grants as a list of ids.')
  // The length is checked first, so a huge list is never walked.
  if (value.length > MAX_ANSWERS) throw tooMany()
  if (!Array.from(value).every(plain)) throw bad('Give the grants as a list of ids.')
  return [...new Map((value as (string | number)[]).map((id) => [String(id), id])).values()]
}

/**
 * A holder accepts and declines several of their own pending grants in one transaction. Each one is the same update a
 * single accept or decline makes, as that user and with access rules on, so the veto, the audit hooks and the history
 * apply unchanged. Any refusal or failure undoes them all and throws what the single update threw.
 *
 * `user` must be the signed-in person (`req.user`): a bare id or no user is refused, so this never acts as server code.
 * Pass `req` to join its transaction, which the caller then commits. A throw rolls that transaction back, the caller's
 * own writes included, so let the error through and write nothing more with that request.
 */
export async function answerGrants(
  payload: PayloadLike,
  user: unknown,
  answers: GrantAnswers,
  options: { req?: PayloadRequest } = {},
): Promise<AnsweredGrants> {
  const p = ('payload' in payload ? payload.payload : payload) as Payload
  const req = options.req ?? (await createLocalReq({}, p))
  const signedInAs = req.user
  try {
    const me = user && typeof user === 'object' ? holderOf(p, user) : null
    if (me === null) throw new Forbidden(req.t)
    // A request signed in as someone else can't answer for this holder.
    if (req.user && String(holderOf(p, req.user)) !== String(me)) throw new Forbidden(req.t)

    const accept = idsIn(answers?.accept)
    const decline = idsIn(answers?.decline)
    const all = [...accept, ...decline]
    if (all.length > MAX_ANSWERS) throw tooMany()
    if (new Set(all.map(String)).size !== all.length) throw bad('A grant can’t be both accepted and declined.')
    if (all.length === 0) return { accepted: [], declined: [] }

    const started = await initTransaction(req)
    const transaction = await req.transactionID
    // All or nothing needs a transaction, so `allowWithoutTransactions` doesn't open this up.
    if (!transaction) throw new APIError('This can’t be done right now.', 403, { refusal: 'transactions-required' }, true)
    if (!req.user) req.user = user as PayloadRequest['user']

    // Only the person's own pending grants. Someone who may revoke could otherwise "decline" another person's here.
    // Another person's id, an unknown one and one already answered or revoked all get the same answer.
    const own = await p.find({
      collection: GRANTS as never,
      // The ids are matched here, not in the query, so a badly formed one can't turn into a database error.
      where: { and: [{ holder: { equals: me } }, { status: { equals: 'pending' } }] },
      pagination: false,
      depth: 0,
      overrideAccess: true,
      req,
    })
    const found = new Set(own.docs.map((d) => String((d as { id: unknown }).id)))
    if (!all.every((id) => found.has(String(id)))) throw new Forbidden(req.t)

    // Accepts go first, so a veto stops the call before any decline has run its hooks.
    for (const [ids, status] of [[accept, 'active'], [decline, 'revoked']] as const) {
      for (const id of ids) {
        await p.update({ collection: GRANTS as never, id: id as never, data: { status } as never, depth: 0, overrideAccess: false, req })
        // A hook of the host's that fails a database call and carries on takes the transaction with it. Stop there,
        // so the rest isn't saved one by one outside it.
        if ((await req.transactionID) !== transaction) throw new Forbidden(req.t)
      }
    }
    if (started) await commitTransaction(req)
    return { accepted: accept, declined: decline }
  } catch (error) {
    await killTransaction(req)
    throw error
  } finally {
    req.user = signedInAs
  }
}
