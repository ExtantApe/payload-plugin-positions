import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

import {
  APIError,
  commitTransaction,
  createLocalReq,
  Forbidden,
  initTransaction,
  killTransaction,
  type CollectionBeforeOperationHook,
  type CollectionConfig,
  type Payload,
  type PayloadRequest,
} from 'payload'

import { holdAfterHooks, stillIn, type PositionRules } from './collection.js'
import { holderOf, idOf, pendingOf, type HeldPosition } from './helpers.js'
import {
  CONTACTS,
  GRANTS,
  INVITES,
  type InviteAuditEvent,
  type InviteAuditName,
  type InviteView,
  type PositionGrant,
  type PositionMail,
  type PositionsOptions,
} from './types.js'

/** How long an invite stays open, and how many wrong codes end it. */
export const INVITE_DAYS = 30
export const INVITE_TRIES = 5
/** How long a contact confirmation link works. */
export const CONFIRM_DAYS = 7
const DAY = 86_400_000
const ABOUT = ['offered', 'ending', 'ended'] as const

const refuse = (message: string) => new APIError(message, 403, undefined, true)
const transactionsRequired = () => new APIError('This can’t be done right now.', 403, { refusal: 'transactions-required' }, true)

// ---------------------------------------------------------------------------------------------------------
// Codes
// ---------------------------------------------------------------------------------------------------------

/**
 * A code is a selector (80 random bits, used to find the row) and a secret (160 random bits, stored only as a keyed
 * hash). Both are written in base32, 48 letters in all, shown in groups of four.
 */
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'
const SELECTOR_LETTERS = 16
const SECRET_LETTERS = 32
function base32(bytes: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31]
  return out
}
const newCode = () => {
  const selector = base32(randomBytes(10))
  const secret = base32(randomBytes(20))
  return { selector, secret, code: `${selector}${secret}`.match(/.{4}/g)!.join('-') }
}
/** A placeholder no real selector can equal, so a malformed code still runs the same lookup. */
const NO_SELECTOR = '-'.repeat(SELECTOR_LETTERS)
/** Reads a code as typed: any case, with spaces and dashes anywhere. Anything else gives no selector. */
function parseCode(input: unknown): { selector: string; secret: string } {
  if (typeof input !== 'string' || input.length > 200) return { selector: NO_SELECTOR, secret: '' }
  const letters = input.toLowerCase().replace(/[\s-]/g, '')
  if (!/^[a-z2-7]{48}$/.test(letters)) return { selector: NO_SELECTOR, secret: letters }
  return { selector: letters.slice(0, SELECTOR_LETTERS), secret: letters.slice(SELECTOR_LETTERS) }
}

/**
 * The one place a code is hashed and compared. Every claim and confirmation calls each exactly once, whether the code
 * is unknown, malformed, wrong or right, so the work done doesn't say which. Exported for the tests to count calls.
 */
export const secretWork = {
  hash: (key: Buffer, purpose: string, selector: string, secret: string): Buffer => createHmac('sha256', key).update(`${purpose}\0${selector}\0${secret}`).digest(),
  equal: (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b),
}
/** Compared against when there is no row, so the comparison still runs. */
const DUMMY = randomBytes(32)
const storedHash = (hex: unknown) => (typeof hex === 'string' && /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : DUMMY)

const normalEmail = (v: unknown): string | null => {
  if (typeof v !== 'string') return null
  const e = v.trim().toLowerCase()
  return e.length <= 254 && /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(e) ? e : null
}
const emailHash = (key: Buffer, email: string) => createHmac('sha256', key).update(`email\0${email}`).digest()

// ---------------------------------------------------------------------------------------------------------
// The runtime: what the helpers need from the plugin's setup, kept per Payload instance
// ---------------------------------------------------------------------------------------------------------

type Runtime = { opts: PositionsOptions; rules: PositionRules; users: string; key: Buffer; floor: number }
const runtimes = new WeakMap<object, Runtime>()

/** Called from the plugin's start-up. Without it every invite and contact helper refuses. */
export function registerInvites(payload: Payload, rt: Omit<Runtime, 'key' | 'floor'>): void {
  const key = createHash('sha256').update(`positions-codes\0${String(payload.secret)}`).digest()
  runtimes.set(payload, { ...rt, key, floor: rt.opts.refusalFloorMs ?? 250 })
}
const runtimeOf = (req: PayloadRequest | undefined) => (req?.payload ? runtimes.get(req.payload) : undefined)

/** Checks the invite options at setup. A stray value must not turn something on or off. */
export function checkInviteOptions(opts: PositionsOptions): void {
  if (opts.sendMail !== undefined && typeof opts.sendMail !== 'function') throw new Error('positions: sendMail must be a function, or left out.')
  const floor: unknown = opts.refusalFloorMs
  if (floor !== undefined && (typeof floor !== 'number' || !Number.isFinite(floor) || floor < 0 || floor > 60_000))
    throw new Error('positions: refusalFloorMs must be a number of milliseconds from 0 to 60000, or left out.')
}

