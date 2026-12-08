import type { PayloadRequest } from 'payload'

import { stillIn } from './collection.js'
import { GRANTS, type PayloadLike } from './types.js'

/**
 * Marks every active or paused grant whose end date has passed as expired, running the expiry audit hooks for each.
 * Call it from a job or a schedule. The helpers already ignore a grant past its end date, so a late sweep only delays
 * the record and its audit entry, never the refusal. Returns how many grants were expired; a grant that fails is
 * left for the next run.
 *
 * A `req` that holds a transaction is the exception: a failure rolls that transaction back, the earlier expiries
 * included, so the sweep stops there and throws.
 */
export async function expireGrants(payload: PayloadLike, options: { at?: Date; req?: PayloadRequest } = {}): Promise<number> {
  const p = 'payload' in payload ? payload.payload : payload
  const at = (options.at ?? new Date()).toISOString()
  const due = await p.find({
    collection: GRANTS as never,
    where: { and: [{ status: { in: ['pending', 'active', 'paused'] } }, { endsAt: { less_than_equal: at } }] },
    pagination: false,
    depth: 0,
    overrideAccess: true,
    req: options.req,
  })
  // The caller's own transaction, when there is one. Without it each expiry is saved on its own.
  const transaction = await options.req?.transactionID
  let done = 0
  for (const grant of due.docs as unknown as { id: string | number }[]) {
    try {
      await p.update({ collection: GRANTS as never, id: grant.id, data: { status: 'expired' } as never, overrideAccess: true, req: options.req })
      if (transaction) await stillIn(options.req!, transaction)
      done += 1
    } catch (error) {
      if (transaction) throw error
      p.logger.error(`positions: couldn't expire grant ${String(grant.id)}: ${(error as Error).message}`)
    }
  }
  return done
}
