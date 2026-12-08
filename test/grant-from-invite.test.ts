import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, createLocalReq, getPayload, type Payload } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { canAcceptInvite, grantFromInvite, positions, type AuditEvent, type PositionsOptions } from '../src/index.js'

/**
 * `grantFromInvite` is the body of a host's `grant` function for an Invitations offer of a position. A made-up site:
 * staff may grant, a holder flagged `underage` is vetoed, and an audit log in memory. Everything here is made up.
 */
const PW = 'correct-horse-battery'
let payload: Payload
let mongo: MongoMemoryReplSet
const audit: string[] = []
const host: { canGrant?: () => unknown; refuse?: (holder: { id: unknown; underage?: boolean }, req: { user?: { id?: unknown } | null }) => unknown; beforeAccept?: () => unknown; vetoCalls?: number } = {}

type U = { id: string | number; level?: string }
let staff: U, alice: U, other: U, kid: U

const as = (user: U) => ({ ...user, collection: 'users' }) as never
const make = (email: string, extra: Record<string, unknown> = {}, p: Payload = payload) =>
  p.create({ collection: 'users', data: { email, password: PW, ...extra } as never }) as unknown as Promise<U>
const reqAs = (user: U | null, p: Payload = payload) => createLocalReq(user ? { user: as(user) } : {}, p)
const terms = (extra: Record<string, unknown> = {}) => ({ position: 'editor', scopeKind: 'project', scopeId: 'p-1', ...extra })
const models = (p: Payload = payload) => (p.db as unknown as { collections: Record<string, { find: (f: object) => { lean: () => Promise<unknown[]> }; deleteMany: (f: object) => Promise<unknown> }> }).collections
const raw = async (slug: string, p: Payload = payload) => JSON.parse(JSON.stringify(await models(p)[slug]!.find({}).lean())) as Record<string, unknown>[]
/** Everything a refusal could have changed. */
const state = async () => JSON.stringify([await raw('position-grants'), await raw('position-grant-history')])
/** What a caller sees of an error: everything on it but the stack. */
const thrown = async (p: Promise<unknown>) => {
  const e = (await p.then(() => null, (err: unknown) => err)) as Record<string, unknown> | null
  if (!e) return null
  return { name: e.name, status: e.status, message: e.message, data: e.data ?? null, keys: Object.keys(e).filter((k) => k !== 'stack').sort() }
}
const REFUSED = { name: 'Forbidden', status: 403, message: 'You are not allowed to perform this action.' }
const record = (e: AuditEvent) => {
  audit.push(`${e.phase}:${e.event}`)
}
/**
 * Invitations asks `canAccept` and then `grant` on the same request. This stands for a `canAccept` that said yes on that
 * request before anything changed, so the checks at grant time are what a test sees.
 */
const marked = async (holder: unknown, req: unknown, extra: Record<string, unknown> = {}) => {
  const keep = { refuse: host.refuse, calls: host.vetoCalls }
  host.refuse = () => null
  try {
    await canAcceptInvite({ holder, positions: [terms(extra)], req } as never)
  } finally {
    host.refuse = keep.refuse
    host.vetoCalls = keep.calls
  }
}
/** The host's `grant` body, as an Invitations offer would call it, after `canAccept` said yes on the same request. */
const give = async (inviter: unknown, holder: unknown, req: unknown, extra: Record<string, unknown> = {}) => {
  await marked(holder, req, extra)
  return grantFromInvite({ inviter, holder, position: terms(extra), req } as never) as Promise<{ grant: string | number }>
}
/** `grant` with no `canAccept` before it on that request. */
const giveUnmarked = async (inviter: unknown, holder: unknown, req: unknown, extra: Record<string, unknown> = {}) =>
  grantFromInvite({ inviter, holder, position: terms(extra), req } as never) as Promise<{ grant: string | number }>
/** An object whose `id` throws when read, as a broken or hostile host object might. */
const throwingId = () =>
  Object.defineProperty({}, 'id', {
    get() {
      throw new Error('secret-detail-from-a-getter')
    },
  })