// ---------------------------------------------------------------------------------------------------------
// Writes: only the plugin, one write per mark, always in a transaction
// ---------------------------------------------------------------------------------------------------------

type Mark = { collection: string; operation: 'create' | 'update' | 'delete'; used: boolean }
/** Module-private: only code in this file can open a mark, and each mark lets exactly one write through. */
const pluginWrite = new AsyncLocalStorage<Mark>()
const READS = new Set(['read', 'count', 'readDistinct', 'find', 'findByID', 'findDistinct'])
const onlyPlugin =
  (slug: string): CollectionBeforeOperationHook =>
  ({ operation }) => {
    if (READS.has(operation)) return
    const mark = pluginWrite.getStore()
    if (!mark || mark.used || mark.collection !== slug || mark.operation !== operation) throw refuse('Only the plugin writes this collection.')
    mark.used = true
  }
const write = <T>(collection: string, operation: Mark['operation'], work: () => Promise<T>) => pluginWrite.run({ collection, operation, used: false }, work)
const needTransaction = async ({ req }: { req: PayloadRequest }) => {
  if (!(await req.transactionID)) throw transactionsRequired()
}

/** A fresh request for the plugin's own work, so nothing it does touches the caller's request, context or transaction. */
const childReq = async (payload: Payload, user: unknown) => (await createLocalReq(user ? { user: user as never } : {}, payload)) as PayloadRequest
const setUser = (req: PayloadRequest, user: unknown) => {
  ;(req as { user: unknown }).user = user
}

/**
 * Runs `work` in a transaction of its own on `req`, a request the plugin made. The `after` audit hooks of grant changes
 * made inside wait, and are handed back to run once the commit has gone through. Any failure rolls everything back.
 */
async function inTransaction<T>(req: PayloadRequest, work: () => Promise<T>): Promise<{ value: T; after: (() => Promise<void>)[] }> {
  try {
    await initTransaction(req)
    const transaction = await req.transactionID
    if (!transaction) throw transactionsRequired()
    let value!: T
    const after = await holdAfterHooks(req, transaction, async () => {
      value = await work()
      await stillIn(req, transaction)
    })
    await commitTransaction(req)
    return { value, after }
  } catch (error) {
    await killTransaction(req)
    throw error
  }
}

async function runHook(rt: Runtime, name: string, event: Omit<InviteAuditEvent, 'phase'>, phase: 'before' | 'after'): Promise<void> {
  const hook = (rt.opts.audit as Record<string, ((e: InviteAuditEvent) => unknown) | undefined> | undefined)?.[name]
  if (!hook) return
  try {
    await hook({ ...event, phase })
  } catch (error) {
    if (phase === 'before') throw refuse('This change can’t be recorded right now, so it wasn’t made.')
    event.req.payload.logger.error(`positions: the ${event.event} audit hook failed: ${(error as Error | null)?.message ?? String(error)}`)
  }
}
const hookNames: Record<InviteAuditName, string> = { invite: 'Invite', claim: 'Claim', inviteRevoked: 'InviteRevoked', contactConfirmed: 'ContactConfirmed' }
const before = (rt: Runtime, e: Omit<InviteAuditEvent, 'phase'>) => runHook(rt, `before${hookNames[e.event]}`, e, 'before')
const after = (rt: Runtime, e: Omit<InviteAuditEvent, 'phase'>) => runHook(rt, `after${hookNames[e.event]}`, e, 'after')

/** Only an exact `true` from the host's sendMail counts as sent. */
async function sent(rt: Runtime, mail: PositionMail): Promise<boolean> {
  if (typeof rt.opts.sendMail !== 'function') return false
  try {
    return (await rt.opts.sendMail(mail)) === true
  } catch {
    return false
  }
}

type InviteRow = {
  id: string | number
  kind: 'code' | 'email'
  selector: string
  codeHash: string
  emailHash?: string | null
  position: string
  scopeKind?: string | null
  scopeId?: string | null
  startsAt?: string | null
  endsAt?: string | null
  expiresAt: string
  triesLeft: number
  status: InviteView['status']
  createdBy?: unknown
  claimedBy?: unknown
  grant?: string | null
}
const view = (row: InviteRow): InviteView => ({
  id: row.id,
  kind: row.kind,
  position: row.position,
  scopeKind: row.scopeKind ?? null,
  scopeId: row.scopeId ?? null,
  startsAt: row.startsAt ?? null,
  endsAt: row.endsAt ?? null,
  expiresAt: row.expiresAt,
  status: row.status,
  createdBy: idOf(row.createdBy),
  claimedBy: idOf(row.claimedBy),
  grant: row.grant ?? null,
})
const openNow = (row: { status?: unknown; expiresAt?: unknown; triesLeft?: unknown } | undefined, now: number) =>
  !!row && row.status === 'open' && typeof row.triesLeft === 'number' && row.triesLeft > 0 && Date.parse(String(row.expiresAt)) > now

