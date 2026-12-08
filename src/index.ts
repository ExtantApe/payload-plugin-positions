import type { Config, Payload, Plugin } from 'payload'

import { claimLast, guardWrites, keepNoCopy, mapDuplicateGrant, oneAtATime, positionParts } from './collection.js'
import { checkInviteOptions, inviteCollections, registerInvites } from './invites.js'
import type { PositionsOptions } from './types.js'

export { answerGrants, type AnsweredGrants, type GrantAnswers } from './answer.js'
export { expireGrants } from './expire.js'
export {
  addContact,
  claimInvite,
  confirmContact,
  CONFIRM_DAYS,
  createInvite,
  INVITE_DAYS,
  INVITE_TRIES,
  notifyHolder,
  pendingFor,
  removeContact,
  revokeInvite,
  type CreatedInvite,
  type CreateInviteArgs,
} from './invites.js'
export { hasPosition, inForce, MAX_ANSWERS, pendingOf, positionsOf, type HeldPosition, type HelperOptions } from './helpers.js'
export * from './types.js'

/**
 * Positions for Payload. A position is a scoped grant held in one collection, `position-grants`. The plugin knows
 * nothing about the host's records: the host names the position types and scope kinds, and decides who may grant.
 * With no `canGrant`, nobody can.
 */
/**
 * Asks the database for a transaction. An adapter with transactions off (such as Mongo with `transactionOptions: false`)
 * swaps `beginTransaction` for a no-op that returns null, so the answer is the only reliable test. A transaction that
 * was opened is rolled back at once.
 */
export async function checkTransactions(payload: Pick<Payload, 'db'>, allowWithoutTransactions?: boolean): Promise<void> {
  if (allowWithoutTransactions === true) return
  let id: unknown
  try {
    id = await payload.db.beginTransaction()
  } catch {
    id = null
  }
  if (id === null || id === undefined || id === false) {
    throw new Error(
      'positions: the database has transactions off, so a grant and its history row can’t stand or fall together. Turn transactions on, or set allowWithoutTransactions.',
    )
  }
  await payload.db.rollbackTransaction(id as never)
}

export const positions =
  (options: PositionsOptions): Plugin =>
  (config: Config): Config => {
    if (options.enabled === false) return config
    const users = options.users ?? config.admin?.user ?? 'users'
    if (typeof options.refuseGrant !== 'function' && options.refuseGrant !== false)
      throw new Error('positions: refuseGrant must be a function, or exactly false to say there is no veto. Nothing else turns it off.')
    // These loosen a safety rule, so a stray value such as the string 'false' must not turn one on.
    for (const name of ['allowWithoutTransactions', 'allowSelfGrant'] as const) {
      const value: unknown = options[name]
      if (value !== undefined && value !== true && value !== false) throw new Error(`positions: ${name} must be exactly true or false, or left out.`)
    }
    checkInviteOptions(options)
    const full = { ...options, users, positionTypes: options.positionTypes ?? [], scopeKinds: options.scopeKinds ?? [] }
    const { collections: added, rules } = positionParts(full)
    return {
      ...config,
      collections: [...(config.collections ?? []), ...added, ...inviteCollections(full, rules)],
      custom: { ...config.custom, positionsUsers: users },
      onInit: async (payload) => {
        await config.onInit?.(payload)
        mapDuplicateGrant(payload)
        guardWrites(payload)
        oneAtATime(payload)
        claimLast(payload as never)
        keepNoCopy(payload as never)
        registerInvites(payload, { opts: full, rules, users })
        await checkTransactions(payload, options.allowWithoutTransactions)
      },
    }
  }