/** The host's `canAccept` body, as an Invitations offer would call it. */
const mayAccept = async (holder: unknown, req: unknown, positions: unknown = [terms()]) => canAcceptInvite({ inviter: staff.id, holder, positions, req } as never)
/** A veto that refuses a minor only when the request is signed in as that holder, as the ordinary accept path is. */
const vetoAsHolder = (holder: { id: unknown; underage?: boolean }, req: { user?: { id?: unknown } | null }) =>
  String(req.user?.id) === String(holder.id) ? (holder.underage ? 'Not available for this account.' : null) : 'The request is not signed in as the holder.'

const siteOptions = (extra: Partial<PositionsOptions> = {}): PositionsOptions => ({
  positionTypes: [{ value: 'editor', label: 'Editor' }, { value: 'steward', unscoped: true }],
  scopeKinds: [{ value: 'project' }, { value: 'group' }],
  canGrant: (a) => (host.canGrant ? (host.canGrant() as boolean) : (a.user as U).level === 'staff'),
  canRevoke: (a) => (a.user as U).level === 'staff',
  canReadPrivate: ({ user }) => (user as U).level === 'staff',
  refuseGrant: ({ holder, req }) => {
    host.vetoCalls = (host.vetoCalls ?? 0) + 1
    if (host.refuse) return host.refuse(holder as { id: unknown }, req as never) as string | null
    // A minor-style veto: the host keeps anyone flagged underage from holding a position.
    return (holder as { underage?: boolean }).underage ? 'Not available for this account.' : null
  },
  audit: {
    beforeGrant: record,
    afterGrant: record,
    beforeAccept: async (e) => {
      await host.beforeAccept?.()
      record(e)
    },
    afterAccept: record,
  },
  ...extra,
})

const configFor = (db: string, extra: Partial<PositionsOptions> = {}, adapter: Record<string, unknown> = {}) =>
  buildConfig({
    secret: 'test-secret-not-for-production',
    telemetry: false,
    typescript: { autoGenerate: false },
    db: mongooseAdapter({ url: mongo.getUri(db), ensureIndexes: true, ...adapter }),
    collections: [{ slug: 'users', auth: true, fields: [{ name: 'level', type: 'text' }, { name: 'underage', type: 'checkbox' }] }],
    plugins: [positions(siteOptions(extra))],
  })

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({ config: await configFor('positions-grant-from-invite') })
})

afterAll(async () => {
  try {
    await payload?.db?.destroy?.()
  } finally {
    await mongo?.stop({ doCleanup: true, force: true })
  }
})

beforeEach(async () => {
  for (const key of Object.keys(host)) delete (host as Record<string, unknown>)[key]
  audit.length = 0
  vi.restoreAllMocks()
  for (const slug of ['position-grants', 'position-grant-history']) await models()[slug]!.deleteMany({})
  await payload.delete({ collection: 'users', where: { id: { exists: true } }, overrideAccess: true })
  staff = await make('staff@example.com', { level: 'staff' })
  alice = await make('alice@example.com', { level: 'member' })
  other = await make('other@example.com', { level: 'member' })
  kid = await make('kid@example.com', { underage: true })
})