/**
 * Spends one try on a row after a wrong code, as a single compare-and-set, so wrong codes arriving together spend one
 * try each. It writes outside any transaction, so the try stays spent although the claim is refused. The last try
 * closes the row: an invite becomes `expired`, a contact token stops working.
 */
async function spendTry(payload: Payload, collection: string, id: string | number, closed: Record<string, unknown>): Promise<void> {
  for (let attempt = 0; attempt < INVITE_TRIES + 2; attempt += 1) {
    const now = (await payload.db.findOne({ collection: collection as never, where: { id: { equals: id } } })) as { triesLeft?: number } | null
    const n = now?.triesLeft
    if (typeof n !== 'number' || n <= 0) return
    const data = { triesLeft: n - 1, ...(n - 1 === 0 ? closed : {}) }
    const done = await payload.db.updateOne({ collection: collection as never, where: { and: [{ id: { equals: id } }, { triesLeft: { equals: n } }] }, data: data as never })
    if (done) return
  }
}

/** Waits until the refusal floor has passed, then throws the one refusal every caller gets. */
async function refusal(rt: Runtime | undefined, req: PayloadRequest | undefined, startedAt: number): Promise<never> {
  const wait = (rt?.floor ?? 250) - (performance.now() - startedAt)
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  throw new Forbidden(req?.t)
}
/** Logs a failure that wasn't a refusal, without the code, names or addresses, then refuses like any other. */
const logged = (req: PayloadRequest | undefined, what: string, error: unknown) => {
  if (error instanceof APIError || !req?.payload) return
  req.payload.logger.error(`positions: ${what} failed: ${(error as Error | null)?.name ?? 'error'}`)
}

/** The signed-in person, only when `user` is that same person. The object passed as `user` never signs anyone in. */
function caller(rt: Runtime, req: PayloadRequest, user: unknown): (Record<string, unknown> & { id: string | number; collection?: string }) | null {
  const me = rt.rules.signedIn(req)
  if (!me || !user || typeof user !== 'object') return null
  const given = holderOf(req.payload, user)
  return given !== null && String(given) === String(me.id) ? me : null
}

// ---------------------------------------------------------------------------------------------------------
// Invites
// ---------------------------------------------------------------------------------------------------------

export type CreateInviteArgs = {
  position: string
  scopeKind?: string | null
  scopeId?: string | null
  startsAt?: string | null
  endsAt?: string | null
  /** Makes an email invite: the code goes to this address through `sendMail`, and only that address's owner can claim it. */
  email?: string
  /** A request signed in as someone `canGrant` allows. */
  req: PayloadRequest
}
export type CreatedInvite = { id: string | number; kind: 'code' | 'email'; expiresAt: string; code?: string }

/**
 * Makes an invite to a position for someone who has no grant yet. A code invite gives the code back once, here, to hand
 * on; whoever claims it with the code gets the grant. An email invite sends the code to the address through the host's
 * `sendMail` and never hands it back; only someone with that address confirmed as a contact can claim it. Needs a
 * signed-in person whom `canGrant` allows (`change: 'invite'`, `holder: null`). Open for 30 days, five wrong tries.
 */
export async function createInvite(args: CreateInviteArgs): Promise<CreatedInvite> {
  const req = args?.req
  const rt = runtimeOf(req)
  if (!rt || !req) throw new Forbidden(req?.t)
  const me = rt.rules.signedIn(req)
  if (!me) throw new Forbidden(req.t)
  const now = Date.now()
  const terms: Record<string, unknown> = { position: args.position, scopeKind: args.scopeKind ?? null, scopeId: args.scopeId ?? null, startsAt: args.startsAt ?? null, endsAt: args.endsAt ?? null }
  rt.rules.checkTerms(terms, now)
  if (!(await rt.rules.canGrant(req, { data: terms as Partial<PositionGrant>, change: 'invite' }))) throw new Forbidden(req.t)
  let email: string | null = null
  if (args.email !== undefined) {
    email = normalEmail(args.email)
    if (!email) throw refuse('That email address isn’t valid.')
    if (typeof rt.opts.sendMail !== 'function') throw refuse('Email invites need the sendMail option.')
  }
  const { selector, secret, code } = newCode()
  const expiresAt = new Date(now + INVITE_DAYS * DAY).toISOString()
  const work = await childReq(req.payload, req.user)
  const kind = email ? 'email' : 'code'
  const { value: row, after: waiting } = await inTransaction(work, async () => {
    const data = {
      kind,
      selector,
      codeHash: secretWork.hash(rt.key, 'invite', selector, secret).toString('hex'),
      emailHash: email ? emailHash(rt.key, email).toString('hex') : null,
      ...terms,
      expiresAt,
      triesLeft: INVITE_TRIES,
      status: 'open',
      createdBy: me.id,
    }
    const draft = { ...data, id: '' } as unknown as InviteRow
    await before(rt, { event: 'invite', invite: view(draft), by: rt.rules.actor(work), req: work })
    const made = (await write(INVITES, 'create', () => req.payload.create({ collection: INVITES as never, data: data as never, depth: 0, overrideAccess: true, req: work }))) as unknown as InviteRow
    if (email) {
      const ok = await sent(rt, { to: email, kind: 'invite', code, position: made.position, scopeKind: made.scopeKind ?? null, scopeId: made.scopeId ?? null, expiresAt, req: work })
      if (!ok) throw refuse('The invite email couldn’t be sent, so no invite was made.')
    }
    return made
  })
  for (const hook of waiting) await hook()
  await after(rt, { event: 'invite', invite: view(row), by: rt.rules.actor(work), req: work })
  return { id: row.id, kind, expiresAt, ...(email ? {} : { code }) }
}

/**
 * Ends an open invite. Needs a signed-in person whom `canRevoke` allows (`change: 'revokeInvite'`, `id` the invite).
 * Claimed, revoked and expired invites can't be revoked.
 */
export async function revokeInvite(args: { invite: string | number; req: PayloadRequest }): Promise<void> {
  const req = args?.req
  const rt = runtimeOf(req)
  if (!rt || !req) throw new Forbidden(req?.t)
  const me = rt.rules.signedIn(req)
  if (!me) throw new Forbidden(req.t)
  const id = args.invite
  if (!((typeof id === 'string' && id.length > 0 && id.length <= 200) || (typeof id === 'number' && Number.isSafeInteger(id)))) throw new Forbidden(req.t)
  const read = await childReq(req.payload, null)
  const found = (await req.payload.find({ collection: INVITES as never, where: { id: { equals: id } }, limit: 1, pagination: false, depth: 0, overrideAccess: true, req: read }).catch(() => ({ docs: [] }))).docs[0] as unknown as InviteRow | undefined
  if (!found) throw new Forbidden(req.t)
  const terms = { position: found.position, scopeKind: found.scopeKind ?? null, scopeId: found.scopeId ?? null, startsAt: found.startsAt ?? null, endsAt: found.endsAt ?? null }
  if (!(await rt.rules.canRevoke(req, { id: found.id, data: terms as Partial<PositionGrant>, change: 'revokeInvite' }))) throw new Forbidden(req.t)
  if (found.status !== 'open') throw refuse('This invite is no longer open.')
  const work = await childReq(req.payload, req.user)
  const revokedAt = new Date().toISOString()
  await inTransaction(work, async () => {
    await before(rt, { event: 'inviteRevoked', invite: view(found), by: rt.rules.actor(work), req: work })
    const done = await req.payload.db.updateOne({
      collection: INVITES as never,
      where: { and: [{ id: { equals: found.id } }, { status: { equals: 'open' } }] },
      data: { status: 'revoked', revokedBy: me.id, revokedAt } as never,
      req: work,
    })
    if (!done) throw refuse('This invite is no longer open.')
  })
  await after(rt, { event: 'inviteRevoked', invite: { ...view(found), status: 'revoked' }, by: rt.rules.actor(work), req: work })
}

/**
 * Claims an invite for the signed-in person and accepts the grant it makes, in one transaction. Call it from your own
 * route, after your own checks (an age check, for one). In order: the invite is open and not past its date, it has tries
 * left (a wrong code spends one), the person is the one it was meant for (for an email invite, they have that address
 * confirmed as a contact for the position), the host's `refuseGrant` veto, and then the grant is made by the inviter
 * (with `canGrant` asked again) and accepted by the person, with history rows for both.
 *
 * Every refusal is the same 403 Forbidden, with the same body, and takes at least `refusalFloorMs`. It never says why:
 * not to a vetoed holder, not for a wrong, used or unknown code. The caller's request is left as it was; the claim runs
 * on a request of its own and never joins the caller's transaction.
 */