describe('grantFromInvite', () => {
  it('makes the grant in the inviter’s name and accepts it for the holder, with history rows', async () => {
    const { grant } = await give(staff.id, { id: alice.id }, await reqAs(null))
    const [row] = await raw('position-grants')
    expect(String(row!._id)).toBe(String(grant))
    expect(row).toMatchObject({ position: 'editor', scopeKind: 'project', scopeId: 'p-1', status: 'active' })
    expect(String(row!.holder)).toBe(String(alice.id))
    expect(String(row!.grantedBy)).toBe(String(staff.id))
    const rows = await raw('position-grant-history')
    expect(rows.map((r) => r.event)).toEqual(['grant', 'accept'])
    expect(rows.map((r) => r.by)).toEqual([`users:${String(staff.id)}`, `users:${String(alice.id)}`])
    expect(audit).toEqual(['before:grant', 'before:accept', 'after:grant', 'after:accept'])
  })

  it('takes the inviter as an argument and never from req.user', async () => {
    // A granter signed in on the request doesn't make an inviter who can't grant into one.
    const was = await state()
    expect(await thrown(give(alice.id, other.id, await reqAs(staff)))).toMatchObject(REFUSED)
    expect(await state()).toBe(was)
    // Fields passed with the inviter are not believed: the account is read again.
    expect(await thrown(give({ id: alice.id, level: 'staff' }, other.id, await reqAs(null)))).toMatchObject(REFUSED)
    expect(await state()).toBe(was)
    // And a request signed in as somebody who can't grant doesn't stop a real inviter's grant.
    const { grant } = await give({ id: staff.id }, other.id, await reqAs(alice))
    const [row] = await raw('position-grants')
    expect(String(row!._id)).toBe(String(grant))
    expect(String(row!.grantedBy)).toBe(String(staff.id))
  })

  it('asks canGrant again for the inviter now, and only an exact true passes', async () => {
    const req = await reqAs(null)
    // The inviter could grant when the invitation went out, and has lost the right since.
    await payload.update({ collection: 'users', id: staff.id as never, data: { level: 'member' } as never, overrideAccess: true })
    const was = await state()
    expect(await thrown(give(staff.id, alice.id, req))).toMatchObject(REFUSED)
    await payload.update({ collection: 'users', id: staff.id as never, data: { level: 'staff' } as never, overrideAccess: true })
    for (const answer of [() => 'true', () => 1, () => ({}), () => undefined, () => { throw new Error('broken') }]) {
      host.canGrant = answer
      expect(await thrown(give(staff.id, alice.id, req))).toMatchObject(REFUSED)
    }
    expect(await state()).toBe(was)
    expect(audit).toEqual([])
  })

  it('runs no veto and no hook for a grant the inviter can’t make', async () => {
    host.vetoCalls = 0
    expect(await thrown(give(alice.id, other.id, await reqAs(null)))).toMatchObject(REFUSED)
    expect(host.vetoCalls).toBe(0)
    expect(audit).toEqual([])
  })

  it('refuses an inviter granting to their own account', async () => {
    const was = await state()
    expect(await thrown(give(staff.id, { id: staff.id }, await reqAs(staff)))).toMatchObject(REFUSED)
    expect(await state()).toBe(was)
    expect(audit).toEqual([])
  })

  it('refuses a minor the host veto refuses, never says why, and writes nothing and runs no hook', async () => {
    const was = await state()
    const e = await thrown(give(staff.id, kid.id, await reqAs(null)))
    expect(e).toMatchObject(REFUSED)
    expect(JSON.stringify(e)).not.toMatch(/Not available/)
    expect(await state()).toBe(was)
    expect(audit).toEqual([])
  })

  it('treats a veto that throws or answers anything but null or nothing as a no', async () => {
    const req = await reqAs(null)
    const was = await state()
    for (const answer of [() => { throw new Error('broken') }, () => false, () => '', () => 0, () => 'no', () => ({})]) {
      host.refuse = answer
      expect(await thrown(give(staff.id, alice.id, req))).toMatchObject(REFUSED)
    }
    expect(await state()).toBe(was)
    expect(audit).toEqual([])
    host.refuse = () => undefined
    await give(staff.id, alice.id, req)
    expect((await raw('position-grants')).length).toBe(1)
  })

  it('gives every refusal the same error, message and fields', async () => {
    const req = await reqAs(null)
    host.canGrant = undefined
    const seen = [
      await thrown(give(alice.id, other.id, req)), // the inviter can't grant
      await thrown(give(staff.id, staff.id, req)), // their own account
      await thrown(give(staff.id, kid.id, req)), // vetoed
      await thrown(give('000000000000000000000000', alice.id, req)), // no such inviter
      await thrown(give(staff.id, '000000000000000000000000', req)), // no such holder
      await thrown(give(null, alice.id, req)), // no inviter at all
      await thrown(giveUnmarked(staff.id, alice.id, await reqAs(null))), // no canAccept on this request
    ]
    for (const e of seen) expect(e).toEqual(seen[0])
    expect(seen[0]).toMatchObject(REFUSED)
    expect(seen[0]!.data).toBeNull()
  })

  it('handles a holder who already holds the position the way the grant path does: the same “already holds” refusal, nothing kept', async () => {
    const req = await reqAs(null)
    await give(staff.id, alice.id, req)
    const was = await state()
    const e = await thrown(give(staff.id, alice.id, req))
    expect(e).toMatchObject({ status: 403, message: 'That account already holds this position here.' })
    expect(await state()).toBe(was)
    // A pending grant made the ordinary way counts as held too.
    await payload.create({ collection: 'position-grants' as never, data: { holder: other.id, ...terms() } as never, user: as(staff), overrideAccess: false })
    expect(await thrown(give(staff.id, other.id, req))).toMatchObject({ status: 403, message: 'That account already holds this position here.' })
  })

  it('keeps neither the grant nor the accept when a step fails part way', async () => {
    host.beforeAccept = () => {
      throw new Error('audit store down')
    }
    const was = await state()
    expect(await thrown(give(staff.id, alice.id, await reqAs(null)))).toMatchObject({ status: 403 })
    expect(await state()).toBe(was)
    expect(audit).toEqual(['before:grant'])
  })

  it('runs the early veto signed in as the holder, so beforeGrant never runs for a vetoed minor', async () => {
    host.refuse = vetoAsHolder
    const was = await state()
    expect(await thrown(give(staff.id, kid.id, await reqAs(null)))).toMatchObject(REFUSED)
    expect(await state()).toBe(was)
    expect(audit).toEqual([])
    // The same veto lets an adult through, so it really was asked as the holder.
    await give(staff.id, alice.id, await reqAs(staff))
    expect((await raw('position-grants')).length).toBe(1)
  })

  it('never lets a veto’s own error or reason out', async () => {
    const req = await reqAs(null)
    for (const answer of [() => { throw new Error('secret-detail-from-the-host') }, () => 'secret-reason-from-the-host', () => Promise.reject(new TypeError('secret-detail-from-the-host'))]) {
      host.refuse = answer
      const e = await thrown(give(staff.id, alice.id, req))
      expect(e).toEqual(await thrown(give(alice.id, other.id, req)))
      expect(JSON.stringify(e)).not.toMatch(/secret/)
    }
  })

  it('refuses an inviter or holder from another collection than the plugin’s users', async () => {
    const req = await reqAs(null)
    const was = await state()
    expect(await thrown(give(staff.id, { id: alice.id, collection: 'admins' }, req))).toMatchObject(REFUSED)
    expect(await thrown(give({ id: staff.id, collection: 'admins' }, alice.id, req))).toMatchObject(REFUSED)
    expect(await state()).toBe(was)
    // The users collection named outright is fine.
    await give({ id: staff.id, collection: 'users' }, { id: alice.id, collection: 'users' }, req)
    expect((await raw('position-grants')).length).toBe(1)
  })

  it('refuses every grant when canAccept didn’t say yes on the same request, before any check', async () => {
    host.vetoCalls = 0
    const was = await state()
    // canAccept never ran.
    expect(await thrown(giveUnmarked(staff.id, alice.id, await reqAs(null)))).toMatchObject(REFUSED)
    // canAccept said yes on another request.
    await marked(alice.id, await reqAs(null))
    expect(await thrown(giveUnmarked(staff.id, alice.id, await reqAs(null)))).toMatchObject(REFUSED)
    // canAccept said yes for another holder, or other terms.
    const req = await reqAs(null)
    await marked(other.id, req)
    await marked(alice.id, req, { scopeId: 'p-2' })
    expect(await thrown(giveUnmarked(staff.id, alice.id, req))).toMatchObject(REFUSED)
    // canAccept said no: a vetoed minor.
    const kidReq = await reqAs(null)
    expect(await canAcceptInvite({ holder: kid.id, positions: [terms()], req: kidReq } as never)).toBe(false)
    host.vetoCalls = 0
    expect(await thrown(giveUnmarked(staff.id, kid.id, kidReq))).toMatchObject(REFUSED)
    expect(host.vetoCalls).toBe(0)
    expect(await state()).toBe(was)
    expect(audit).toEqual([])
  })

  it('uses a canAccept yes once', async () => {
    const req = await reqAs(null)
    await marked(alice.id, req)
    host.canGrant = () => false
    expect(await thrown(giveUnmarked(staff.id, alice.id, req))).toMatchObject(REFUSED)
    delete host.canGrant
    expect(await thrown(giveUnmarked(staff.id, alice.id, req))).toMatchObject(REFUSED)
    expect((await raw('position-grants')).length).toBe(0)
  })

  it('takes a scope id given as a number the same as the same id as text', async () => {
    const req = await reqAs(null)
    await marked(alice.id, req, { scopeId: 7 })
    await giveUnmarked(staff.id, alice.id, req, { scopeId: '7' })
    expect((await raw('position-grants'))[0]).toMatchObject({ scopeId: '7', status: 'active' })
  })

  it('reads the holder again, so a spoofed holder object counts for nothing', async () => {
    const spoof = { id: kid.id, underage: false }
    expect(await mayAccept(spoof, await reqAs(null))).toBe(false)
    // A veto that reads the signed-in holder from req.user sees the stored account, never the object passed in.
    host.refuse = (_holder, r) => ((r.user as { underage?: boolean } | null)?.underage === false ? null : 'Not available for this account.')
    expect(await mayAccept(spoof, await reqAs(null))).toBe(false)
    const req = await reqAs(null)
    await marked(spoof, req)
    const was = await state()
    expect(await thrown(giveUnmarked(staff.id, spoof, req))).toMatchObject(REFUSED)
    expect(await state()).toBe(was)
    expect(audit).toEqual([])
  })

  it('answers a throwing getter with the plain refusal, never the error', async () => {
    const req = await reqAs(null)
    for (const call of [giveUnmarked(staff.id, throwingId(), req), giveUnmarked(throwingId(), alice.id, req)]) {
      const e = await thrown(call)
      expect(e).toMatchObject(REFUSED)
      expect(JSON.stringify(e)).not.toMatch(/secret/)
    }
    expect(await mayAccept(throwingId(), req)).toBe(false)
    expect(await canAcceptInvite({ holder: alice.id, positions: [{ get position(): string { throw new Error('secret') } }], req } as never)).toBe(false)
  })

  it('refuses with the transactions marker when no transaction opens, before any check, and writes nothing', async () => {
    const was = await state()
    host.vetoCalls = 0
    const begin = vi.spyOn(payload.db, 'beginTransaction').mockResolvedValue(null as never)
    try {
      // A vetoed holder gets the marker too, so the answer says nothing about the holder.
      for (const holder of [alice, kid]) {
        const e = (await give(staff.id, holder.id, await reqAs(null)).then(() => null, (err: unknown) => err)) as { status?: number; data?: unknown } | null
        expect(e?.status).toBe(403)
        expect(e?.data).toEqual({ refusal: 'transactions-required' })
      }
    } finally {
      begin.mockRestore()
    }
    expect(host.vetoCalls).toBe(0)
    expect(await state()).toBe(was)
  })

  it('works without a transaction when the host set allowWithoutTransactions, as the grant path does', async () => {
    const config = await configFor('positions-gfi-bare', { allowWithoutTransactions: true }, { transactionOptions: false })
    const bare = await getPayload({ config, key: 'gfi-bare' })
    try {
      await Promise.all(Object.values((bare.db as unknown as { collections: Record<string, { init: () => Promise<unknown> }> }).collections).map((m) => m.init()))
      const granter = await make('granter@example.com', { level: 'staff' }, bare)
      const holder = await make('holder@example.com', { level: 'member' }, bare)
      await give(granter.id, holder.id, await reqAs(null, bare))
      const [row] = await raw('position-grants', bare)
      expect(row).toMatchObject({ status: 'active' })
      // As the README says: with nothing to roll back, a failed accept leaves the grant pending in the inviter's name.
      const second = await make('second@example.com', { level: 'member' }, bare)
      host.beforeAccept = () => {
        throw new Error('audit store down')
      }
      expect(await thrown(give(granter.id, second.id, await reqAs(null, bare)))).toMatchObject({ status: 403 })
      const left = (await raw('position-grants', bare)).filter((g) => String(g.holder) === String(second.id))
      expect(left).toHaveLength(1)
      expect(left[0]).toMatchObject({ status: 'pending' })
      expect(String(left[0]!.grantedBy)).toBe(String(granter.id))
    } finally {
      await bare.db.destroy?.()
    }
  })

  it('refuses when start-up was skipped', async () => {
    const config = await configFor('positions-gfi-noinit')
    const cold = await getPayload({ config, key: 'gfi-noinit', disableOnInit: true })
    try {
      expect(await thrown(grantFromInvite({ inviter: staff.id, holder: alice.id, position: terms(), req: await reqAs(null, cold) } as never))).toMatchObject(REFUSED)
    } finally {
      await cold.db.destroy?.()
    }
  })
})