export async function claimInvite(args: { code?: unknown; token?: unknown; user: unknown; req: PayloadRequest }): Promise<{ grant: string | number }> {
  const startedAt = performance.now()
  const req = args?.req
  const rt = runtimeOf(req)
  const { selector, secret } = parseCode(args?.code ?? args?.token)
  try {
    const payload = req?.payload
    // The lookup, the hash and the comparison run for every code, before anything else is decided.
    const read = payload && rt ? await childReq(payload, null) : null
    const row = read
      ? ((await payload!.find({ collection: INVITES as never, where: { selector: { equals: selector } }, limit: 1, pagination: false, depth: 0, overrideAccess: true, req: read })).docs[0] as unknown as InviteRow | undefined)
      : undefined
    const right = secretWork.equal(secretWork.hash(rt?.key ?? DUMMY, 'invite', selector, secret), storedHash(row?.codeHash))
    if (!rt || !req || !payload || !row) return await refusal(rt, req, startedAt)
    const me = caller(rt, req, args.user)
    if (!me) return await refusal(rt, req, startedAt)
    if (!openNow(row, Date.now())) return await refusal(rt, req, startedAt)
    if (!right) {
      await spendTry(payload, INVITES, row.id, { status: 'expired' })
      return await refusal(rt, req, startedAt)
    }
    // The person it was meant for. An email invite needs that address confirmed as this person's contact for the position.
    if (row.kind === 'email') {
      const contact = (await payload.find({
        collection: CONTACTS as never,
        where: { and: [{ holder: { equals: me.id } }, { position: { equals: row.position } }, { confirmedAt: { exists: true } }] },
        limit: 1,
        pagination: false,
        depth: 0,
        overrideAccess: true,
        req: read!,
      })).docs[0] as unknown as { address?: string; confirmedAt?: string | null } | undefined
      const address = contact?.confirmedAt ? normalEmail(contact.address) : null
      const match = address !== null && secretWork.equal(emailHash(rt.key, address), storedHash(row.emailHash))
      if (!match) return await refusal(rt, req, startedAt)
    } else if (row.kind !== 'code') return await refusal(rt, req, startedAt)
    const terms = { position: row.position, scopeKind: row.scopeKind ?? null, scopeId: row.scopeId ?? null, startsAt: row.startsAt ?? null, endsAt: row.endsAt ?? null }
    // The veto, before anything is written or any hook runs, so a refused person leaves no trace at all.
    const claimer = { ...me }
    const work = await childReq(payload, claimer)
    await rt.rules.vetoed(work, { ...terms, holder: me.id, status: 'pending', grantedBy: idOf(row.createdBy) } as PositionGrant, 'grant')
    // The grant is made by the inviter, so `canGrant` and the self-grant rule are asked again, now with the holder known.
    const inviterId = idOf(row.createdBy)
    if (inviterId === null) return await refusal(rt, req, startedAt)
    const inviterDoc = await payload.findByID({ collection: rt.users as never, id: inviterId as never, depth: 0, overrideAccess: true, req: read! }).catch(() => null)
    if (!inviterDoc) return await refusal(rt, req, startedAt)
    const inviter = { ...(inviterDoc as object), collection: rt.users }
    // Asked here as well as by the grant itself, so the claim hooks never run for a claim these would refuse.
    if (rt.opts.allowSelfGrant !== true && String(inviterId) === String(me.id)) return await refusal(rt, req, startedAt)
    const asInviter = await childReq(payload, inviter)
    if (!(await rt.rules.canGrant(asInviter, { data: { ...terms, holder: me.id } as Partial<PositionGrant>, change: 'grant' }))) return await refusal(rt, req, startedAt)
    const claimedAt = new Date().toISOString()
    const { value: grantId, after: waiting } = await inTransaction(work, async () => {
      // Taken first: of two claims at once, only one finds the invite still open.
      const taken = await payload.db.updateOne({
        collection: INVITES as never,
        where: { and: [{ id: { equals: row.id } }, { status: { equals: 'open' } }] },
        data: { status: 'claimed', claimedBy: me.id, claimedAt } as never,
        req: work,
      })
      if (!taken) throw new Forbidden(work.t)
      await before(rt, { event: 'claim', invite: view(row), by: rt.rules.actor(work), req: work })
      setUser(work, inviter)
      const made = (await payload.create({ collection: GRANTS as never, data: { ...terms, holder: me.id } as never, depth: 0, overrideAccess: false, req: work })) as unknown as { id: string | number }
      setUser(work, claimer)
      await payload.update({ collection: GRANTS as never, id: made.id as never, data: { status: 'active' } as never, depth: 0, overrideAccess: false, req: work })
      await payload.db.updateOne({ collection: INVITES as never, id: row.id as never, data: { grant: String(made.id) } as never, req: work })
      return made.id
    })
    for (const hook of waiting) await hook()
    await after(rt, { event: 'claim', invite: { ...view(row), status: 'claimed', claimedBy: me.id, grant: String(grantId) }, grant: grantId, by: rt.rules.actor(work), req: work })
    return { grant: grantId }
  } catch (error) {
    logged(req, 'an invite claim', error)
    return await refusal(rt, req, startedAt)
  }
}