describe('canAcceptInvite', () => {
  it('answers exactly true for a holder the veto lets through, and false for a vetoed minor', async () => {
    const req = await reqAs(null)
    expect(await mayAccept({ id: alice.id }, req)).toBe(true)
    expect(await mayAccept(kid.id, req)).toBe(false)
    // Each offer is asked on its own.
    host.vetoCalls = 0
    expect(await mayAccept(alice.id, req, [terms(), terms({ position: 'steward', scopeKind: null, scopeId: null })])).toBe(true)
    expect(host.vetoCalls).toBe(2)
  })

  it('asks the veto signed in as the holder, as the accept path does', async () => {
    host.refuse = vetoAsHolder
    const req = await reqAs(staff)
    expect(await mayAccept(alice.id, req)).toBe(true)
    expect(await mayAccept(kid.id, req)).toBe(false)
  })

  it('treats a veto that throws or answers anything but null or nothing as a no, and never throws itself', async () => {
    const req = await reqAs(null)
    for (const answer of [() => { throw new Error('secret-detail-from-the-host') }, () => false, () => '', () => 0, () => 'no', () => ({})]) {
      host.refuse = answer
      expect(await mayAccept(alice.id, req)).toBe(false)
    }
  })

  it('says no to a holder it can’t find, one from another collection, no offers, and bad input', async () => {
    const req = await reqAs(null)
    expect(await mayAccept('000000000000000000000000', req)).toBe(false)
    expect(await mayAccept({ id: alice.id, collection: 'admins' }, req)).toBe(false)
    expect(await mayAccept(null, req)).toBe(false)
    expect(await mayAccept(alice.id, req, [])).toBe(false)
    expect(await mayAccept(alice.id, req, 'editor')).toBe(false)
    expect(await canAcceptInvite(undefined as never)).toBe(false)
  })

  it('writes nothing and runs no hook', async () => {
    const was = await state()
    await mayAccept(alice.id, await reqAs(null))
    await mayAccept(kid.id, await reqAs(null))
    expect(await state()).toBe(was)
    expect(audit).toEqual([])
  })

  it('says no when start-up was skipped', async () => {
    const config = await configFor('positions-gfi-noinit-accept')
    const cold = await getPayload({ config, key: 'gfi-noinit-accept', disableOnInit: true })
    try {
      expect(await canAcceptInvite({ holder: alice.id, positions: [terms()], req: await reqAs(null, cold) } as never)).toBe(false)
    } finally {
      await cold.db.destroy?.()
    }
  })
})