/**
 * The signed-in person's own pending grants, oldest first, as plain objects with nothing about any veto. `user` must be
 * the person signed in on `req`; anyone else, a bare id or no user is refused.
 */
export async function pendingFor(user: unknown, options: { req: PayloadRequest }): Promise<HeldPosition[]> {
  const req = options?.req
  if (!req?.payload || !req.user || !user || typeof user !== 'object') throw new Forbidden(req?.t)
  const me = holderOf(req.payload, req.user)
  const given = holderOf(req.payload, user)
  if (me === null || given === null || String(me) !== String(given)) throw new Forbidden(req.t)
  return pendingOf(req.payload, req.user, { req })
}

// ---------------------------------------------------------------------------------------------------------
// Contact addresses
// ---------------------------------------------------------------------------------------------------------

type ContactRow = { id: string | number; holder: unknown; position: string; address: string; confirmedAt?: string | null; selector?: string; tokenHash?: string | null; tokenExpiresAt?: string | null; triesLeft?: number }
const contactKey = (holder: string | number, position: string) => JSON.stringify([String(holder), position])

/**
 * Adds or replaces the signed-in person's contact address for one position type, and sends a confirmation link to it
 * through `sendMail`. The address gets no position mail until it is confirmed. Replacing an address unconfirms it.
 * If the mail can't be sent, nothing is kept.
 */
export async function addContact(args: { position: string; address: string; user: unknown; req: PayloadRequest }): Promise<{ id: string | number; position: string; address: string; confirmed: false }> {
  const req = args?.req
  const rt = runtimeOf(req)
  if (!rt || !req) throw new Forbidden(req?.t)
  const me = caller(rt, req, args.user)
  if (!me) throw new Forbidden(req.t)
  if (!rt.opts.positionTypes.some((t) => t.value === args.position)) throw refuse('Unknown position.')
  const address = normalEmail(args.address)
  if (!address) throw refuse('That email address isn’t valid.')
  if (typeof rt.opts.sendMail !== 'function') throw refuse('Contact addresses need the sendMail option.')
  const { selector, secret, code } = newCode()
  const tokenExpiresAt = new Date(Date.now() + CONFIRM_DAYS * DAY).toISOString()
  const key = contactKey(me.id, args.position)
  const work = await childReq(req.payload, req.user)
  const { value: row } = await inTransaction(work, async () => {
    const data = {
      holder: me.id,
      position: args.position,
      address,
      confirmedAt: null,
      selector,
      tokenHash: secretWork.hash(rt.key, 'contact', selector, secret).toString('hex'),
      tokenExpiresAt,
      triesLeft: INVITE_TRIES,
      key,
    }
    const existing = (await req.payload.find({ collection: CONTACTS as never, where: { key: { equals: key } }, limit: 1, pagination: false, depth: 0, overrideAccess: true, req: work })).docs[0] as unknown as ContactRow | undefined
    const saved = existing
      ? await write(CONTACTS, 'update', () => req.payload.update({ collection: CONTACTS as never, id: existing.id as never, data: data as never, depth: 0, overrideAccess: true, req: work }))
      : await write(CONTACTS, 'create', () => req.payload.create({ collection: CONTACTS as never, data: data as never, depth: 0, overrideAccess: true, req: work }))
    if (!(await sent(rt, { to: address, kind: 'confirmContact', code, position: args.position, expiresAt: tokenExpiresAt, req: work }))) throw refuse('The confirmation email couldn’t be sent, so the address wasn’t saved.')
    return saved as unknown as ContactRow
  })
  return { id: row.id, position: args.position, address, confirmed: false }
}

/**
 * Confirms a contact address with the token from its confirmation mail. Only the person who added it, signed in, can.
 * Five wrong tokens or seven days end it. Every refusal is the same 403 and takes at least `refusalFloorMs`.
 */
export async function confirmContact(args: { token: unknown; user: unknown; req: PayloadRequest }): Promise<void> {
  const startedAt = performance.now()
  const req = args?.req
  const rt = runtimeOf(req)
  const { selector, secret } = parseCode(args?.token)
  try {
    const payload = req?.payload
    const read = payload && rt ? await childReq(payload, null) : null
    const row = read
      ? ((await payload!.find({ collection: CONTACTS as never, where: { selector: { equals: selector } }, limit: 1, pagination: false, depth: 0, overrideAccess: true, req: read })).docs[0] as unknown as ContactRow | undefined)
      : undefined
    const right = secretWork.equal(secretWork.hash(rt?.key ?? DUMMY, 'contact', selector, secret), storedHash(row?.tokenHash))
    if (!rt || !req || !payload || !row) return await refusal(rt, req, startedAt)
    const me = caller(rt, req, args.user)
    if (!me || String(idOf(row.holder)) !== String(me.id)) return await refusal(rt, req, startedAt)
    const now = Date.now()
    if (row.confirmedAt || !row.tokenHash || typeof row.triesLeft !== 'number' || row.triesLeft <= 0 || !(Date.parse(String(row.tokenExpiresAt)) > now)) return await refusal(rt, req, startedAt)
    if (!right) {
      await spendTry(payload, CONTACTS, row.id, { tokenHash: null })
      return await refusal(rt, req, startedAt)
    }
    const work = await childReq(payload, req.user)
    const contact = { id: row.id, holder: me.id, position: row.position }
    await inTransaction(work, async () => {
      await before(rt, { event: 'contactConfirmed', contact, by: rt.rules.actor(work), req: work })
      const done = await payload.db.updateOne({
        collection: CONTACTS as never,
        where: { and: [{ id: { equals: row.id } }, { selector: { equals: selector } }, { triesLeft: { greater_than: 0 } }] },
        data: { confirmedAt: new Date(now).toISOString(), tokenHash: null, triesLeft: 0 } as never,
        req: work,
      })
      if (!done) throw new Forbidden(work.t)
    })
    await after(rt, { event: 'contactConfirmed', contact, by: rt.rules.actor(work), req: work })
  } catch (error) {
    logged(req, 'a contact confirmation', error)
    return await refusal(rt, req, startedAt)
  }
}

/** Removes the signed-in person's contact address for a position type. Nothing there is not an error. */
export async function removeContact(args: { position: string; user: unknown; req: PayloadRequest }): Promise<{ removed: boolean }> {
  const req = args?.req
  const rt = runtimeOf(req)
  if (!rt || !req) throw new Forbidden(req?.t)
  const me = caller(rt, req, args.user)
  if (!me || typeof args.position !== 'string') throw new Forbidden(req.t)
  const key = contactKey(me.id, args.position)
  const work = await childReq(req.payload, req.user)
  const { value } = await inTransaction(work, async () => {
    const existing = (await req.payload.find({ collection: CONTACTS as never, where: { key: { equals: key } }, limit: 1, pagination: false, depth: 0, overrideAccess: true, req: work })).docs[0] as unknown as ContactRow | undefined
    if (!existing) return false
    await write(CONTACTS, 'delete', () => req.payload.delete({ collection: CONTACTS as never, id: existing.id as never, depth: 0, overrideAccess: true, req: work }))
    return true
  })
  return { removed: value }
}

/**
 * Sends a position notice (a grant offered, ending or ended) to the holder's confirmed contact address for that
 * position type, through `sendMail`. A holder the `refuseGrant` veto refuses is never mailed. A vetoed holder, an
 * unconfirmed address, no address or a failed send all give 0; sent gives 1. Nothing is written. Server
 * code calls it, after its own commit, so a notice never announces a change that was undone.
 */
export async function notifyHolder(args: { grant: string | number; about: (typeof ABOUT)[number]; req: PayloadRequest }): Promise<0 | 1> {
  const req = args?.req
  const rt = runtimeOf(req)
  if (!(ABOUT as readonly unknown[]).includes(args?.about)) throw new APIError('A notice is about a grant offered, ending or ended.', 400, undefined, true)
  if (!rt || !req) throw new Forbidden(req?.t)
  const read = await childReq(req.payload, null)
  const grant = (await req.payload.find({ collection: GRANTS as never, where: { id: { equals: args.grant } }, limit: 1, pagination: false, depth: 0, overrideAccess: true, req: read }).catch(() => ({ docs: [] }))).docs[0] as unknown as PositionGrant | undefined
  if (!grant) return 0
  const holder = idOf(grant.holder)
  if (holder === null) return 0
  // The veto, the same way as at a claim, for every holder, so a vetoed holder (a minor, say) is never mailed. It runs
  // before the address is looked at, and a vetoed holder gets the same 0 as an address that isn't confirmed.
  try {
    await rt.rules.vetoed(read, { ...grant, holder, status: grant.status ?? 'pending' } as PositionGrant, 'grant')
  } catch {
    return 0
  }
  const contact = (await req.payload.find({ collection: CONTACTS as never, where: { key: { equals: contactKey(holder, grant.position) } }, limit: 1, pagination: false, depth: 0, overrideAccess: true, req: read })).docs[0] as unknown as ContactRow | undefined
  const address = contact?.confirmedAt ? normalEmail(contact.address) : null
  if (!address) return 0
  const ok = await sent(rt, { to: address, kind: 'position', about: args.about, grant: grant.id as string | number, position: grant.position, scopeKind: grant.scopeKind ?? null, scopeId: grant.scopeId ?? null, req: read })
  if (!ok) req.payload.logger.error('positions: a position notice could not be sent.')
  return ok ? 1 : 0
}

// ---------------------------------------------------------------------------------------------------------
// Collections
// ---------------------------------------------------------------------------------------------------------

const hidden = { read: () => false, create: () => false, update: () => false }

export function inviteCollections(opts: PositionsOptions & { users: string }, rules: Pick<PositionRules, 'signedIn' | 'readPrivate'>): CollectionConfig[] {
  const group = opts.adminGroup ?? 'Accounts'
  const types = opts.positionTypes.map((t) => ({ label: t.label ?? t.value, value: t.value }))
  const scopes = opts.scopeKinds.map((k) => ({ label: k.label ?? k.value, value: k.value }))
  const invites: CollectionConfig = {
    slug: INVITES,
    labels: { singular: 'Position invite', plural: 'Position invites' },
    disableDuplicate: true,
    admin: {
      group,
      defaultColumns: ['position', 'scopeKind', 'scopeId', 'kind', 'status', 'expiresAt'],
      description: 'Invites to a position, made and changed only by the plugin. Codes are stored only as hashes, and email invites never store the address.',
    },
    access: {
      // Only an exact `true` from canReadPrivate. A where is no here: it was written for the history.
      read: async ({ req }) => (await rules.readPrivate(req)) === true,
      create: () => false,
      update: () => false,
      delete: () => false,
    },
    fields: [
      { name: 'kind', type: 'select', required: true, options: ['code', 'email'] },
      { name: 'selector', type: 'text', required: true, index: true, access: hidden, admin: { hidden: true } },
      { name: 'codeHash', type: 'text', required: true, access: hidden, admin: { hidden: true } },
      { name: 'emailHash', type: 'text', access: hidden, admin: { hidden: true } },
      { name: 'position', type: 'select', required: true, options: types },
      { name: 'scopeKind', type: 'select', options: scopes },
      { name: 'scopeId', type: 'text', maxLength: 200 },
      { name: 'startsAt', type: 'date' },
      { name: 'endsAt', type: 'date' },
      { name: 'expiresAt', type: 'date', required: true, index: true },
      { name: 'triesLeft', type: 'number', required: true, min: 0, max: INVITE_TRIES },
      { name: 'status', type: 'select', required: true, index: true, options: ['open', 'claimed', 'revoked', 'expired'] },
      { name: 'createdBy', type: 'relationship', relationTo: opts.users as never },
      { name: 'claimedBy', type: 'relationship', relationTo: opts.users as never },
      { name: 'claimedAt', type: 'date' },
      { name: 'grant', type: 'text', admin: { description: 'The grant the claim made.' } },
      { name: 'revokedBy', type: 'relationship', relationTo: opts.users as never },
      { name: 'revokedAt', type: 'date' },
    ],
    hooks: {
      beforeOperation: [onlyPlugin(INVITES)],
      beforeChange: [needTransaction],
      beforeDelete: [
        () => {
          if (!pluginWrite.getStore()) throw refuse('Only the plugin writes this collection.')
        },
      ],
    },
  }
  const contacts: CollectionConfig = {
    slug: CONTACTS,
    labels: { singular: 'Position contact', plural: 'Position contacts' },
    disableDuplicate: true,
    admin: {
      group,
      defaultColumns: ['holder', 'position', 'address', 'confirmedAt'],
      description: 'Where position mail goes, one address per person and position type. Changed only by the plugin. Never used for sign-in or security mail.',
    },
    access: {
      read: async ({ req }) => {
        const user = rules.signedIn(req)
        if (!user) return false
        if ((await rules.readPrivate(req)) === true) return true
        return { holder: { equals: user.id } }
      },
      create: () => false,
      update: () => false,
      delete: () => false,
    },
    fields: [
      { name: 'holder', type: 'relationship', relationTo: opts.users as never, required: true, index: true },
      { name: 'position', type: 'select', required: true, options: types },
      { name: 'address', type: 'email', required: true },
      { name: 'confirmedAt', type: 'date' },
      { name: 'selector', type: 'text', required: true, index: true, access: hidden, admin: { hidden: true } },
      { name: 'tokenHash', type: 'text', access: hidden, admin: { hidden: true } },
      { name: 'tokenExpiresAt', type: 'date', access: hidden, admin: { hidden: true } },
      { name: 'triesLeft', type: 'number', min: 0, max: INVITE_TRIES, access: hidden, admin: { hidden: true } },
      // One address per person and position type, held by the database.
      { name: 'key', type: 'text', required: true, unique: true, index: true, access: hidden, admin: { hidden: true } },
    ],
    hooks: {
      beforeOperation: [onlyPlugin(CONTACTS)],
      beforeChange: [needTransaction],
      beforeDelete: [
        () => {
          if (!pluginWrite.getStore()) throw refuse('Only the plugin writes this collection.')
        },
      ],
    },
  }
  return [invites, contacts]
}
