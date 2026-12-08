import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { configToSchema } from '@payloadcms/graphql'
import { graphql } from 'graphql'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, commitTransaction, createLocalReq, getPayload, handleEndpoints, initTransaction, killTransaction, ValidationError, type Payload } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { claimLast, mapDuplicateGrant } from '../src/collection.js'
import { answerGrants, checkTransactions, expireGrants, hasPosition, MAX_ANSWERS, pendingOf, positions, positionsOf, type AuditEvent } from '../src/index.js'

/**
 * A made-up site: users with a level (staff may grant), two position types and two scope kinds, a host veto for anyone
 * flagged `underage`, and an audit log in memory.
 */
const PW = 'correct-horse-battery'
let payload: Payload
let mongo: MongoMemoryReplSet
const log: string[] = []
const answers: { canGrant?: () => unknown; refuse?: (a?: never) => unknown; beforeGrant?: () => void; beforeAccept?: (e: AuditEvent) => unknown; afterAccept?: (e: AuditEvent) => unknown; afterRevoke?: (e: AuditEvent) => unknown } = {}
const accepts: string[] = []
const seen: { grant?: unknown[]; revoke?: unknown[] } = {}
const DAY = 86_400_000
const iso = (offset: number) => new Date(Date.now() + offset).toISOString()

type U = { id: string | number; level?: string }
let staff: U, other: U, alice: U, kid: U, revoker: U

const as = (user: U) => ({ ...user, collection: 'users' }) as never
const make = (email: string, extra: Record<string, unknown> = {}) =>
  payload.create({ collection: 'users', data: { email, password: PW, ...extra } as never }) as unknown as Promise<U>
const grant = (data: Record<string, unknown>, user: U | null = staff) =>
  payload.create({ collection: 'position-grants' as never, data: data as never, user: (user ? as(user) : undefined) as never, overrideAccess: false })
/** The holder (or server code) accepts a pending grant. */
const accept = (id: string | number, user: U | null = null) =>
  payload.update({ collection: 'position-grants' as never, id: id as never, data: { status: 'active' } as never, user: (user ? as(user) : undefined) as never, overrideAccess: !user })
/** A grant that is made and then accepted, so it is in force. */
const live = async (data: Record<string, unknown>, user: U | null = staff) => {
  const g = (await grant(data, user)) as never as { id: string }
  return (await accept(g.id)) as never as { id: string; status: string; grantedBy: unknown; scopeId: string } & Record<string, unknown>
}
const status0 = async (id: string | number) => ((await payload.findByID({ collection: 'position-grants' as never, id: id as never })) as never as { status: string }).status
const base = () => ({ holder: alice.id, position: 'editor', scopeKind: 'project', scopeId: 'p-1' })
const grants = () => payload.find({ collection: 'position-grants' as never, pagination: false, overrideAccess: true })
const marker = async (p: Promise<unknown>) => {
  // The shape review tools such as whitehat accept as a refusal: a 403 whose data is exactly { refusal: 'transactions-required' }.
  const e = (await p.then(() => null, (err: unknown) => err)) as { status?: unknown; data?: unknown } | null
  expect(e?.status).toBe(403)
  expect(e?.data).toEqual({ refusal: 'transactions-required' })
  expect(Object.getPrototypeOf(e?.data)).toBe(Object.prototype)
}
const refused = async (p: Promise<unknown>) => {
  try {
    await p
    return null
  } catch (e) {
    return (e as Error).message
  }
}
const history = async () => (await payload.find({ collection: 'position-grant-history' as never, pagination: false, overrideAccess: true })).docs
/** Wait for every collection and index of a fresh instance, so the first write doesn't race the index build. */
const settle = async (p: Payload) => {
  await Promise.all(Object.values((p.db as unknown as { collections: Record<string, { init: () => Promise<unknown> }> }).collections).map((m) => m.init()))
}
/** Close an instance, even one whose start-up failed: a second getPayload on that key skips onInit and hands back the cached entry. */
const close = async (config: Awaited<ReturnType<typeof buildConfig>>, key: string) => {
  const p = await getPayload({ config, key, disableOnInit: true }).catch(() => null)
  await p?.db?.destroy?.()
}
const record = (e: AuditEvent) => {
  log.push(`${e.phase}:${e.event}`)
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  const config = await buildConfig({
    secret: 'test-secret-not-for-production',
    telemetry: false,
    typescript: { autoGenerate: false },
    db: mongooseAdapter({ url: mongo.getUri('positions'), ensureIndexes: true }),
    collections: [
      {
        slug: 'users',
        auth: true,
        fields: [{ name: 'level', type: 'text' }, { name: 'underage', type: 'checkbox' }],
      },
    ],
    plugins: [
      positions({
        positionTypes: [
          { value: 'editor', label: 'Editor' },
          { value: 'reviewer', scopeKinds: ['project'] },
          { value: 'steward', unscoped: true },
        ],
        scopeKinds: [{ value: 'project' }, { value: 'group' }],
        canGrant: (a) => {
          seen.grant?.push(a)
          return answers.canGrant ? (answers.canGrant() as boolean) : ['staff', 'scoped'].includes((a.user as U).level ?? '')
        },
        canRevoke: (a) => {
          seen.revoke?.push(a)
          return ['staff', 'revoker'].includes((a.user as U).level ?? '')
        },
        // Updates stay inside reads, so the revoke-only account reads every grant. Everyone else reads as the default
        // does: all for a granter, their own otherwise. The default itself is covered by its own instance below.
        canRead: (a) => {
          const level = (a.user as U).level ?? ''
          if (level === 'revoker') return true
          let granter: unknown = false
          try {
            granter = answers.canGrant ? answers.canGrant() : ['staff', 'scoped'].includes(level)
          } catch {
            granter = false
          }
          return granter === true ? true : ({ holder: { equals: a.user.id } } as never)
        },
        allowSelfGrant: false,
        canReadPrivate: ({ user, grant }) => {
          const level = (user as U).level
          if (level === 'staff') return true
          if (level === 'scoped') return grant ? grant.scopeId === 'p-1' : { 'snapshot.scopeId': { equals: 'p-1' } }
          return false
        },
        refuseGrant: (args) => {
          const { holder } = args
          if (answers.refuse) return answers.refuse(args as never) as string | null
          return (holder as { underage?: boolean }).underage ? 'Not available for this account.' : null
        },
        audit: {
          beforeGrant: (e) => {
            if (answers.beforeGrant) answers.beforeGrant()
            record(e)
          },
          afterGrant: record,
          beforeRevoke: record,
          afterRevoke: async (e) => {
            await answers.afterRevoke?.(e)
            record(e)
          },
          beforeExpire: record,
          afterExpire: record,
          beforePause: record,
          afterPause: record,
          beforeAccept: async (e) => {
            if (answers.beforeAccept) await answers.beforeAccept(e)
            accepts.push(`${e.phase}:${e.event}`)
          },
          afterAccept: async (e) => {
            await answers.afterAccept?.(e)
            accepts.push(`${e.phase}:${e.event}`)
          },
          beforeResume: record,
          afterResume: record,
          beforeEndDateChange: record,
          afterEndDateChange: record,
        },
      }),
    ],
  })
  payload = await getPayload({ config })
})

afterAll(async () => {
  // Stop the server and delete its data folder even when destroy throws.
  try {
    await payload?.db?.destroy?.()
  } finally {
    await mongo?.stop({ doCleanup: true, force: true })
  }
})

beforeEach(async () => {
  for (const key of Object.keys(answers)) delete (answers as Record<string, unknown>)[key]
  log.length = 0
  accepts.length = 0
  delete seen.grant
  delete seen.revoke
  // Grants and history can't be deleted through Payload, so clear the in-memory test database directly.
  const models = (payload.db as unknown as { collections: Record<string, { deleteMany: (f: object) => Promise<unknown> }> }).collections
  await models['position-grants']!.deleteMany({})
  await models['position-grant-history']!.deleteMany({})
  await payload.delete({ collection: 'users', where: { id: { exists: true } }, overrideAccess: true })
  staff = await make('staff@example.com', { level: 'staff' })
  other = await make('other@example.com', { level: 'member' })
  alice = await make('alice@example.com', { level: 'member' })
  kid = await make('kid@example.com', { underage: true })
  revoker = await make('revoker@example.com', { level: 'revoker' })
})

describe('granting', () => {
  it('lets the host grant, records who granted it, and starts pending', async () => {
    const g = (await grant({ ...base(), notes: 'made up' })) as never as { id: string; status: string; grantedBy: unknown; scopeId: string }
    expect(g.status).toBe('pending')
    expect(String((g.grantedBy as { id?: unknown })?.id ?? g.grantedBy)).toBe(String(staff.id))
    expect(log).toEqual(['before:grant', 'after:grant'])
  })

  it('ignores a status, grantedBy or revoked fields sent by the client', async () => {
    const g = (await grant({ ...base(), status: 'paused', grantedBy: other.id, revokedAt: iso(0) })) as never as Record<string, unknown>
    expect(g.status).toBe('pending')
    expect(String((g.grantedBy as { id?: unknown })?.id ?? g.grantedBy)).toBe(String(staff.id))
    expect(g.revokedAt ?? null).toBeNull()
  })

  it('refuses unknown positions, missing or wrong scopes, and scopes on unscoped types', async () => {
    expect(await refused(grant({ ...base(), position: 'nope' }))).toMatch(/Unknown position/)
    expect(await refused(grant({ holder: alice.id, position: 'editor' }))).toMatch(/needs a scope/)
    expect(await refused(grant({ ...base(), scopeKind: 'galaxy' as never }))).toBeTruthy()
    expect(await refused(grant({ ...base(), position: 'reviewer', scopeKind: 'group' }))).toMatch(/can’t be scoped/)
    expect(await refused(grant({ holder: alice.id, position: 'steward', scopeKind: 'project', scopeId: 'p-1' }))).toMatch(/no scope/)
    expect((await grants()).totalDocs).toBe(0)
  })

  it('grants an unscoped position with no scope', async () => {
    await live({ holder: alice.id, position: 'steward' })
    expect(await hasPosition(payload, as(alice), 'steward')).toBe(true)
    expect(await hasPosition(payload, as(alice), 'steward', { kind: 'project', id: 'p-1' })).toBe(false)
  })

  it('refuses a second live grant for the same holder, position and scope, but not a different scope', async () => {
    await live(base())
    expect(await refused(grant(base()))).toMatch(/already holds/)
    await live({ ...base(), scopeId: 'p-2' })
    await live({ holder: alice.id, position: 'steward' })
    expect(await refused(grant({ holder: alice.id, position: 'steward' }))).toMatch(/already holds/)
    expect((await grants()).totalDocs).toBe(3)
  })

  it('lets only one of several simultaneous identical grants through', async () => {
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => grant(base())))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect((await grants()).totalDocs).toBe(1)
  })

  it('lets a grant be made again once the old one is expired, even before the sweep', async () => {
    await live({ ...base(), endsAt: iso(700) })
    await new Promise((r) => setTimeout(r, 900))
    await live(base())
    const all = (await grants()).docs as unknown as { status: string }[]
    expect(all.map((g) => g.status).sort()).toEqual(['active', 'expired'])
  })

  it('refuses bad dates', async () => {
    expect(await refused(grant({ ...base(), endsAt: iso(-DAY) }))).toMatch(/already passed/)
    expect(await refused(grant({ ...base(), startsAt: iso(2 * DAY), endsAt: iso(DAY) }))).toMatch(/after the start/)
    expect((await grants()).totalDocs).toBe(0)
  })
})

describe('fail-closed access', () => {
  it('refuses everyone when the host gave no canGrant answer of exactly true', async () => {
    for (const bad of [() => 1, () => 'yes', () => ({}), () => undefined, () => { throw new Error('down') }]) {
      answers.canGrant = bad
      expect(await refused(grant(base()))).toBeTruthy()
    }
    expect((await grants()).totalDocs).toBe(0)
  })

  it('refuses a signed-out request and a user who is not staff', async () => {
    expect(await refused(grant(base(), null))).toBeTruthy()
    expect(await refused(grant(base(), other))).toBeTruthy()
    expect((await grants()).totalDocs).toBe(0)
  })

  it('refuses everyone when the plugin has no canGrant at all', async () => {
    const bare = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('bare'), transactionOptions: false }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [positions({ positionTypes: [{ value: 'editor' }], scopeKinds: [{ value: 'project' }], refuseGrant: false, allowWithoutTransactions: true })],
    })
    try {
      const p = await getPayload({ config: bare, key: 'bare' })
      const u = (await p.create({ collection: 'users', data: { email: 'x@example.com', password: PW } as never })) as unknown as U
      expect(await refused(p.create({ collection: 'position-grants' as never, data: { holder: u.id, position: 'editor', scopeKind: 'project', scopeId: 'a' } as never, user: as(u), overrideAccess: false }))).toBeTruthy()
    } finally {
      await close(bare, 'bare')
    }
  })

  it('never lets a grant be deleted, even by staff', async () => {
    const g = (await live(base())) as never as { id: string }
    expect(await refused(payload.delete({ collection: 'position-grants' as never, id: g.id, user: as(staff), overrideAccess: false }))).toBeTruthy()
    expect((await grants()).totalDocs).toBe(1)
  })

  it('lets a holder read only their own grants, and staff read all', async () => {
    await live(base())
    await live({ holder: other.id, position: 'editor', scopeKind: 'project', scopeId: 'p-9' })
    const read = (u: U | null) => payload.find({ collection: 'position-grants' as never, user: (u ? as(u) : undefined) as never, overrideAccess: false })
    expect((await read(alice)).totalDocs).toBe(1)
    expect((await read(staff)).totalDocs).toBe(2)
    expect(await refused(read(null))).toBeTruthy()
  })
})

describe('host refusal', () => {
  it('records a grant to a vetoed holder as pending, and the veto refuses it when the holder accepts', async () => {
    const g = (await grant({ ...base(), holder: kid.id })) as never as { id: string; status: string }
    expect(g.status).toBe('pending')
    expect(log).toEqual(['before:grant', 'after:grant'])
    expect(await refused(accept(g.id, kid))).toMatch(/not allowed/i)
    expect(await status0(g.id)).toBe('pending')
    expect((await history()).length).toBe(1)
    expect(log).toEqual(['before:grant', 'after:grant'])
    expect(await hasPosition(payload, as(kid), 'editor', { kind: 'project', id: 'p-1' })).toBe(false)
  })

  it('does not run the veto when someone grants, resumes or extends', async () => {
    let asked = 0
    answers.refuse = () => {
      asked += 1
      return null
    }
    const g = (await grant(base())) as never as { id: string }
    expect(asked).toBe(0)
    await accept(g.id, alice)
    expect(asked).toBe(1)
    await payload.update({ collection: 'position-grants' as never, id: g.id as never, data: { status: 'paused' } as never, user: as(staff), overrideAccess: false })
    await payload.update({ collection: 'position-grants' as never, id: g.id as never, data: { status: 'active' } as never, user: as(staff), overrideAccess: false })
    await payload.update({ collection: 'position-grants' as never, id: g.id as never, data: { endsAt: iso(5 * DAY) } as never, user: as(staff), overrideAccess: false })
    expect(asked).toBe(1)
  })

  it('gives a granter the same answer for a grant to a minor and to an adult, on create, resume and extension', async () => {
    const run = async (holder: U) => {
      log.length = 0
      const out: unknown[] = []
      const strip = (d: Record<string, unknown>) => ({ status: d.status, position: d.position, scopeKind: d.scopeKind, scopeId: d.scopeId, grantedBy: String((d.grantedBy as { id?: unknown })?.id ?? d.grantedBy), endsAt: d.endsAt ?? null })
      const up = (id: string, data: Record<string, unknown>) => payload.update({ collection: 'position-grants' as never, id: id as never, data: data as never, user: as(staff), overrideAccess: false })
      const created = (await grant({ holder: holder.id, position: 'editor', scopeKind: 'project', scopeId: 'p-1', endsAt: '2098-01-01T00:00:00Z' })) as never as { id: string } & Record<string, unknown>
      out.push(strip(created))
      await accept(created.id, holder).catch(() => null) // the holder's own answer; the granter never sees it
      out.push(strip((await up(created.id, { status: 'paused' })) as never))
      out.push(strip((await up(created.id, { status: 'active' })) as never))
      out.push(strip((await up(created.id, { endsAt: '2099-01-01T00:00:00Z' })) as never))
      const events = (await history()).map((h) => (h as never as { event: string }).event)
      const audit = log.slice()
      await (payload.db as unknown as { collections: Record<string, { deleteMany: (f: object) => Promise<unknown> }> }).collections['position-grants']!.deleteMany({})
      await (payload.db as unknown as { collections: Record<string, { deleteMany: (f: object) => Promise<unknown> }> }).collections['position-grant-history']!.deleteMany({})
      return { out, audit, events }
    }
    const adult = await run(alice)
    const minor = await run(kid)
    expect(minor.out.map((o) => (o as { status: string }).status)).toEqual(['pending', 'paused', 'pending', 'pending'])
    expect(minor.out).toEqual(adult.out)
    expect(minor.audit.filter((e) => !e.includes('accept'))).toEqual(adult.audit.filter((e) => !e.includes('accept')))
  })

  it('answers the same over REST for a grant to a minor and to an adult, with the same headers', async () => {
    const asStaff = (await payload.findByID({ collection: 'users', id: staff.id })) as never as U & { email: string }
    const token = (await payload.login({ collection: 'users', data: { email: asStaff.email, password: PW } })).token!
    const call = async (path: string, method: string, body?: unknown) => {
      const res = await handleEndpoints({
        config: payload.config as never,
        request: new Request(`https://site.example/api${path}`, { method, headers: { Authorization: `JWT ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }),
      })
      const headers = [...res.headers.entries()].filter(([k]) => !['date', 'content-length', 'etag'].includes(k)).sort()
      const json = (await res.json()) as Record<string, any>
      const doc = (json.doc ?? json) as Record<string, any>
      const shape = { message: json.message, errors: json.errors, status: doc.status, position: doc.position, scopeId: doc.scopeId }
      return { status: res.status, headers, shape, id: String(doc.id ?? '') }
    }
    const one = async (holder: U) => {
      const made = await call('/position-grants', 'POST', { holder: holder.id, position: 'editor', scopeKind: 'project', scopeId: 'p-1', endsAt: '2098-01-01T00:00:00Z' })
      await accept(made.id, holder).catch(() => null)
      const paused = await call(`/position-grants/${made.id}`, 'PATCH', { status: 'paused' })
      const resumed = await call(`/position-grants/${made.id}`, 'PATCH', { status: 'active' })
      const extended = await call(`/position-grants/${made.id}`, 'PATCH', { endsAt: '2099-01-01T00:00:00Z' })
      const strip = ({ id: _id, ...r }: typeof made) => r
      return [made, paused, resumed, extended].map(strip)
    }
    const adult = await one(alice)
    const models = (payload.db as unknown as { collections: Record<string, { deleteMany: (f: object) => Promise<unknown> }> }).collections
    await models['position-grants']!.deleteMany({})
    await models['position-grant-history']!.deleteMany({})
    const minor = await one(kid)
    expect(minor).toEqual(adult)
    expect(minor[0]!.status).toBe(201)
    expect(minor[2]!.status).toBe(200)
  })

  it('keeps the holder’s accept answer from the granter: a refused accept and an unanswered grant read the same', async () => {
    const mine = (await grant({ ...base(), holder: kid.id })) as never as { id: string }
    const theirs = (await grant({ ...base(), holder: alice.id })) as never as { id: string }
    expect(await refused(accept(mine.id, kid))).toBeTruthy()
    const read = async (id: string) => {
      const d = (await payload.findByID({ collection: 'position-grants' as never, id: id as never, user: as(staff), overrideAccess: false })) as never as Record<string, unknown>
      return { status: d.status, revokedAt: d.revokedAt ?? null, startsAt: d.startsAt ?? null, endsAt: d.endsAt ?? null }
    }
    expect(await read(mine.id)).toEqual(await read(theirs.id))
    expect((await history()).map((h) => (h as never as { event: string }).event)).toEqual(['grant', 'grant'])
  })

  it('shows server code the reason when it accepts for a vetoed holder', async () => {
    const g = (await payload.create({ collection: 'position-grants' as never, data: { ...base(), holder: kid.id } as never, overrideAccess: true })) as never as { id: string }
    expect(await refused(accept(g.id))).toBe('Not available for this account.')
  })

  it('treats a throw, false or a non-string answer as a refusal at accept', async () => {
    const g = (await grant(base())) as never as { id: string }
    for (const bad of [() => { throw new Error('down') }, () => false, () => 1, () => '']) {
      answers.refuse = bad
      expect(await refused(accept(g.id, alice))).toBeTruthy()
    }
    expect(await status0(g.id)).toBe('pending')
  })

  it('keeps a resumed grant pending, and the veto refuses it when the holder accepts', async () => {
    const g = (await live(base())) as never as { id: string }
    const up = (data: Record<string, unknown>) => payload.update({ collection: 'position-grants' as never, id: g.id as never, data: data as never, user: as(staff), overrideAccess: false })
    await up({ status: 'paused' })
    const resumed = (await up({ status: 'active' })) as never as { status: string }
    expect(resumed.status).toBe('pending')
    answers.refuse = () => 'Not available for this account.'
    expect(await refused(accept(g.id, alice))).toMatch(/not allowed/i)
    expect(await status0(g.id)).toBe('pending')
  })

  it('lets only the holder, or server code, accept; and the holder decline but change nothing else', async () => {
    const g = (await grant({ ...base(), endsAt: iso(5 * DAY) })) as never as { id: string }
    const up = (user: U, data: Record<string, unknown>) => payload.update({ collection: 'position-grants' as never, id: g.id as never, data: data as never, user: as(user), overrideAccess: false })
    expect(await refused(up(staff, { status: 'active' }))).toMatch(/not allowed/i)
    expect(await refused(up(other, { status: 'active' }))).toBeTruthy()
    expect(await refused(up(alice, { status: 'paused' }))).toBeTruthy()
    expect(await refused(up(alice, { status: 'active', endsAt: iso(50 * DAY) }))).toBeTruthy()
    expect(await status0(g.id)).toBe('pending')
    await up(alice, { status: 'active' })
    expect(await status0(g.id)).toBe('active')
    expect(await refused(up(alice, { status: 'revoked' }))).toBeTruthy() // not pending any more
    const h = (await grant({ ...base(), scopeId: 'p-2' })) as never as { id: string }
    await payload.update({ collection: 'position-grants' as never, id: h.id as never, data: { status: 'revoked' } as never, user: as(alice), overrideAccess: false })
    expect(await status0(h.id)).toBe('revoked')
  })

  it('refuses accepting a grant whose end date has passed', async () => {
    const g = (await grant({ ...base(), endsAt: iso(700) })) as never as { id: string }
    await new Promise((r) => setTimeout(r, 900))
    expect(await refused(accept(g.id, alice))).toBeTruthy()
    expect(await status0(g.id)).toBe('pending')
  })

  it('gives nothing while a grant is pending', async () => {
    await grant(base())
    expect(await hasPosition(payload, as(alice), 'editor', { kind: 'project', id: 'p-1' })).toBe(false)
  })

  it('stops a grant when a before-audit hook fails', async () => {
    answers.beforeGrant = () => {
      throw new Error('audit store down')
    }
    expect(await refused(grant(base()))).toMatch(/can’t be recorded/)
    expect((await grants()).totalDocs).toBe(0)
  })
})

describe('date windows and helpers', () => {
  it('holds nothing before the start and nothing after the end', async () => {
    await live({ ...base(), startsAt: iso(DAY) })
    const scope = { kind: 'project', id: 'p-1' }
    expect(await hasPosition(payload, as(alice), 'editor', scope)).toBe(false)
    expect(await hasPosition(payload, as(alice), 'editor', scope, { at: new Date(Date.now() + 2 * DAY) })).toBe(true)
    await live({ ...base(), scopeId: 'p-2', endsAt: iso(DAY) })
    const p2 = { kind: 'project', id: 'p-2' }
    expect(await hasPosition(payload, as(alice), 'editor', p2)).toBe(true)
    expect(await hasPosition(payload, as(alice), 'editor', p2, { at: new Date(Date.now() + 2 * DAY) })).toBe(false)
    expect(await hasPosition(payload, as(alice), 'editor', p2, { at: new Date(Date.now() + DAY) })).toBe(false) // the end moment is out
  })

  it('answers for exactly the position and scope asked', async () => {
    await live(base())
    expect(await hasPosition(payload, as(alice), 'editor', { kind: 'project', id: 'p-1' })).toBe(true)
    expect(await hasPosition(payload, as(alice), 'editor', { kind: 'project', id: 'p-2' })).toBe(false)
    expect(await hasPosition(payload, as(alice), 'editor', { kind: 'group', id: 'p-1' })).toBe(false)
    expect(await hasPosition(payload, as(alice), 'reviewer', { kind: 'project', id: 'p-1' })).toBe(false)
    expect(await hasPosition(payload, as(alice), 'editor')).toBe(false)
    expect(await hasPosition(payload, as(other), 'editor', { kind: 'project', id: 'p-1' })).toBe(false)
    expect(await hasPosition(payload, null, 'editor', { kind: 'project', id: 'p-1' })).toBe(false)
  })

  it('lists what a user holds now, with scopes and dates, and takes a request or a user id', async () => {
    await live(base())
    await live({ ...base(), scopeId: 'p-2', startsAt: iso(DAY) })
    await live({ holder: alice.id, position: 'steward', endsAt: iso(DAY) })
    const held = await positionsOf({ payload } as never, alice.id)
    expect(held.map((h) => [h.position, h.scope?.id ?? null]).sort()).toEqual([['editor', 'p-1'], ['steward', null]])
    expect(held.find((h) => h.position === 'steward')?.endsAt).toBeTruthy()
    expect(await positionsOf(payload, as(other))).toEqual([])
  })

  it('treats a read error as no for hasPosition', async () => {
    const broken = { find: () => Promise.reject(new Error('db down')) } as never
    expect(await hasPosition(broken, as(alice), 'editor', { kind: 'project', id: 'p-1' })).toBe(false)
    await expect(positionsOf(broken, as(alice))).rejects.toThrow()
  })
})

describe('revoke, pause and expiry', () => {
  const update = (id: string, data: Record<string, unknown>, user: U | null = staff) =>
    payload.update({ collection: 'position-grants' as never, id, data: data as never, user: (user ? as(user) : undefined) as never, overrideAccess: false })
  const scope = { kind: 'project', id: 'p-1' }

  it('revokes, stamps who and when, runs both audit hooks, and gives nothing afterwards', async () => {
    const g = (await live(base())) as never as { id: string }
    log.length = 0
    const r = (await update(g.id, { status: 'revoked' })) as never as Record<string, unknown>
    expect(r.status).toBe('revoked')
    expect(r.revokedAt).toBeTruthy()
    expect(String((r.revokedBy as { id?: unknown })?.id ?? r.revokedBy)).toBe(String(staff.id))
    expect(log).toEqual(['before:revoke', 'after:revoke'])
    expect(await hasPosition(payload, as(alice), 'editor', scope)).toBe(false)
  })

  it('makes a revoked grant final, and lets the same position be granted again', async () => {
    const g = (await live(base())) as never as { id: string }
    await update(g.id, { status: 'revoked' })
    expect(await refused(update(g.id, { status: 'active' }))).toMatch(/final/)
    expect(await refused(update(g.id, { endsAt: iso(DAY) }))).toMatch(/final/)
    await live(base())
    expect(await hasPosition(payload, as(alice), 'editor', scope)).toBe(true)
  })

  it('refuses revoking by someone who may not, and edits to who, what or where', async () => {
    const g = (await live(base())) as never as { id: string }
    expect(await refused(update(g.id, { status: 'revoked' }, other))).toBeTruthy()
    expect(await refused(update(g.id, { status: 'revoked' }, null))).toBeTruthy()
    expect(await refused(update(g.id, { holder: other.id }))).toMatch(/Only the status/)
    expect(await refused(update(g.id, { position: 'reviewer' }))).toMatch(/Only the status/)
    expect(await refused(update(g.id, { scopeId: 'p-2' }))).toMatch(/Only the status/)
    expect(await hasPosition(payload, as(alice), 'editor', scope)).toBe(true)
  })

  it('pauses and resumes, and a paused grant gives nothing', async () => {
    const g = (await live(base())) as never as { id: string }
    await update(g.id, { status: 'paused' })
    expect(await hasPosition(payload, as(alice), 'editor', scope)).toBe(false)
    await update(g.id, { status: 'active' })
    expect(await status0(g.id)).toBe('pending') // a resume waits for the holder, like a new grant
    expect(await hasPosition(payload, as(alice), 'editor', scope)).toBe(false)
    await accept(g.id, alice)
    expect(await hasPosition(payload, as(alice), 'editor', scope)).toBe(true)
  })

  it('does not let a client set revokedAt or revokedBy on a plain edit', async () => {
    const g = (await live(base())) as never as { id: string }
    const r = (await update(g.id, { notes: 'hello', revokedAt: iso(0), revokedBy: other.id })) as never as Record<string, unknown>
    expect(r.revokedAt ?? null).toBeNull()
  })

  it('lets staff move an end date either way, and refuses an end before the start', async () => {
    const g = (await live({ ...base(), startsAt: iso(-DAY), endsAt: iso(DAY) })) as never as { id: string }
    await update(g.id, { endsAt: iso(5 * DAY) })
    await update(g.id, { endsAt: null })
    expect(await refused(update(g.id, { endsAt: iso(-2 * DAY) }))).toMatch(/after the start/)
  })

  it('expires due grants with the sweep, runs the expiry hooks once, and leaves live ones alone', async () => {
    const due = (await live({ ...base(), endsAt: iso(800) })) as never as { id: string }
    await live({ ...base(), scopeId: 'p-2', endsAt: iso(30 * DAY) })
    log.length = 0
    expect(await expireGrants(payload)).toBe(0) // not due yet
    await new Promise((r) => setTimeout(r, 1000))
    expect(await expireGrants(payload)).toBe(1)
    expect(await expireGrants(payload)).toBe(0)
    const after = (await payload.findByID({ collection: 'position-grants' as never, id: due.id })) as never as { status: string }
    expect(after.status).toBe('expired')
    expect(log).toEqual(['before:expire', 'after:expire'])
    expect(await hasPosition(payload, as(alice), 'editor', { kind: 'project', id: 'p-2' })).toBe(true)
  })

  it('refuses to expire a grant before its end date', async () => {
    const g = (await live({ ...base(), endsAt: iso(DAY) })) as never as { id: string }
    expect(await refused(update(g.id, { status: 'expired' }))).toMatch(/end date has passed/)
  })
})

describe('review fixes', () => {
  const update = (id: string, data: Record<string, unknown>, user: U | null = staff) =>
    payload.update({ collection: 'position-grants' as never, id, data: data as never, user: (user ? as(user) : undefined) as never, overrideAccess: false })
  const status = async (id: string) => ((await payload.findByID({ collection: 'position-grants' as never, id })) as never as { status: string }).status
  const scope = { kind: 'project', id: 'p-1' }
  const history = async () => ((await payload.find({ collection: 'position-grant-history' as never, pagination: false, sort: 'createdAt', overrideAccess: true })).docs as never as { event: string; by: string | null; snapshot: Record<string, unknown> }[])

  it('stops a revoke-only user from resuming a paused grant, and lets staff do it', async () => {
    const g = (await live(base())) as never as { id: string }
    await update(g.id, { status: 'paused' }, revoker)
    expect(await refused(update(g.id, { status: 'active' }, revoker))).toMatch(/not allowed/i)
    expect(await status(g.id)).toBe('paused')
    await update(g.id, { status: 'active' })
    expect(await status(g.id)).toBe('pending')
  })

  it('stops a revoke-only user from moving an end date later or removing it, but lets them shorten it or revoke', async () => {
    const g = (await live({ ...base(), endsAt: iso(10 * DAY) })) as never as { id: string }
    expect(await refused(update(g.id, { endsAt: iso(20 * DAY) }, revoker))).toMatch(/not allowed/i)
    expect(await refused(update(g.id, { endsAt: null }, revoker))).toMatch(/not allowed/i)
    await update(g.id, { endsAt: iso(2 * DAY) }, revoker)
    await update(g.id, { status: 'revoked' }, revoker)
    expect(await status(g.id)).toBe('revoked')
  })

  it('cannot give an open-ended grant an end date it did not have to a revoke-only user as an extension', async () => {
    const g = (await live(base())) as never as { id: string }
    await update(g.id, { endsAt: iso(DAY) }, revoker) // shortening from none is allowed
    expect(await refused(update(g.id, { endsAt: null }, revoker))).toBeTruthy()
  })

  it('tells canGrant what is being changed on a resume and an extension, and leaves each pending', async () => {
    const g = (await live({ ...base(), endsAt: iso(DAY) })) as never as { id: string }
    await update(g.id, { status: 'paused' })
    seen.grant = []
    seen.revoke = []
    expect(((await update(g.id, { status: 'active' })) as never as { status: string }).status).toBe('pending')
    await accept(g.id, alice)
    expect(((await update(g.id, { endsAt: iso(9 * DAY) })) as never as { status: string }).status).toBe('pending')
    const asked = (seen.grant as { change?: string; grant?: { id: unknown }; id?: unknown }[]).filter((a) => a.change === 'resume' || a.change === 'extend')
    expect(asked.map((a) => a.change)).toContain('resume')
    expect(asked.map((a) => a.change)).toContain('extend')
    expect(String(asked[0]!.grant?.id)).toBe(String(g.id))
    const rev = (seen.revoke as { id?: unknown; data?: { status?: string } }[]).find((a) => a.data?.status === 'active')
    expect(String(rev?.id)).toBe(String(g.id))
  })

  it('gives a revoke-only user the plain Forbidden message, the same as any refusal', async () => {
    const g = (await live(base())) as never as { id: string }
    await update(g.id, { status: 'paused' }, revoker)
    const barred = await refused(grant(base(), other))
    expect(await refused(update(g.id, { status: 'active' }, revoker))).toBe(barred)
  })

  it('refuses resuming or extending one’s own grant, and granting oneself', async () => {
    expect(await refused(grant({ holder: staff.id, position: 'editor', scopeKind: 'project', scopeId: 'p-1' }))).toMatch(/your own account/)
    const mine = (await payload.create({ collection: 'position-grants' as never, data: { holder: staff.id, position: 'editor', scopeKind: 'project', scopeId: 'p-1' } as never, overrideAccess: true })) as never as { id: string }
    await accept(mine.id)
    await update(mine.id, { status: 'paused' })
    expect(await refused(update(mine.id, { status: 'active' }))).toMatch(/your own account/)
    expect(await status(mine.id)).toBe('paused')
  })

  it('lets a self-grant through only when the host opts in', async () => {
    const site = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('selfgrant'), transactionOptions: false }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [positions({ positionTypes: [{ value: 'editor' }], scopeKinds: [{ value: 'project' }], refuseGrant: false, allowSelfGrant: true, allowWithoutTransactions: true, canGrant: () => true })],
    })
    try {
      const p = await getPayload({ config: site, key: 'selfgrant' })
      const u = (await p.create({ collection: 'users', data: { email: 'me@example.com', password: PW } as never })) as unknown as U
      const g = await p.create({ collection: 'position-grants' as never, data: { holder: u.id, position: 'editor', scopeKind: 'project', scopeId: 'a' } as never, user: as(u), overrideAccess: false })
      expect(g).toBeTruthy()
    } finally {
      await close(site, 'selfgrant')
    }
  })

  it('gives canGrant a plain holder id even when the holder arrives as a document', async () => {
    seen.grant = []
    await refused(grant({ ...base(), holder: { id: alice.id } }))
    const asked = (seen.grant as { data?: { holder?: unknown } }[]).find((a) => a.data)
    expect(typeof asked?.data?.holder).not.toBe('object')
    expect(String(asked?.data?.holder)).toBe(String(alice.id))
  })

  it('refuses deleting a grant for everyone, including server code that skips access', async () => {
    const g = (await live(base())) as never as { id: string }
    expect(await refused(payload.delete({ collection: 'position-grants' as never, id: g.id, overrideAccess: true }))).toMatch(/never deleted/)
    const bulk = (await payload.delete({ collection: 'position-grants' as never, where: { id: { exists: true } }, overrideAccess: true }).catch(() => ({ docs: [], errors: [1] }))) as never as { docs: unknown[]; errors: unknown[] }
    expect(bulk.docs).toHaveLength(0)
    expect(bulk.errors.length).toBeGreaterThan(0)
    expect((await grants()).totalDocs).toBe(1)
  })

  it('keeps notes from the holder, and limits the length of notes and scope ids', async () => {
    const g = (await live({ ...base(), notes: 'for staff only' })) as never as { id: string }
    const asHolder = (await payload.findByID({ collection: 'position-grants' as never, id: g.id, user: as(alice), overrideAccess: false })) as never as Record<string, unknown>
    expect(asHolder.position).toBe('editor')
    expect('notes' in asHolder).toBe(false)
    const asStaff = (await payload.findByID({ collection: 'position-grants' as never, id: g.id, user: as(staff), overrideAccess: false })) as never as Record<string, unknown>
    expect(asStaff.notes).toBe('for staff only')
    expect(await refused(grant({ ...base(), scopeId: 'p-2', notes: 'x'.repeat(2001) }))).toBeTruthy()
    expect(await refused(grant({ ...base(), scopeId: 'x'.repeat(201) }))).toBeTruthy()
    expect((await grants()).totalDocs).toBe(1)
  })

  it('answers only for a user of the right collection', async () => {
    await live(base())
    expect(await hasPosition(payload, { id: alice.id, collection: 'admins' }, 'editor', scope)).toBe(false)
    expect(await hasPosition(payload, { id: alice.id }, 'editor', scope)).toBe(false)
    expect(await positionsOf(payload, { id: alice.id, collection: 'admins' })).toEqual([])
    expect(await hasPosition(payload, alice.id, 'editor', scope)).toBe(true)
    expect(await hasPosition(payload, { id: alice.id, collection: 'users' }, 'editor', scope)).toBe(true)
  })

  it('keeps a history of each change, hides it from holders, and lets nobody change or delete it', async () => {
    const g = (await live({ ...base(), notes: 'private' })) as never as { id: string }
    await update(g.id, { status: 'paused' })
    await update(g.id, { status: 'active' })
    await update(g.id, { endsAt: iso(DAY) })
    await update(g.id, { status: 'revoked' })
    const rows = await history()
    expect(rows.map((r) => r.event)).toEqual(['grant', 'accept', 'pause', 'resume', 'endDate', 'revoke'])
    expect(rows[0]!.by).toBe(`users:${staff.id}`)
    expect(JSON.stringify(rows)).not.toContain('private')
    const row = (await payload.find({ collection: 'position-grant-history' as never, limit: 1, overrideAccess: true })).docs[0] as never as { id: string }
    const read = (u: U) => payload.find({ collection: 'position-grant-history' as never, user: as(u), overrideAccess: false })
    expect(await refused(read(alice))).toBeTruthy()
    expect((await read(staff)).totalDocs).toBe(6)
    expect(await refused(payload.update({ collection: 'position-grant-history' as never, id: row.id, data: { event: 'grant' } as never, overrideAccess: true }))).toBeTruthy()
    expect(await refused(payload.delete({ collection: 'position-grant-history' as never, id: row.id, overrideAccess: true }))).toBeTruthy()
    expect(await refused(payload.create({ collection: 'position-grant-history' as never, data: { grant: 'x', event: 'grant' } as never, overrideAccess: true }))).toBeTruthy()
    expect(await refused(payload.create({ collection: 'position-grant-history' as never, data: { grant: 'x', event: 'grant' } as never, user: as(staff), overrideAccess: false }))).toBeTruthy()
    expect((await history()).length).toBe(6)
  })

  it('audits pause, resume and end-date changes, before and after', async () => {
    const g = (await live(base())) as never as { id: string }
    log.length = 0
    await update(g.id, { status: 'paused' })
    await update(g.id, { status: 'active' })
    await update(g.id, { endsAt: iso(DAY) })
    expect(log).toEqual(['before:pause', 'after:pause', 'before:resume', 'after:resume', 'before:endDate', 'after:endDate'])
  })

  it('refuses a bulk update by a revoke-only user that would resume grants, and by a user with no rights', async () => {
    const a = (await live(base())) as never as { id: string }
    const b = (await live({ ...base(), scopeId: 'p-2' })) as never as { id: string }
    await update(a.id, { status: 'paused' })
    await update(b.id, { status: 'paused' })
    const bulk = (u: U) =>
      payload.update({ collection: 'position-grants' as never, where: { position: { equals: 'editor' } }, data: { status: 'active' } as never, user: as(u), overrideAccess: false })
    expect(await refused(bulk(revoker))).toMatch(/one at a time/i)
    expect(await refused(bulk(other))).toMatch(/one at a time/i)
    expect(await status(a.id)).toBe('paused')
    expect(await status(b.id)).toBe('paused')
  })

  describe('over REST and GraphQL', () => {
    const api = async (u: U, path: string, method: string, body?: unknown) => {
      const token = (await payload.login({ collection: 'users', data: { email: (u as never as { email: string }).email ?? '', password: PW } })).token!
      const res = await handleEndpoints({
        config: payload.config as never,
        request: new Request(`https://site.example/api${path}`, {
          method,
          headers: { Authorization: `JWT ${token}`, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      })
      return { status: res.status, body: (await res.json()) as Record<string, any> }
    }
    const withEmail = async (u: U) => (await payload.findByID({ collection: 'users', id: u.id })) as never as U

    it('refuses a create, a resume and a bulk resume over REST, and a delete', async () => {
      const g = (await live(base())) as never as { id: string }
      await update(g.id, { status: 'paused' })
      const asOther = await withEmail(other)
      const asRevoker = await withEmail(revoker)
      expect((await api(asOther, '/position-grants', 'POST', base())).status).toBe(403)
      expect((await api(asRevoker, '/position-grants', 'POST', { ...base(), scopeId: 'p-7' })).status).toBe(403)
      expect((await api(asRevoker, `/position-grants/${g.id}`, 'PATCH', { status: 'active' })).status).toBe(403)
      const bulk = await api(asRevoker, '/position-grants?where[position][equals]=editor', 'PATCH', { status: 'active' })
      expect(bulk.body.docs ?? []).toHaveLength(0)
      expect((await api(asRevoker, `/position-grants/${g.id}`, 'DELETE')).status).toBe(403)
      expect((await api(asOther, `/position-grants/${g.id}`, 'GET')).status).toBeGreaterThanOrEqual(400)
      expect(await status(g.id)).toBe('paused')
      expect((await grants()).totalDocs).toBe(1)
    })

    it('refuses a create and a resume over GraphQL', async () => {
      const g = (await live(base())) as never as { id: string }
      await update(g.id, { status: 'paused' })
      const { schema } = configToSchema(payload.config)
      const run = async (u: U, source: string) => {
        const req = await createLocalReq({ user: as(u) }, payload)
        req.user = as(u)
        return graphql({ schema, source, contextValue: { req } })
      }
      const created = await run(other, `mutation { createPositionGrant(data: { holder: "${alice.id}", position: editor, scopeKind: project, scopeId: "p-8" }) { id } }`)
      expect(created.data?.createPositionGrant ?? null).toBeNull()
      expect(created.errors?.length).toBeGreaterThan(0)
      const resumed = await run(revoker, `mutation { updatePositionGrant(id: "${g.id}", data: { status: active }) { id status } }`)
      expect(resumed.data?.updatePositionGrant ?? null).toBeNull()
      expect(resumed.errors?.length).toBeGreaterThan(0)
      expect(await status(g.id)).toBe('paused')
      expect((await grants()).totalDocs).toBe(1)
    })
  })
})

describe('second review fixes', () => {
  const update = (id: string, data: Record<string, unknown>, user: U | null = staff) =>
    payload.update({ collection: 'position-grants' as never, id, data: data as never, user: (user ? as(user) : undefined) as never, overrideAccess: false })

  it('shows the veto the grant with its end date when the holder accepts, so it can refuse a long one', async () => {
    const g = (await grant({ ...base(), endsAt: iso(400 * DAY) })) as never as { id: string }
    answers.refuse = (a) => {
      const end = (a as unknown as { grant: { endsAt?: string } }).grant.endsAt
      return end && Date.parse(end) > Date.now() + 30 * DAY ? 'Too long.' : null
    }
    expect(await refused(accept(g.id))).toBe('Too long.') // server code sees the reason
    expect(await refused(accept(g.id, alice))).toMatch(/not allowed/i) // a person doesn't
    await update(g.id, { endsAt: iso(20 * DAY) })
    await accept(g.id, alice)
    expect(await status0(g.id)).toBe('active')
  })

  it('lets only the host’s canReadPrivate decide who reads notes and history, narrowed by scope', async () => {
    const scoped = await make('scoped@example.com', { level: 'scoped' })
    await live({ ...base(), notes: 'inside' })
    await live({ ...base(), scopeId: 'p-2', notes: 'outside' })
    const read = (u: U) => payload.find({ collection: 'position-grants' as never, user: as(u), overrideAccess: false, sort: 'scopeId' })
    const notes = ((await read(scoped)).docs as never as { notes?: string }[]).map((d) => d.notes ?? null)
    expect(notes).toEqual(['inside', null]) // the granter sees every grant, but notes only for their scope
    const hist = await payload.find({ collection: 'position-grant-history' as never, user: as(scoped), overrideAccess: false })
    expect([...new Set((hist.docs as never as { snapshot: { scopeId: string } }[]).map((h) => h.snapshot.scopeId))]).toEqual(['p-1'])
    expect((await read(staff)).docs.map((d) => (d as never as { notes: string }).notes).sort()).toEqual(['inside', 'outside'])
  })

  it('reads no notes and no history when the host gave no canReadPrivate, even to those who can grant', async () => {
    const site = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('noprivate'), transactionOptions: false }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [positions({ positionTypes: [{ value: 'editor' }], scopeKinds: [{ value: 'project' }], refuseGrant: false, allowWithoutTransactions: true, canGrant: () => true })],
    })
    try {
      const p = await getPayload({ config: site, key: 'noprivate' })
      const u = (await p.create({ collection: 'users', data: { email: 'a@example.com', password: PW } as never })) as unknown as U
      const h = (await p.create({ collection: 'users', data: { email: 'b@example.com', password: PW } as never })) as unknown as U
      await p.create({ collection: 'position-grants' as never, data: { holder: h.id, position: 'editor', scopeKind: 'project', scopeId: 'a', notes: 'secret' } as never, user: as(u), overrideAccess: false })
      const found = (await p.find({ collection: 'position-grants' as never, user: as(u), overrideAccess: false })).docs[0] as never as Record<string, unknown>
      expect(found.position).toBe('editor')
      expect('notes' in found).toBe(false)
      expect(await refused(p.find({ collection: 'position-grant-history' as never, user: as(u), overrideAccess: false }))).toBeTruthy()
    } finally {
      await close(site, 'noprivate')
    }
  })

  it('undoes a grant when its history row can’t be written', async () => {
    const real = payload.create.bind(payload)
    const spy = vi.spyOn(payload, 'create').mockImplementation(((args: { collection: string }) =>
      args.collection === 'position-grant-history' ? Promise.reject(new Error('history store down')) : real(args as never)) as never)
    try {
      expect(await refused(grant(base()))).toBeTruthy()
    } finally {
      spy.mockRestore()
    }
    expect((await grants()).totalDocs).toBe(0)
    const g = (await live(base())) as never as { id: string }
    const spy2 = vi.spyOn(payload, 'create').mockImplementation(((args: { collection: string }) =>
      args.collection === 'position-grant-history' ? Promise.reject(new Error('history store down')) : real(args as never)) as never)
    try {
      expect(await refused(update(g.id, { status: 'paused' }))).toBeTruthy()
    } finally {
      spy2.mockRestore()
    }
    expect(((await payload.findByID({ collection: 'position-grants' as never, id: g.id })) as never as { status: string }).status).toBe('active')
    expect((await history()).length).toBe(2) // the grant and its acceptance
  })

  const noTxSite = (name: string, allow: boolean) =>
    buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri(name), transactionOptions: false }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [positions({ positionTypes: [{ value: 'editor' }], scopeKinds: [{ value: 'project' }], refuseGrant: false, canGrant: () => true, allowWithoutTransactions: allow })],
    })

  it('refuses to start when the database has no transactions, unless the host accepts that', async () => {
    const refusedConfig = await noTxSite('notx', false)
    const okConfig = await noTxSite('notx-ok', true)
    try {
      await expect(getPayload({ config: refusedConfig, key: 'notx' })).rejects.toThrow(/transactions off/)
      const p = await getPayload({ config: okConfig, key: 'notx-ok' })
      expect(p.db).toBeTruthy()
    } finally {
      await close(refusedConfig, 'notx')
      await close(okConfig, 'notx-ok')
    }
  })

  it('still refuses each change on a database with no transactions when start-up was skipped', async () => {
    // getPayload({ disableOnInit: true }) skips the start-up check, so the per-request check is what stands behind it.
    const config = await noTxSite('notx-req', false)
    try {
      const p = await getPayload({ config, key: 'notx-req', disableOnInit: true })
      const u = (await p.create({ collection: 'users', data: { email: 'a@example.com', password: PW } as never })) as unknown as U
      const h = (await p.create({ collection: 'users', data: { email: 'b@example.com', password: PW } as never })) as unknown as U
      const data = { holder: h.id, position: 'editor', scopeKind: 'project', scopeId: 'a' } as never
      expect(await refused(p.create({ collection: 'position-grants' as never, data, user: as(u), overrideAccess: false }))).toMatch(/can’t be done right now/)
      await marker(p.create({ collection: 'position-grants' as never, data, user: as(u), overrideAccess: false }))
      expect((await p.find({ collection: 'position-grants' as never, overrideAccess: true })).totalDocs).toBe(0)
    } finally {
      await close(config, 'notx-req')
    }
  })

  it('checks the adapter for a real transaction: null or undefined refuses, an id is rolled back', async () => {
    // Shaped like db-mongodb with transactionOptions false: beginTransaction is a no-op that returns null.
    const off = { db: { beginTransaction: vi.fn(async () => null), rollbackTransaction: vi.fn(async () => undefined) } }
    await expect(checkTransactions(off as never)).rejects.toThrow(/transactions off/)
    expect(off.db.rollbackTransaction).not.toHaveBeenCalled()
    const undef = { db: { beginTransaction: vi.fn(async () => undefined), rollbackTransaction: vi.fn() } }
    await expect(checkTransactions(undef as never)).rejects.toThrow(/transactions off/)
    const throws = { db: { beginTransaction: vi.fn(async () => { throw new Error('nope') }), rollbackTransaction: vi.fn() } }
    await expect(checkTransactions(throws as never)).rejects.toThrow(/transactions off/)
    await expect(checkTransactions(off as never, true)).resolves.toBeUndefined()
    expect(off.db.beginTransaction).toHaveBeenCalledTimes(1) // the opt-in doesn't even ask
    const on = { db: { beginTransaction: vi.fn(async () => 'tx-1'), rollbackTransaction: vi.fn(async () => undefined) } }
    await expect(checkTransactions(on as never)).resolves.toBeUndefined()
    expect(on.db.rollbackTransaction).toHaveBeenCalledWith('tx-1')
  })
})

describe('follow-ups', () => {
  const update = (id: string, data: Record<string, unknown>, user: U | null = staff) =>
    payload.update({ collection: 'position-grants' as never, id, data: data as never, user: (user ? as(user) : undefined) as never, overrideAccess: false })

  it('passes canReadPrivate no grant for the history, and doesn’t let anyone filter on notes they can’t read', async () => {
    const calls: unknown[] = []
    const site = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('nogrant'), ensureIndexes: true }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [
        positions({
          positionTypes: [{ value: 'editor' }],
          scopeKinds: [{ value: 'project' }],
          refuseGrant: false,
          canGrant: () => true,
          // A host rule written for notes: yes unless the scope is p-9.
          canReadPrivate: ({ grant }) => {
            calls.push(grant)
            return grant?.scopeId !== 'p-9'
          },
        }),
      ],
    })
    try {
      const p = await getPayload({ config: site, key: 'nogrant' })
      await settle(p)
      const u = (await p.create({ collection: 'users', data: { email: 'a@example.com', password: PW } as never })) as unknown as U
      const h = (await p.create({ collection: 'users', data: { email: 'b@example.com', password: PW } as never })) as unknown as U
      await p.create({ collection: 'position-grants' as never, data: { holder: h.id, position: 'editor', scopeKind: 'project', scopeId: 'p-9', notes: 'x' } as never, user: as(u), overrideAccess: false })
      calls.length = 0
      await p.find({ collection: 'position-grant-history' as never, user: as(u), overrideAccess: false })
      expect(calls).toEqual([undefined]) // not a blank grant such as { holder: undefined, ... }
      // Filtering on notes would show which rows match, so with no document the answer for notes is no, and the rule isn't asked.
      calls.length = 0
      const filtered = await refused(p.find({ collection: 'position-grants' as never, where: { notes: { contains: 'x' } }, user: as(u), overrideAccess: false }))
      const hits = filtered === null ? (await p.find({ collection: 'position-grants' as never, where: { notes: { contains: 'x' } }, user: as(u), overrideAccess: false })).totalDocs : 0
      expect(hits).toBe(0)
      expect(calls).not.toContain(undefined)
    } finally {
      await close(site, 'nogrant')
    }
  })

  it('looks for a duplicate grant without a page count, so no count races the find to start the transaction', async () => {
    // With a count, Payload's Mongo adapter sends find and countDocuments at once as the first queries in the
    // transaction, and now and then the server sees the second one first (NoSuchTransaction).
    const spy = vi.spyOn(payload.db, 'find')
    try {
      await live(base())
      const dup = spy.mock.calls.map((c) => c[0] as { collection: string; pagination?: boolean }).filter((a) => a.collection === 'position-grants')
      expect(dup.length).toBeGreaterThan(0)
      for (const a of dup) expect(a.pagination).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('refuses dates that don’t exist and times with no zone, and accepts zoned times', async () => {
    for (const bad of ['2026-02-30', '2027-02-29', '2026-13-01', '2026-04-31', '2099-01-01T10:00', '2099-01-01 10:00:00', '2099-01-01T24:00:00Z', '2099-01-01T10:60Z', '2099-01-01T10:00:00+25:00']) {
      expect(await refused(grant({ ...base(), endsAt: bad })), bad).toMatch(/dates aren’t valid/)
      expect(await refused(grant({ ...base(), startsAt: bad })), bad).toMatch(/dates aren’t valid/)
    }
    const g = (await live({ ...base(), endsAt: iso(DAY) })) as never as { id: string }
    for (const bad of ['2099-02-30', '2099-01-01T10:00']) expect(await refused(update(g.id, { endsAt: bad })), bad).toMatch(/isn’t valid/)
    await live({ ...base(), scopeId: 'p-2', endsAt: '2099-01-01T10:00:00Z' })
    await live({ ...base(), scopeId: 'p-3', endsAt: '2099-01-01T10:00:00+02:00' })
    await live({ ...base(), scopeId: 'p-4', endsAt: '2096-02-29' }) // a real leap day
    expect((await grants()).totalDocs).toBe(4)
  })

  it('shows the veto a null end date when the holder accepts a grant with no end', async () => {
    const seenEnds: unknown[] = []
    answers.refuse = (a) => {
      seenEnds.push((a as unknown as { grant: { endsAt?: unknown } }).grant.endsAt)
      return null
    }
    const g = (await grant({ ...base(), endsAt: iso(5 * DAY) })) as never as { id: string }
    await update(g.id, { endsAt: null })
    expect(seenEnds).toHaveLength(0)
    await accept(g.id, alice)
    expect(seenEnds).toEqual([null])
    seenEnds.length = 0
    await live({ ...base(), scopeId: 'p-2' }) // an open-ended grant, too
    expect(seenEnds).toEqual([null])
  })

  describe('with no canReadPrivate, over REST and GraphQL', () => {
    let p: Payload
    let granter: U & { email: string }
    let gid: string
    let siteConfig: Awaited<ReturnType<typeof buildConfig>> | undefined
    beforeAll(async () => {
      const site = await buildConfig({
        secret: 'test-secret-not-for-production',
        telemetry: false,
        typescript: { autoGenerate: false },
        db: mongooseAdapter({ url: mongo.getUri('noprivate-api'), ensureIndexes: true }),
        collections: [{ slug: 'users', auth: true, fields: [] }],
        plugins: [positions({ positionTypes: [{ value: 'editor' }], scopeKinds: [{ value: 'project' }], refuseGrant: false, canGrant: () => true })],
      })
      siteConfig = site
      p = await getPayload({ config: site, key: 'noprivate-api' })
      await settle(p)
      granter = (await p.create({ collection: 'users', data: { email: 'g@example.com', password: PW } as never })) as never
      const h = (await p.create({ collection: 'users', data: { email: 'h@example.com', password: PW } as never })) as unknown as U
      const g = (await p.create({ collection: 'position-grants' as never, data: { holder: h.id, position: 'editor', scopeKind: 'project', scopeId: 'a', notes: 'secret note' } as never, user: as(granter), overrideAccess: false })) as never as { id: string }
      gid = String(g.id)
    })
    afterAll(async () => {
      if (siteConfig) await close(siteConfig, 'noprivate-api')
    })

    it('hides notes and history over REST', async () => {
      const token = (await p.login({ collection: 'users', data: { email: granter.email, password: PW } })).token!
      const call = async (path: string) => {
        const res = await handleEndpoints({
          config: p.config as never,
          payloadInstanceCacheKey: 'noprivate-api',
          request: new Request(`https://site.example/api${path}`, { method: 'GET', headers: { Authorization: `JWT ${token}` } }),
        })
        return { status: res.status, text: await res.text() }
      }
      const one = await call(`/position-grants/${gid}`)
      expect(one.status).toBe(200)
      expect(one.text).toContain('editor')
      expect(one.text).not.toContain('secret note')
      const list = await call('/position-grants')
      expect(list.text).not.toContain('secret note')
      const hist = await call('/position-grant-history')
      expect(hist.status).toBeGreaterThanOrEqual(400)
      expect(hist.text).not.toContain('"snapshot"')
    })

    it('hides notes and history over GraphQL', async () => {
      const { schema } = configToSchema(p.config)
      const run = async (source: string) => {
        const req = await createLocalReq({ user: as(granter) }, p)
        req.user = as(granter)
        return graphql({ schema, source, contextValue: { req } })
      }
      const grantsRes = await run('{ PositionGrants { docs { id position notes } } }')
      expect(JSON.stringify(grantsRes)).not.toContain('secret note')
      expect((grantsRes.data as never as { PositionGrants: { docs: { position: string }[] } }).PositionGrants.docs[0]!.position).toBe('editor')
      const histRes = await run('{ PositionGrantHistories { docs { id event } } }')
      expect(histRes.errors?.length ?? 0).toBeGreaterThan(0)
      expect(JSON.stringify(histRes.data ?? null)).not.toContain('"event"')
    })
  })
})

describe('third review fixes', () => {
  const update = (id: string, data: Record<string, unknown>, user: U | null = staff) =>
    payload.update({ collection: 'position-grants' as never, id, data: data as never, user: (user ? as(user) : undefined) as never, overrideAccess: false })

  it('refuses a self-grant when the holder is sent as { id }', async () => {
    expect(await refused(grant({ ...base(), holder: { id: staff.id } }))).toMatch(/your own account/)
    expect((await grants()).totalDocs).toBe(0)
  })

  it('records who acted with their auth collection, and leaves grantedBy empty for a user outside the users collection', async () => {
    const g = (await payload.create({
      collection: 'position-grants' as never,
      data: base() as never,
      user: { id: 'x1', collection: 'admins' } as never,
      overrideAccess: true,
    })) as never as { id: string; grantedBy?: unknown }
    expect(g.grantedBy ?? null).toBeNull()
    const rows = (await payload.find({ collection: 'position-grant-history' as never, overrideAccess: true })).docs as never as { by: string }[]
    expect(rows[0]!.by).toBe('admins:x1')
  })

  it('stops someone who can’t read the notes from overwriting them', async () => {
    const g = (await live({ ...base(), notes: 'for staff' })) as never as { id: string }
    expect(await refused(update(g.id, { notes: 'wiped' }, revoker))).toMatch(/can’t change these notes/)
    await update(g.id, { status: 'paused' }, revoker) // other edits are fine, and an unchanged note is fine
    await update(g.id, { notes: 'for staff' }, revoker)
    await update(g.id, { notes: 'edited' })
    const read = (await payload.findByID({ collection: 'position-grants' as never, id: g.id, user: as(staff), overrideAccess: false })) as never as { notes: string }
    expect(read.notes).toBe('edited')
  })

  it('treats only ISO dates as dates: "1", words, numbers and 0 are refused, not read as no date', async () => {
    for (const bad of ['1', 'tomorrow', 0, 5, '2026', true]) {
      expect(await refused(grant({ ...base(), endsAt: bad }))).toMatch(/dates aren’t valid/)
      expect(await refused(grant({ ...base(), startsAt: bad }))).toMatch(/dates aren’t valid/)
    }
    const g = (await live({ ...base(), endsAt: iso(DAY) })) as never as { id: string }
    for (const bad of ['1', 0, 'soon']) expect(await refused(update(g.id, { endsAt: bad }))).toMatch(/isn’t valid/)
    await live({ ...base(), scopeId: 'p-2', endsAt: '' }) // empty means none
    await live({ ...base(), scopeId: 'p-3', startsAt: new Date(Date.now() - DAY).toISOString().slice(0, 10) }) // a plain date is fine
  })

  it('refuses bulk update and bulk delete of the history, even with access skipped', async () => {
    const g = (await live(base())) as never as { id: string }
    await payload.update({ collection: 'position-grants' as never, id: g.id, data: { status: 'paused' } as never, user: as(staff), overrideAccess: false })
    const before = (await history()).length
    const bulkUp = (await payload.update({ collection: 'position-grant-history' as never, where: { event: { exists: true } }, data: { event: 'revoke' } as never, overrideAccess: true }).catch(() => ({ docs: [], errors: [1] }))) as never as { docs: unknown[]; errors: unknown[] }
    const bulkDel = (await payload.delete({ collection: 'position-grant-history' as never, where: { event: { exists: true } }, overrideAccess: true }).catch(() => ({ docs: [], errors: [1] }))) as never as { docs: unknown[]; errors: unknown[] }
    expect(bulkUp.docs).toHaveLength(0)
    expect(bulkDel.docs).toHaveLength(0)
    expect(bulkUp.errors.length + bulkDel.errors.length).toBeGreaterThan(0)
    const asStaff = (u: U) => ({ user: as(u), overrideAccess: false })
    expect(await refused(payload.update({ collection: 'position-grant-history' as never, where: { event: { exists: true } }, data: { event: 'revoke' } as never, ...asStaff(staff) }))).toBeTruthy()
    expect(await refused(payload.delete({ collection: 'position-grant-history' as never, where: { event: { exists: true } }, ...asStaff(staff) }))).toBeTruthy()
    const rows = await history()
    expect(rows.length).toBe(before)
    expect((rows as never as { event: string }[]).map((r) => r.event).sort()).toEqual(['accept', 'grant', 'pause'])
  })
})

describe('plugin', () => {
  it('leaves a config alone when turned off, and adds its collections otherwise', () => {
    const config = { collections: [], secret: 'made-up' } as never
    const off = positions({ enabled: false, positionTypes: [], scopeKinds: [], refuseGrant: false })
    expect(off(config)).toBe(config)
    const on = positions({ positionTypes: [], scopeKinds: [], refuseGrant: false })(config) as { collections: { slug: string }[] }
    expect(on.collections.map((c) => c.slug)).toEqual(['position-grants', 'position-grant-history', 'position-invites', 'position-contacts'])
    expect(() => positions({ positionTypes: [], scopeKinds: [] } as never)(config)).toThrow(/refuseGrant must be/)
  })

  it('refuses at setup any refuseGrant that is not a function or exactly false', () => {
    const config = { collections: [], secret: 'made-up' } as never
    for (const bad of [undefined, null, 0, '', 'no', true, 1, {}, []]) {
      expect(() => positions({ positionTypes: [], scopeKinds: [], refuseGrant: bad } as never)(config), String(bad)).toThrow(/refuseGrant must be/)
    }
    expect(() => positions({ positionTypes: [], scopeKinds: [], refuseGrant: () => null })(config)).not.toThrow()
    expect(() => positions({ positionTypes: [], scopeKinds: [], refuseGrant: false })(config)).not.toThrow()
  })

  it('refuses at setup an allow option that is not exactly true, false or left out', async () => {
    const config = { collections: [], secret: 'made-up' } as never
    const setUp = (name: string, value: unknown) => () => positions({ positionTypes: [], scopeKinds: [], refuseGrant: false, [name]: value } as never)(config)
    for (const name of ['allowWithoutTransactions', 'allowSelfGrant']) {
      for (const bad of ['false', 'true', 'yes', '', 0, 1, null, {}, []]) expect(setUp(name, bad), `${name} ${String(bad)}`).toThrow(`${name} must be exactly true or false`)
      for (const good of [true, false, undefined]) expect(setUp(name, good)).not.toThrow()
    }
    // The exported check reads it the same way.
    const off = { db: { beginTransaction: async () => null } } as never
    for (const loose of ['false', 'yes', 1, {}]) await expect(checkTransactions(off, loose as never)).rejects.toThrow(/transactions off/)
  })

  it('reads anything but true or a real where from canRead and canReadPrivate as no', async () => {
    const answer: { v: unknown } = { v: true }
    const site = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('emptywhere'), transactionOptions: false }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [
        positions({
          positionTypes: [{ value: 'editor' }],
          scopeKinds: [{ value: 'project' }],
          refuseGrant: false,
          allowWithoutTransactions: true,
          canGrant: () => true,
          canRead: () => answer.v as never,
          canReadPrivate: () => answer.v as never,
        }),
      ],
    })
    try {
      const p = await getPayload({ config: site, key: 'emptywhere' })
      const u = (await p.create({ collection: 'users', data: { email: 'a@example.com', password: PW } as never })) as unknown as U
      const h = (await p.create({ collection: 'users', data: { email: 'b@example.com', password: PW } as never })) as unknown as U
      await p.create({ collection: 'position-grants' as never, data: { holder: h.id, position: 'editor', scopeKind: 'project', scopeId: 'a', notes: 'n' } as never, user: as(u), overrideAccess: false })
      const find = (col: string) => p.find({ collection: col as never, user: as(u), overrideAccess: false })
      expect((await find('position-grants')).totalDocs).toBe(1) // true still reads
      expect((await find('position-grant-history')).totalDocs).toBe(1)
      for (const bad of [{}, [], { and: [] }, { or: [{}] }, { scopeId: {} }, { scopeId: 'a' }, { scopeId: null }, 'x', 1, false, null, { and: [{ scopeId: { equals: 'a' } }, []] }, { scopeId: { bogus: 'x' } }, { scopeId: { equals: 'a', bogus: 'x' } }, { or: [{ scopeId: { equals: 'a' } }, { scopeId: { bogus: 'x' } }] }, { 'snapshot.scopeId': { $ne: 'zzz' } }]) {
        answer.v = bad
        expect(await refused(find('position-grants')), JSON.stringify(bad)).toBeTruthy()
        expect(await refused(find('position-grant-history')), JSON.stringify(bad)).toBeTruthy()
      }
      answer.v = { scopeId: { equals: 'a' } } // a real where still works
      expect((await find('position-grants')).totalDocs).toBe(1)
      answer.v = { or: [{ scopeId: { equals: 'a' } }, { scopeId: { equals: 'b' } }] }
      expect((await find('position-grants')).totalDocs).toBe(1)
      answer.v = { scopeId: { in: ['a'], not_equals: 'b' } } // several of Payload's own operators on one field
      expect((await find('position-grants')).totalDocs).toBe(1)
    } finally {
      await close(site, 'emptywhere')
    }
  })
})

describe('fourth review fixes', () => {
  const update = (id: string, data: Record<string, unknown>, user: U | null = staff) =>
    payload.update({ collection: 'position-grants' as never, id: id as never, data: data as never, user: (user ? as(user) : undefined) as never, overrideAccess: false })
  const historyEvents = async () => (await history()).map((h) => (h as never as { event: string }).event).sort()
  const scope = { kind: 'project', id: 'p-1' }

  it('keeps a paused grant paused when its end date is moved later or removed', async () => {
    const g = (await live({ ...base(), endsAt: iso(DAY) })) as never as { id: string }
    await update(g.id, { status: 'paused' })
    expect(((await update(g.id, { endsAt: iso(9 * DAY) })) as never as { status: string }).status).toBe('paused')
    expect(((await update(g.id, { endsAt: null })) as never as { status: string }).status).toBe('paused')
    expect(await status0(g.id)).toBe('paused')
    // The holder can't accept a paused grant, so nothing starts again until staff resume it and the holder accepts.
    expect(await refused(accept(g.id, alice))).toBeTruthy()
    expect(await hasPosition(payload, as(alice), 'editor', scope)).toBe(false)
    expect(((await update(g.id, { status: 'active' })) as never as { status: string }).status).toBe('pending')
    expect(await hasPosition(payload, as(alice), 'editor', scope)).toBe(false)
    await accept(g.id, alice)
    expect(await hasPosition(payload, as(alice), 'editor', scope)).toBe(true)
  })

  it('runs beforeAccept and afterAccept around an accept, once each, and not for a refused accept', async () => {
    const g = (await grant(base())) as never as { id: string }
    expect(accepts).toEqual([])
    answers.refuse = () => 'No.'
    await refused(accept(g.id, alice))
    expect(accepts).toEqual([])
    delete answers.refuse
    await accept(g.id, alice)
    expect(accepts).toEqual(['before:accept', 'after:accept'])
    expect(await historyEvents()).toEqual(['accept', 'grant'])
  })

  it('stops an accept when beforeAccept fails, and leaves the grant pending', async () => {
    const g = (await grant(base())) as never as { id: string }
    answers.beforeAccept = () => {
      throw new Error('audit store down')
    }
    expect(await refused(accept(g.id, alice))).toMatch(/can’t be recorded/)
    expect(await status0(g.id)).toBe('pending')
    expect(await historyEvents()).toEqual(['grant'])
  })

  const clean = /not allowed|just changed|final|can’t be/i
  it('lets one of several simultaneous accepts through and gives the rest a clean refusal', async () => {
    for (let round = 0; round < 5; round++) {
      const g = (await grant({ ...base(), scopeId: `r-${round}` })) as never as { id: string }
      const out = await Promise.allSettled([accept(g.id, alice), accept(g.id, alice), accept(g.id, alice), accept(g.id, alice)])
      const won = out.filter((o) => o.status === 'fulfilled')
      expect(won.length, `round ${round}`).toBe(1)
      for (const o of out) if (o.status === 'rejected') expect(String((o.reason as Error).message), String(o.reason)).toMatch(clean)
      for (const o of out) if (o.status === 'rejected') expect((o.reason as { status?: number }).status, String(o.reason)).toBe(403)
      expect(await status0(g.id)).toBe('active')
    }
    expect((await historyEvents()).filter((e) => e === 'accept')).toHaveLength(5)
  })

  it('settles an accept racing a revoke into one outcome, with a clean refusal for the loser', async () => {
    for (let round = 0; round < 5; round++) {
      const g = (await grant({ ...base(), scopeId: `v-${round}` })) as never as { id: string }
      const out = await Promise.allSettled([accept(g.id, alice), update(g.id, { status: 'revoked' }, revoker)])
      for (const o of out) if (o.status === 'rejected') {
        expect(String((o.reason as Error).message), String(o.reason)).toMatch(clean)
        expect((o.reason as { status?: number }).status).toBe(403)
      }
      expect(out.some((o) => o.status === 'fulfilled'), `round ${round}`).toBe(true)
      const end = await status0(g.id)
      expect(['active', 'revoked']).toContain(end)
      const events = (await historyEvents()).length
      expect(events).toBeGreaterThan(0)
    }
  })
})

describe('fifth review fixes: only the plugin sets pending', () => {
  const update = (id: string, data: Record<string, unknown>, user: U | null = staff) =>
    payload.update({ collection: 'position-grants' as never, id: id as never, data: data as never, user: (user ? as(user) : undefined) as never, overrideAccess: false })
  const withEmail = async (u: U) => (await payload.findByID({ collection: 'users', id: u.id })) as never as U
  const api = async (u: U, path: string, method: string, body?: unknown) => {
    const token = (await payload.login({ collection: 'users', data: { email: (u as never as { email: string }).email ?? '', password: PW } })).token!
    const res = await handleEndpoints({
      config: payload.config as never,
      request: new Request(`https://site.example/api${path}`, {
        method,
        headers: { Authorization: `JWT ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    })
    return { status: res.status, body: (await res.json()) as Record<string, any> }
  }
  const gql = async (u: U, source: string) => {
    const { schema } = configToSchema(payload.config)
    const req = await createLocalReq({ user: as(u) }, payload)
    req.user = as(u)
    return graphql({ schema, source, contextValue: { req } })
  }
  const pendingRefusal = /pending by the plugin/
  /** Server code: no user, access skipped. */
  const server = (id: string, data: Record<string, unknown>) =>
    payload.update({ collection: 'position-grants' as never, id: id as never, data: data as never, overrideAccess: true })

  it('refuses pending from a revoke-only user on a paused grant, so the holder can’t accept their way back in (local API)', async () => {
    const g = (await live(base())) as never as { id: string }
    await update(g.id, { status: 'paused' })
    const before = (await history()).length
    expect(await refused(update(g.id, { status: 'pending' }, revoker))).toMatch(pendingRefusal)
    expect(await status0(g.id)).toBe('paused')
    expect(await refused(accept(g.id, alice))).toBeTruthy()
    expect(await status0(g.id)).toBe('paused')
    expect(await hasPosition(payload, as(alice), 'editor', { kind: 'project', id: 'p-1' })).toBe(false)
    expect((await history()).length).toBe(before)
  })

  it('refuses pending from a paused holder who may not grant to themselves', async () => {
    const g = (await payload.create({ collection: 'position-grants' as never, data: { ...base(), holder: staff.id } as never, overrideAccess: true })) as never as { id: string }
    await accept(g.id)
    await update(g.id, { status: 'paused' }, revoker)
    expect(await refused(update(g.id, { status: 'pending' }, staff))).toMatch(pendingRefusal)
    expect(await status0(g.id)).toBe('paused')
    expect(await refused(accept(g.id, staff))).toBeTruthy()
    expect(await hasPosition(payload, as(staff), 'editor', { kind: 'project', id: 'p-1' })).toBe(false)
  })

  it('refuses pending on an active grant, and writes no history row or audit event for it', async () => {
    const g = (await live(base())) as never as { id: string }
    const rows = (await history()).length
    log.length = 0
    for (const u of [staff, revoker]) expect(await refused(update(g.id, { status: 'pending' }, u)), String(u.level)).toMatch(pendingRefusal)
    expect(await refused(server(g.id, { status: 'pending' }))).toMatch(pendingRefusal)
    expect(await refused(update(g.id, { status: 'pending' }, alice))).toBeTruthy()
    expect(await status0(g.id)).toBe('active')
    expect((await history()).length).toBe(rows)
    expect(log).toEqual([])
    expect(await hasPosition(payload, as(alice), 'editor', { kind: 'project', id: 'p-1' })).toBe(true)
  })

  it('refuses a client-set pending on create, for a user and for server code, and still makes pending grants itself', async () => {
    expect(await refused(grant({ ...base(), status: 'pending' }))).toMatch(pendingRefusal)
    expect(await refused(payload.create({ collection: 'position-grants' as never, data: { ...base(), status: 'pending' } as never, overrideAccess: true }))).toMatch(pendingRefusal)
    expect((await grants()).totalDocs).toBe(0)
    expect(((await grant(base())) as never as { status: string }).status).toBe('pending')
  })

  it('still lets a pending grant be edited with its status left as pending, and still puts a resume or an extension back to pending', async () => {
    const g = (await grant({ ...base(), endsAt: iso(5 * DAY) })) as never as { id: string }
    expect(((await update(g.id, { status: 'pending', notes: 'made up' })) as never as { status: string }).status).toBe('pending')
    await accept(g.id, alice)
    expect(((await update(g.id, { endsAt: iso(30 * DAY) })) as never as { status: string }).status).toBe('pending')
    await accept(g.id, alice)
    await update(g.id, { status: 'paused' })
    expect(((await update(g.id, { status: 'active' })) as never as { status: string }).status).toBe('pending')
  })

  it('refuses pending over REST on create and update, and nothing changes', async () => {
    const g = (await live(base())) as never as { id: string }
    const asRevoker = await withEmail(revoker)
    const asStaff = await withEmail(staff)
    const asAlice = await withEmail(alice)
    await update(g.id, { status: 'paused' })
    for (const u of [asRevoker, asStaff, asAlice]) {
      const r = await api(u, `/position-grants/${g.id}`, 'PATCH', { status: 'pending' })
      expect(r.status).toBe(403)
    }
    expect((await api(asStaff, '/position-grants', 'POST', { ...base(), scopeId: 'p-9', status: 'pending' })).status).toBe(403)
    expect(await status0(g.id)).toBe('paused')
    expect((await api(asAlice, `/position-grants/${g.id}`, 'PATCH', { status: 'active' })).status).toBe(403)
    expect((await grants()).totalDocs).toBe(1)
    const rows = (await history()).length
    await update(g.id, { status: 'active' }) // staff resumes: pending, as before
    await accept(g.id, alice)
    expect((await history()).length).toBeGreaterThan(rows)
  })

  it('refuses pending over GraphQL on create and update', async () => {
    const g = (await live(base())) as never as { id: string }
    const created = await gql(staff, `mutation { createPositionGrant(data: { holder: "${alice.id}", position: editor, scopeKind: project, scopeId: "p-8", status: pending }) { id } }`)
    expect(created.data?.createPositionGrant ?? null).toBeNull()
    expect(created.errors?.length).toBeGreaterThan(0)
    for (const u of [staff, revoker, alice]) {
      const r = await gql(u, `mutation { updatePositionGrant(id: "${g.id}", data: { status: pending }) { id status } }`)
      expect(r.data?.updatePositionGrant ?? null).toBeNull()
      expect(r.errors?.length).toBeGreaterThan(0)
    }
    expect(await status0(g.id)).toBe('active')
    expect((await grants()).totalDocs).toBe(1)
  })

  it('refuses a null, empty or unknown status on update, for users and server code, and the grant is unchanged', async () => {
    const g = (await live(base())) as never as { id: string }
    const rows = (await history()).length
    log.length = 0
    for (const bad of [null, '', 'bogus', 0, false]) {
      for (const u of [staff, revoker])
        expect(await refused(update(g.id, { status: bad }, u)), `${String(bad)} ${String(u.level)}`).toMatch(/unknown status/i)
      expect(await refused(server(g.id, { status: bad })), String(bad)).toMatch(/unknown status/i)
      expect(await refused(update(g.id, { status: bad }, alice)), String(bad)).toBeTruthy()
    }
    // a bulk update by where is refused outright, so it changes nothing
    expect(await refused(payload.update({ collection: 'position-grants' as never, where: { position: { equals: 'editor' } }, data: { status: null } as never, overrideAccess: true }))).toMatch(/one at a time/i)
    expect(await status0(g.id)).toBe('active')
    expect((await history()).length).toBe(rows)
    expect(log).toEqual([])
    expect(await hasPosition(payload, as(alice), 'editor', { kind: 'project', id: 'p-1' })).toBe(true)
    // the grant can still be revoked, so it was not left final
    await update(g.id, { status: 'revoked' }, revoker)
    expect(await status0(g.id)).toBe('revoked')
  })

  it('refuses a null status over REST (single and bulk) and GraphQL, and the grant is unchanged', async () => {
    const g = (await live(base())) as never as { id: string }
    const rows = (await history()).length
    for (const u of [await withEmail(staff), await withEmail(revoker)]) {
      expect((await api(u, `/position-grants/${g.id}`, 'PATCH', { status: null })).status).toBe(403)
      expect((await api(u, `/position-grants/${g.id}`, 'PATCH', { status: '' })).status).toBe(403)
      const bulk = await api(u, '/position-grants?where[position][equals]=editor', 'PATCH', { status: null })
      expect(bulk.body.docs ?? []).toHaveLength(0)
      const r = await gql(u, `mutation { updatePositionGrant(id: "${g.id}", data: { status: null }) { id status } }`)
      expect(r.data?.updatePositionGrant ?? null).toBeNull()
      expect(r.errors?.length).toBeGreaterThan(0)
    }
    expect(await status0(g.id)).toBe('active')
    expect((await history()).length).toBe(rows)
    expect(await hasPosition(payload, as(alice), 'editor', { kind: 'project', id: 'p-1' })).toBe(true)
  })

  it('hides the status field on the create form, where the plugin sets it', () => {
    const col = payload.config.collections.find((c) => c.slug === 'position-grants')!
    const field = col.fields.find((f) => (f as { name?: string }).name === 'status') as { admin?: { condition?: (d: unknown) => boolean } }
    expect(field.admin?.condition?.({})).toBe(false)
    expect(field.admin?.condition?.({ id: 'abc' })).toBe(true)
  })
})

describe('fifth review fixes: where answers use Payload’s operators only', () => {
  it('reads a canRead or canReadPrivate where with an unknown operator as no, for grants and history', async () => {
    const answer: { v: unknown } = { v: true }
    const site = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('bogusop'), transactionOptions: false }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [
        positions({
          positionTypes: [{ value: 'editor' }],
          scopeKinds: [{ value: 'project' }],
          refuseGrant: false,
          allowWithoutTransactions: true,
          canGrant: () => true,
          canRead: () => answer.v as never,
          canReadPrivate: () => answer.v as never,
        }),
      ],
    })
    try {
      const p = await getPayload({ config: site, key: 'bogusop' })
      const u = (await p.create({ collection: 'users', data: { email: 'a@example.com', password: PW } as never })) as unknown as U
      const h = (await p.create({ collection: 'users', data: { email: 'b@example.com', password: PW } as never })) as unknown as U
      for (const scopeId of ['a', 'b'])
        await p.create({ collection: 'position-grants' as never, data: { holder: h.id, position: 'editor', scopeKind: 'project', scopeId } as never, user: as(u), overrideAccess: false })
      const find = (col: string) => p.find({ collection: col as never, user: as(u), overrideAccess: false })
      for (const bad of [{ scopeId: { bogus: 'x' } }, { scopeId: { $ne: 'zzz' } }, { scopeId: { equals: 'a', $where: 'x' } }, { and: [{ scopeId: { equals: 'a' } }, { scopeId: { nope: 1 } }] }]) {
        answer.v = bad
        expect(await refused(find('position-grants')), JSON.stringify(bad)).toBeTruthy()
        answer.v = { 'snapshot.scopeId': (bad as { scopeId: unknown }).scopeId ?? { nope: 1 } }
        expect(await refused(find('position-grant-history')), JSON.stringify(bad)).toBeTruthy()
      }
      answer.v = { scopeId: { equals: 'a' } }
      expect((await find('position-grants')).totalDocs).toBe(1)
    } finally {
      await close(site, 'bogusop')
    }
  })
})

describe('sixth review fixes: a host where on a field the history lacks', () => {
  it('returns no history rows, not a 500, and still reads a where on the history’s own fields', async () => {
    const answer: { v: unknown } = { v: true }
    const site = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('histwhere'), transactionOptions: false }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [
        positions({
          positionTypes: [{ value: 'editor' }],
          scopeKinds: [{ value: 'project' }],
          refuseGrant: false,
          allowWithoutTransactions: true,
          canGrant: () => true,
          canReadPrivate: () => answer.v as never,
        }),
      ],
    })
    try {
      const p = await getPayload({ config: site, key: 'histwhere' })
      const u = (await p.create({ collection: 'users', data: { email: 'a@example.com', password: PW } as never })) as unknown as U
      const h = (await p.create({ collection: 'users', data: { email: 'b@example.com', password: PW } as never })) as unknown as U
      await p.create({ collection: 'position-grants' as never, data: { holder: h.id, position: 'editor', scopeKind: 'project', scopeId: 'a' } as never, user: as(u), overrideAccess: false })
      const find = () => p.find({ collection: 'position-grant-history' as never, user: as(u), overrideAccess: false })
      expect((await find()).totalDocs).toBe(1)
      for (const w of [{ scopeId: { equals: 'a' } }, { or: [{ event: { equals: 'grant' } }, { scopeKind: { equals: 'project' } }] }]) {
        answer.v = w
        expect((await find()).totalDocs, JSON.stringify(w)).toBe(0)
      }
      answer.v = { 'snapshot.scopeId': { equals: 'a' } }
      expect((await find()).totalDocs).toBe(1)
      answer.v = { and: [{ event: { equals: 'grant' } }, { 'snapshot.scopeId': { equals: 'b' } }] }
      expect((await find()).totalDocs).toBe(0)
    } finally {
      await close(site, 'histwhere')
    }
  })
})

describe('seventh review fixes: no bulk update, no leftover bump, clean refusals', () => {
  const withEmail = async (u: U) => (await payload.findByID({ collection: 'users', id: u.id })) as never as U
  const api = async (u: U, path: string, method: string, body?: unknown) => {
    const token = (await payload.login({ collection: 'users', data: { email: (u as never as { email: string }).email ?? '', password: PW } })).token!
    const res = await handleEndpoints({
      config: payload.config as never,
      request: new Request(`https://site.example/api${path}`, {
        method,
        headers: { Authorization: `JWT ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    })
    return { status: res.status, body: (await res.json()) as Record<string, any> }
  }
  const stamps = async (id: string | number) => {
    const d = (await payload.findByID({ collection: 'position-grants' as never, id: id as never })) as never as { status: string; createdAt: string; updatedAt: string }
    return { status: d.status, created: d.createdAt, updated: d.updatedAt }
  }
  const pendingFor = async (holder: U) => (await grant({ ...base(), holder: holder.id })) as never as { id: string }

  it('refuses a bulk accept through the Local API, for the holder and for server code, and leaves updatedAt alone', async () => {
    const minor = await pendingFor(kid)
    const adult = await pendingFor(alice)
    const rows = (await history()).length
    const before = [await stamps(minor.id), await stamps(adult.id)]
    const bulk = (user: U | null) =>
      payload.update({ collection: 'position-grants' as never, where: { position: { equals: 'editor' } }, data: { status: 'active' } as never, user: (user ? as(user) : undefined) as never, overrideAccess: !user })
    for (const u of [kid, alice, staff, null]) expect(await refused(bulk(u)), String(u?.level)).toMatch(/one at a time/i)
    expect([await stamps(minor.id), await stamps(adult.id)]).toEqual(before)
    expect((await history()).length).toBe(rows)
    expect(accepts).toEqual([])
  })

  it('refuses a bulk accept over REST, and leaves updatedAt alone for a vetoed minor', async () => {
    const minor = await pendingFor(kid)
    const adult = await pendingFor(alice)
    const before = [await stamps(minor.id), await stamps(adult.id)]
    for (const u of [await withEmail(kid), await withEmail(alice), await withEmail(staff)]) {
      const res = await api(u, '/position-grants?where[position][equals]=editor', 'PATCH', { status: 'active' })
      expect(res.status, String(u.level)).toBe(403)
      expect(res.body.docs ?? []).toHaveLength(0)
    }
    expect([await stamps(minor.id), await stamps(adult.id)]).toEqual(before)
  })

  it('still lets the holder accept one grant by id, and a vetoed minor gets a plain refusal with no bump', async () => {
    const minor = await pendingFor(kid)
    const adult = await pendingFor(alice)
    const mBefore = await stamps(minor.id)
    expect(await refused(accept(minor.id, kid))).toBeTruthy()
    expect(await stamps(minor.id)).toEqual(mBefore)
    expect(((await accept(adult.id, alice)) as never as { status: string }).status).toBe('active')
  })

  it('leaves the grant unchanged when the history write fails, for one update and for a bulk one', async () => {
    const adult = await pendingFor(alice)
    const rows = (await history()).length
    const before = await stamps(adult.id)
    const real = payload.create.bind(payload)
    const spy = vi.spyOn(payload, 'create').mockImplementation(((args: { collection: string }) =>
      args.collection === 'position-grant-history' ? Promise.reject(new Error('history down')) : real(args as never)) as never)
    try {
      expect(await refused(accept(adult.id))).toBeTruthy()
      const bulk = await payload
        .update({ collection: 'position-grants' as never, where: { position: { equals: 'editor' } }, data: { status: 'active' } as never, overrideAccess: true })
        .catch(() => 'refused')
      expect(bulk === 'refused' || (bulk as { docs: unknown[] }).docs.length === 0).toBe(true)
    } finally {
      spy.mockRestore()
    }
    expect(await stamps(adult.id)).toEqual(before)
    expect((await history()).length).toBe(rows)
  })

  it('names no button with a trailing period: the plugin has no buttons, so its labels are checked instead', () => {
    const labels: string[] = []
    for (const slug of ['position-grants', 'position-grant-history']) {
      const col = payload.config.collections.find((c) => c.slug === slug)!
      const l = col.labels as { singular?: unknown; plural?: unknown }
      for (const x of [l?.singular, l?.plural]) if (typeof x === 'string') labels.push(x)
      for (const f of col.fields as unknown as { label?: unknown; options?: ({ label?: unknown } | string)[] }[]) {
        if (typeof f.label === 'string') labels.push(f.label)
        for (const o of f.options ?? []) if (typeof o === 'object' && typeof o.label === 'string') labels.push(o.label)
      }
    }
    expect(labels.length).toBeGreaterThan(5)
    for (const l of labels) expect(l.trimEnd().endsWith('.') && !l.trimEnd().endsWith('...'), l).toBe(false)
  })
})

describe('seventh review fixes: a where on a field a collection lacks', () => {
  it('answers a dotted where on a text field of the history, and an unknown field on grants, with no rows and no 500', async () => {
    const answer: { v: unknown } = { v: true }
    const site = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('sevenwhere'), transactionOptions: false }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [
        positions({
          positionTypes: [{ value: 'editor' }],
          scopeKinds: [{ value: 'project' }],
          refuseGrant: false,
          allowWithoutTransactions: true,
          canGrant: () => true,
          canRead: () => answer.v as never,
          canReadPrivate: () => answer.v as never,
        }),
      ],
    })
    try {
      const p = await getPayload({ config: site, key: 'sevenwhere' })
      const u = (await p.create({ collection: 'users', data: { email: 'a@example.com', password: PW } as never })) as unknown as U
      const h = (await p.create({ collection: 'users', data: { email: 'b@example.com', password: PW } as never })) as unknown as U
      await p.create({ collection: 'position-grants' as never, data: { holder: h.id, position: 'editor', scopeKind: 'project', scopeId: 'a' } as never, user: as(u), overrideAccess: false })
      const find = (col: string) => p.find({ collection: col as never, user: as(u), overrideAccess: false })
      for (const w of [{ 'grant.holder': { equals: 'x' } }, { 'by.x': { exists: true } }, { 'event.x': { equals: 'grant' } }, { and: [{ event: { equals: 'grant' } }, { 'grant.holder': { equals: 'x' } }] }]) {
        answer.v = w
        expect(((await find('position-grant-history')) as { totalDocs: number }).totalDocs, JSON.stringify(w)).toBe(0)
      }
      for (const w of [{ nothing: { equals: 'x' } }, { 'scopeId.x': { equals: 'a' } }, { 'status.x': { equals: 'pending' } }, { or: [{ scopeId: { equals: 'a' } }, { nothing: { equals: 'x' } }] }]) {
        answer.v = w
        expect(((await find('position-grants')) as { totalDocs: number }).totalDocs, JSON.stringify(w)).toBe(0)
      }
      // a real where, and a dotted one into the holder relationship, still work
      answer.v = { scopeId: { equals: 'a' } }
      expect(((await find('position-grants')) as { totalDocs: number }).totalDocs).toBe(1)
      answer.v = { 'holder.email': { equals: 'b@example.com' } }
      expect(((await find('position-grants')) as { totalDocs: number }).totalDocs).toBe(1)
      answer.v = { 'snapshot.scopeId': { equals: 'a' } }
      expect(((await find('position-grant-history')) as { totalDocs: number }).totalDocs).toBe(1)
    } finally {
      await close(site, 'sevenwhere')
    }
  })

  it('does not 500 for a signed-in client that filters on a field grants or history lack, over REST', async () => {
    const token = (await payload.login({ collection: 'users', data: { email: 'staff@example.com', password: PW } })).token!
    const get = async (path: string) =>
      (await handleEndpoints({ config: payload.config as never, request: new Request(`https://site.example/api${path}`, { method: 'GET', headers: { Authorization: `JWT ${token}` } }) })).status
    for (const path of ['/position-grants?where[nothing][equals]=x', '/position-grants?where[scopeId.x][equals]=x', '/position-grant-history?where[grant.holder][equals]=x', '/position-grant-history?where[nothing][equals]=x'])
      expect(await get(path), path).toBeLessThan(500)
  })
})

describe('eighth review fixes: the lock is taken only after every refusal', () => {
  const stamp = async (id: string | number) => {
    const d = (await payload.findByID({ collection: 'position-grants' as never, id: id as never })) as never as Record<string, unknown>
    return JSON.stringify(d)
  }
  const edit = (id: string | number, notes: string) =>
    payload.update({ collection: 'position-grants' as never, id: id as never, data: { notes } as never, user: as(staff), overrideAccess: false })

  it('does not make a granter edit fail while a vetoed minor accept is in flight (no minors oracle)', async () => {
    const minor = (await grant({ ...base(), holder: kid.id })) as never as { id: string }
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let inVeto!: () => void
    const reached = new Promise<void>((r) => (inVeto = r))
    answers.refuse = (() => {
      inVeto()
      return gate.then(() => 'Not available for this account.')
    }) as never
    const accepting = refused(accept(minor.id, kid))
    await reached
    // The accept is paused inside the veto. The granter edits now.
    const edited = await refused(edit(minor.id, 'a note'))
    release()
    expect(await accepting).toBeTruthy()
    expect(edited).toBeNull()
  })

  it('never writes the row for a refused accept, so the lock cannot be seen', async () => {
    const minor = (await grant({ ...base(), holder: kid.id })) as never as { id: string }
    const adult = (await grant({ ...base(), holder: alice.id, scopeId: 'p-2' })) as never as { id: string }
    const writes: unknown[] = []
    const real = payload.db.updateOne.bind(payload.db)
    const spy = vi.spyOn(payload.db, 'updateOne').mockImplementation(((a: { collection: string; data: Record<string, unknown> }) => {
      if (a.collection === 'position-grants') writes.push(a.data)
      return real(a as never)
    }) as never)
    try {
      expect(await refused(accept(minor.id, kid))).toBeTruthy()
      expect(await refused(payload.update({ collection: 'position-grants' as never, id: minor.id as never, data: { holder: staff.id } as never, user: as(staff), overrideAccess: false }))).toBeTruthy()
      expect(await refused(payload.update({ collection: 'position-grants' as never, id: minor.id as never, data: { status: 'bogus' } as never, user: as(staff), overrideAccess: false }))).toBeTruthy()
      expect(writes).toEqual([])
      // a legitimate change still takes the lock and writes
      expect(((await accept(adult.id, alice)) as never as { status: string }).status).toBe('active')
      expect(writes.length).toBeGreaterThan(0)
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps the race protection for legitimate writes: four accepts at once give one winner and clean refusals', async () => {
    const adult = (await grant({ ...base(), holder: alice.id })) as never as { id: string }
    const results = await Promise.all([0, 1, 2, 3].map(() => refused(accept(adult.id, alice))))
    expect(results.filter((r) => r === null).length).toBeGreaterThanOrEqual(1)
    for (const r of results) if (r !== null) expect(r).toMatch(/just changed|final|already|can’t|forbidden|not allowed/i)
    expect(await status0(adult.id)).toBe('active')
  })

  describe('with transactions off', () => {
    it('maps the duplicate-key error of two identical simultaneous grants to the same clean refusal', async () => {
      const site = await buildConfig({
        secret: 'test-secret-not-for-production',
        telemetry: false,
        typescript: { autoGenerate: false },
        db: mongooseAdapter({ url: mongo.getUri('eightdup'), transactionOptions: false }),
        collections: [{ slug: 'users', auth: true, fields: [] }],
        plugins: [positions({ positionTypes: [{ value: 'editor' }], scopeKinds: [{ value: 'project' }], refuseGrant: false, allowWithoutTransactions: true, canGrant: () => true })],
      })
      try {
        const p = await getPayload({ config: site, key: 'eightdup' })
        await settle(p)
        const g = (await p.create({ collection: 'users', data: { email: 'g@example.com', password: PW } as never })) as unknown as U
        const h = (await p.create({ collection: 'users', data: { email: 'h@example.com', password: PW } as never })) as unknown as U
        for (let round = 0; round < 3; round++) {
          const one = () =>
            p
              .create({ collection: 'position-grants' as never, data: { holder: h.id, position: 'editor', scopeKind: 'project', scopeId: `r${round}` } as never, user: as(g), overrideAccess: false })
              .then(() => 'ok', (e: Error & { status?: number }) => `${e.status}:${e.message}`)
          const out = await Promise.all([one(), one()])
          expect(out.filter((o) => o === 'ok'), JSON.stringify(out)).toHaveLength(1)
          expect(out.find((o) => o !== 'ok')).toBe('403:That account already holds this position here.')
        }
      } finally {
        await close(site, 'eightdup')
      }
    })

    it('leaves the whole row byte-identical after a refused accept, field check or bad status', async () => {
      const site = await buildConfig({
        secret: 'test-secret-not-for-production',
        telemetry: false,
        typescript: { autoGenerate: false },
        db: mongooseAdapter({ url: mongo.getUri('eightnotx'), transactionOptions: false }),
        collections: [{ slug: 'users', auth: true, fields: [{ name: 'underage', type: 'checkbox' }] }],
        plugins: [
          positions({
            positionTypes: [{ value: 'editor' }],
            scopeKinds: [{ value: 'project' }],
            allowWithoutTransactions: true,
            canGrant: () => true,
            refuseGrant: ({ holder }) => ((holder as { underage?: boolean }).underage ? 'No.' : null),
          }),
        ],
      })
      try {
        const p = await getPayload({ config: site, key: 'eightnotx' })
        await settle(p)
        const g = (await p.create({ collection: 'users', data: { email: 'g@example.com', password: PW } as never })) as unknown as U
        const m = (await p.create({ collection: 'users', data: { email: 'm@example.com', password: PW, underage: true } as never })) as unknown as U
        const row = (await p.create({ collection: 'position-grants' as never, data: { holder: m.id, position: 'editor', scopeKind: 'project', scopeId: 'a' } as never, user: as(g), overrideAccess: false })) as never as { id: string }
        const read = async () => JSON.stringify(await p.findByID({ collection: 'position-grants' as never, id: row.id as never }))
        const before = await read()
        await new Promise((r) => setTimeout(r, 15))
        const upd = (data: Record<string, unknown>, user?: U) =>
          refused(p.update({ collection: 'position-grants' as never, id: row.id as never, data: data as never, user: (user ? as(user) : undefined) as never, overrideAccess: !user }))
        const tries = [
          upd({ status: 'active' }, m),
          upd({ status: 'active' }),
          upd({ status: 'bogus' }, g),
          upd({ scopeId: 'b' }, g),
        ]
        for (const t of tries) expect(await t).toBeTruthy()
        expect(await read()).toBe(before)
      } finally {
        await close(site, 'eightnotx')
      }
    })
  })
})

describe('eighth review fixes: where on a relationship, and two identical grants at once', () => {
  it('answers a host where that dots into a field the accounts collection lacks with no rows, not a 500', async () => {
    const answer: { v: unknown } = { v: true }
    const site = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('eightwhere'), transactionOptions: false }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [positions({ positionTypes: [{ value: 'editor' }], scopeKinds: [{ value: 'project' }], refuseGrant: false, allowWithoutTransactions: true, canGrant: () => true, canRead: () => answer.v as never })],
    })
    try {
      const p = await getPayload({ config: site, key: 'eightwhere' })
      const u = (await p.create({ collection: 'users', data: { email: 'a@example.com', password: PW } as never })) as unknown as U
      const h = (await p.create({ collection: 'users', data: { email: 'b@example.com', password: PW } as never })) as unknown as U
      await p.create({ collection: 'position-grants' as never, data: { holder: h.id, position: 'editor', scopeKind: 'project', scopeId: 'a' } as never, user: as(u), overrideAccess: false })
      const total = async () => ((await p.find({ collection: 'position-grants' as never, user: as(u), overrideAccess: false })) as { totalDocs: number }).totalDocs
      for (const w of [{ 'holder.bogus': { equals: 'x' } }, { 'grantedBy.nothing.deeper': { exists: true } }, { or: [{ scopeId: { equals: 'a' } }, { 'revokedBy.bogus': { equals: 'x' } }] }]) {
        answer.v = w
        expect(await total(), JSON.stringify(w)).toBe(0)
      }
      answer.v = { 'holder.email': { equals: 'b@example.com' } }
      expect(await total()).toBe(1)
      answer.v = { 'holder.id': { equals: h.id } }
      expect(await total()).toBe(1)
    } finally {
      await close(site, 'eightwhere')
    }
  })

  it('gives one 201 and one clean refusal when two identical grants arrive at once', async () => {
    const body = { ...base() }
    for (let round = 0; round < 3; round++) {
      body.scopeId = `race-${round}`
      const out = await Promise.all([0, 1].map(() => grant({ ...body }).then(() => 'ok', (e: Error & { status?: number }) => `${e.status ?? '?'}:${e.message}`)))
      expect(out.filter((o) => o === 'ok'), JSON.stringify(out)).toHaveLength(1)
      const other = out.find((o) => o !== 'ok')!
      expect(other).toMatch(/^403:/)
      expect(other).toMatch(/already holds this position here/i)
    }
    expect((await grants()).docs.filter((d) => String((d as never as { scopeId: string }).scopeId).startsWith('race-'))).toHaveLength(3)
  })
})

describe('ninth review fixes: the lock follows host hooks, opt-out mode never bumps, nested wheres, narrow duplicate mapping', () => {
  /** A plugin that runs after positions and adds a beforeChange hook to the grants, as a host would. */
  const hostHook = (hook: () => void) => (config: Awaited<ReturnType<typeof buildConfig>> | never) => {
    const c = config as { collections?: { slug: string; hooks?: { beforeChange?: unknown[] } }[] }
    for (const col of c.collections ?? [])
      if (col.slug === 'position-grants') col.hooks = { ...col.hooks, beforeChange: [...(col.hooks?.beforeChange ?? []), hook] }
    return config as never
  }
  const siteWith = async (key: string, transactions: boolean, hook: () => void) =>
    buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri(key), ...(transactions ? {} : { transactionOptions: false }) }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [
        positions({ positionTypes: [{ value: 'editor' }], scopeKinds: [{ value: 'project' }], refuseGrant: false, allowWithoutTransactions: !transactions, canGrant: () => true }),
        hostHook(hook) as never,
      ],
    })

  for (const transactions of [true, false]) {
    it(`leaves the row unclaimed when a host beforeChange hook throws (${transactions ? 'with' : 'without'} transactions)`, async () => {
      const key = transactions ? 'ninehooktx' : 'ninehookopt'
      let boom = false
      const writes: unknown[] = []
      const order: string[] = []
      const site = await siteWith(key, transactions, () => {
        order.push(`host-hook-after-${writes.length}-claims`)
        if (boom) throw new Error('host refused')
      })
      try {
        const p = await getPayload({ config: site, key })
        await settle(p)
        const g = (await p.create({ collection: 'users', data: { email: 'g@example.com', password: PW } as never })) as unknown as U
        const h = (await p.create({ collection: 'users', data: { email: 'h@example.com', password: PW } as never })) as unknown as U
        const row = (await p.create({ collection: 'position-grants' as never, data: { holder: h.id, position: 'editor', scopeKind: 'project', scopeId: 'a' } as never, user: as(g), overrideAccess: false })) as never as { id: string }
        const read = async () => JSON.stringify(await p.findByID({ collection: 'position-grants' as never, id: row.id as never }))
        const before = await read()
        await new Promise((r) => setTimeout(r, 15))
        const real = p.db.updateOne.bind(p.db)
        const spy = vi.spyOn(p.db, 'updateOne').mockImplementation(((a: { collection: string; data: Record<string, unknown> }) => {
          if (a.collection === 'position-grants' && Object.keys(a.data).length === 0) writes.push(a.data)
          return real(a as never)
        }) as never)
        try {
          boom = true
          const out = await refused(p.update({ collection: 'position-grants' as never, id: row.id as never, data: { endsAt: iso(DAY) } as never, user: as(g), overrideAccess: false }))
          expect(out).toMatch(/host refused/)
          expect(writes).toEqual([])
          expect(await read()).toBe(before)
          // the same change with no host refusal claims after the host's hook ran
          boom = false
          order.length = 0
          await p.update({ collection: 'position-grants' as never, id: row.id as never, data: { endsAt: iso(DAY) } as never, user: as(g), overrideAccess: false })
          expect(order).toEqual(['host-hook-after-0-claims'])
          expect(writes.length).toBe(transactions ? 1 : 0)
        } finally {
          spy.mockRestore()
        }
      } finally {
        await close(site, key)
      }
    })
  }

  it('does not claim the row at all when there is no transaction', async () => {
    const site = await siteWith('ninenotx', false, () => {})
    try {
      const p = await getPayload({ config: site, key: 'ninenotx' })
      await settle(p)
      const g = (await p.create({ collection: 'users', data: { email: 'g@example.com', password: PW } as never })) as unknown as U
      const h = (await p.create({ collection: 'users', data: { email: 'h@example.com', password: PW } as never })) as unknown as U
      const row = (await p.create({ collection: 'position-grants' as never, data: { holder: h.id, position: 'editor', scopeKind: 'project', scopeId: 'a' } as never, user: as(g), overrideAccess: false })) as never as { id: string }
      const empty: unknown[] = []
      const real = p.db.updateOne.bind(p.db)
      const spy = vi.spyOn(p.db, 'updateOne').mockImplementation(((a: { collection: string; data: Record<string, unknown> }) => {
        if (a.collection === 'position-grants' && Object.keys(a.data).length === 0) empty.push(a)
        return real(a as never)
      }) as never)
      try {
        await p.update({ collection: 'position-grants' as never, id: row.id as never, data: { endsAt: iso(DAY) } as never, user: as(g), overrideAccess: false })
        expect(empty).toEqual([])
      } finally {
        spy.mockRestore()
      }
    } finally {
      await close(site, 'ninenotx')
    }
  })

  it('reads a host where through rows, groups and arrays of the accounts collection, and refuses what is not there', async () => {
    const answer: { v: unknown } = { v: true }
    const site = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('ninewhere'), transactionOptions: false }),
      collections: [
        {
          slug: 'users',
          auth: true,
          fields: [
            { type: 'row', fields: [{ name: 'nickname', type: 'text' }] },
            { name: 'profile', type: 'group', fields: [{ name: 'city', type: 'text' }] },
            { name: 'tags', type: 'array', fields: [{ name: 'label', type: 'text' }] },
          ],
        },
      ],
      plugins: [positions({ positionTypes: [{ value: 'editor' }], scopeKinds: [{ value: 'project' }], refuseGrant: false, allowWithoutTransactions: true, canGrant: () => true, canRead: () => answer.v as never })],
    })
    try {
      const p = await getPayload({ config: site, key: 'ninewhere' })
      const u = (await p.create({ collection: 'users', data: { email: 'a@example.com', password: PW } as never })) as unknown as U
      const h = (await p.create({ collection: 'users', data: { email: 'b@example.com', password: PW, nickname: 'bee', profile: { city: 'Tucson' }, tags: [{ label: 'x' }] } as never })) as unknown as U
      await p.create({ collection: 'position-grants' as never, data: { holder: h.id, position: 'editor', scopeKind: 'project', scopeId: 'a' } as never, user: as(u), overrideAccess: false })
      const total = async () => ((await p.find({ collection: 'position-grants' as never, user: as(u), overrideAccess: false })) as { totalDocs: number }).totalDocs
      const cases: [string, unknown, number][] = [
        ['holder.nickname', 'bee', 1],
        ['holder.nickname', 'wasp', 0],
        ['holder.profile.city', 'Tucson', 1],
        ['holder.profile.city', 'Mesa', 0],
        ['holder.tags.label', 'x', 1],
        ['holder.profile.bogus', 'x', 0],
        ['holder.email.deeper', 'x', 0],
        ['holder.a.b', 'x', 0],
        ['holder.nickname.deeper', 'bee', 0],
        ['grantedBy.profile.city', 'x', 0],
      ]
      for (const [path, value, want] of cases) {
        answer.v = { [path]: { equals: value } }
        expect(await total(), path + '=' + String(value)).toBe(want)
      }
    } finally {
      await close(site, 'ninewhere')
    }
  })

  describe('mapDuplicateGrant maps only a duplicate on liveKey, a validation error on liveKey and a write conflict', () => {
    const wrap = (err: unknown, collection = 'position-grants') => {
      const fake = { db: { create: async () => { throw err } } }
      mapDuplicateGrant(fake as never)
      return refused((fake.db as { create: (a: unknown) => Promise<unknown> }).create({ collection }))
    }
    const HOLDS_MSG = 'That account already holds this position here.'
    const err = (props: Record<string, unknown>, message = 'boom') => Object.assign(new Error(message), props)
    it('maps a duplicate key on liveKey, by message, keyPattern or keyValue', async () => {
      expect(await wrap(err({ code: 11000 }, 'E11000 duplicate key error collection: x index: liveKey_1 dup key: { liveKey: "a" }'))).toBe(HOLDS_MSG)
      expect(await wrap(err({ code: 11000, keyPattern: { liveKey: 1 } }, 'E11000 duplicate key'))).toBe(HOLDS_MSG)
      expect(await wrap(err({ code: 11000, keyValue: { liveKey: 'a' } }, 'E11000 duplicate key'))).toBe(HOLDS_MSG)
    })
    it('maps a validation error on liveKey', async () => {
      expect(await wrap(new ValidationError({ errors: [{ path: 'liveKey', message: 'Value must be unique' }] } as never))).toBe(HOLDS_MSG)
    })
    it('maps a write conflict, by code or code name', async () => {
      expect(await wrap(err({ code: 112 }))).toBe(HOLDS_MSG)
      expect(await wrap(err({ codeName: 'WriteConflict' }))).toBe(HOLDS_MSG)
    })
    it('rethrows a duplicate key on another index unchanged', async () => {
      expect(await wrap(err({ code: 11000, keyPattern: { email: 1 } }, 'E11000 duplicate key error index: email_1'))).toMatch(/email_1/)
    })
    it('rethrows a bare transient-transaction label and a bare unique-constraint text unchanged', async () => {
      expect(await wrap(err({ errorLabels: ['TransientTransactionError'] }, 'boom'))).toBe('boom')
      expect(await wrap(err({}, 'a unique constraint failed'))).toBe('a unique constraint failed')
      expect(await wrap(err({}, 'duplicate key value violates something'))).toBe('duplicate key value violates something')
    })
    it('rethrows a validation error on another field unchanged, and ignores other collections', async () => {
      expect(await wrap(new ValidationError({ errors: [{ path: 'scopeId', message: 'bad' }] } as never))).not.toBe(HOLDS_MSG)
      expect(await wrap(err({ code: 112 }), 'users')).toBe('boom')
    })
  })
})

describe('updates stay inside what the person can read', () => {
  const withEmail = async (u: U) => (await payload.findByID({ collection: 'users', id: u.id })) as never as U & { email: string }
  /** The cache key of each extra instance, so REST calls reach that instance and not the shared one. */
  const keys = new WeakMap<Payload, string>()
  const call = async (p: Payload, u: U & { email?: string }, path: string, method: string, body?: unknown) => {
    const token = (await p.login({ collection: 'users', data: { email: u.email ?? '', password: PW } })).token!
    const res = await handleEndpoints({
      config: p.config as never,
      payloadInstanceCacheKey: keys.get(p),
      request: new Request(`https://site.example/api${path}`, {
        method,
        headers: { Authorization: `JWT ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    })
    return { status: res.status, text: await res.text() }
  }
  const gql = async (p: Payload, u: U, source: string) => {
    const { schema } = configToSchema(p.config)
    const req = await createLocalReq({ user: as(u) }, p)
    req.user = as(u)
    return graphql({ schema, source, contextValue: { req } })
  }
  const row = async (p: Payload, id: string | number) =>
    JSON.stringify(await p.findByID({ collection: 'position-grants' as never, id: id as never, depth: 0, overrideAccess: true }))
  const rows = async (p: Payload) => (await p.find({ collection: 'position-grant-history' as never, pagination: false, overrideAccess: true })).totalDocs
  /** Every write path that hands back a grant, run by `u` against grant `id`. Each must refuse, give back no grant field, and leave the row and history alone. */
  const expectNoWayIn = async (p: Payload, u: U & { email?: string }, id: string | number, holder: string | number) => {
    const before = await row(p, id)
    const history0 = await rows(p)
    const showsGrant = (text: string) => text.includes(String(holder)) || /"position"|"scopeId"|"status"|"updatedAt"/.test(text)
    for (const body of [{}, { status: 'active' }, { status: 'paused' }, { status: 'revoked' }, { endsAt: iso(2 * DAY) }]) {
      const res = await call(p, u, `/position-grants/${id}`, 'PATCH', body)
      expect(res.status, JSON.stringify(body)).toBeGreaterThanOrEqual(400)
      expect(showsGrant(res.text), res.text).toBe(false)
    }
    const bulk = await call(p, u, `/position-grants?where[id][equals]=${id}`, 'PATCH', {})
    expect(bulk.status).toBeGreaterThanOrEqual(400)
    expect(showsGrant(bulk.text), bulk.text).toBe(false)
    const dup = await call(p, u, `/position-grants/${id}/duplicate`, 'POST', {})
    expect(dup.status).toBeGreaterThanOrEqual(400)
    expect(showsGrant(dup.text), dup.text).toBe(false)
    for (const data of [{}, { status: 'revoked' }])
      expect(await refused(p.update({ collection: 'position-grants' as never, id: id as never, data: data as never, user: as(u), overrideAccess: false })), JSON.stringify(data)).toBeTruthy()
    for (const data of ['{}', '{ status: revoked }']) {
      const out = await gql(p, u, `mutation { updatePositionGrant(id: "${id}", data: ${data}) { id holder { id } position scopeId status updatedAt } }`)
      expect(out.data?.updatePositionGrant ?? null, data).toBeNull()
      expect(out.errors?.length, data).toBeGreaterThan(0)
    }
    expect(await row(p, id)).toBe(before)
    expect(await rows(p)).toBe(history0)
  }

  /** A separate site with users that carry a level, so a test can pick the plugin's options. Closed in a `finally`. */
  const withSite = async (key: string, options: Partial<Parameters<typeof positions>[0]>, extra: ((c: never) => never)[], fn: (p: Payload, mk: (email: string, level: string) => Promise<U & { email: string }>) => Promise<void>, start?: { disableOnInit: boolean }) => {
    const site = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri(key) }),
      collections: [{ slug: 'users', auth: true, fields: [{ name: 'level', type: 'text' }] }],
      plugins: [positions({ positionTypes: [{ value: 'editor' }], scopeKinds: [{ value: 'project' }], refuseGrant: false, ...options }), ...(extra as never[])],
    })
    try {
      const p = await getPayload({ config: site, key, ...start })
      keys.set(p, key)
      await settle(p)
      await fn(p, async (email, level) => ({ ...((await p.create({ collection: 'users', data: { email, password: PW, level } as never })) as unknown as U), email }))
    } finally {
      await close(site, key)
    }
  }
  const liveOn = async (p: Payload, by: U, holder: U, scopeId: string) => {
    const g = (await p.create({ collection: 'position-grants' as never, data: { holder: holder.id, position: 'editor', scopeKind: 'project', scopeId } as never, user: as(by), overrideAccess: false })) as never as { id: string }
    await p.update({ collection: 'position-grants' as never, id: g.id as never, data: { status: 'active' } as never, overrideAccess: true })
    return g
  }
  const statusOn = async (p: Payload, id: string) => ((await p.findByID({ collection: 'position-grants' as never, id: id as never, overrideAccess: true })) as never as { status: string }).status

  it('with no canRead, a revoke-only person reads and changes only their own grants; a granter still revokes any', async () => {
    await withSite(
      'readdefault',
      { canGrant: (a) => (a.user as U).level === 'staff', canRevoke: (a) => ['staff', 'revoker'].includes((a.user as U).level ?? '') },
      [],
      async (p, mk) => {
        const boss = await mk('boss@example.com', 'staff')
        const rev = await mk('rev@example.com', 'revoker')
        const holder = await mk('holder@example.com', 'member')
        const theirs = await liveOn(p, boss, holder, 'p-1')
        await expectNoWayIn(p, rev, theirs.id, holder.id)
        expect((await call(p, rev, `/position-grants/${theirs.id}`, 'GET')).status).toBe(404)
        const own = await liveOn(p, boss, rev, 'p-1')
        const res = await call(p, rev, `/position-grants/${own.id}`, 'PATCH', { status: 'revoked' })
        expect(res.status, res.text).toBe(200)
        expect(await statusOn(p, own.id)).toBe('revoked')
        const out = await gql(p, boss, `mutation { updatePositionGrant(id: "${theirs.id}", data: { status: paused }) { id status } }`)
        expect(out.errors ?? []).toEqual([])
        expect(await statusOn(p, theirs.id)).toBe('paused')
      },
    )
  })

  it('keeps a holder’s accept and decline of their own pending grant working', async () => {
    const a = (await grant(base())) as never as { id: string }
    expect((await call(payload, await withEmail(alice), `/position-grants/${a.id}`, 'PATCH', { status: 'active' })).status).toBe(200)
    const b = (await grant({ ...base(), scopeId: 'p-2' })) as never as { id: string }
    expect((await call(payload, await withEmail(alice), `/position-grants/${b.id}`, 'PATCH', { status: 'revoked' })).status).toBe(200)
    // A holder can't touch someone else's pending grant either.
    const c = (await grant({ ...base(), holder: other.id })) as never as { id: string }
    await expectNoWayIn(payload, await withEmail(alice), c.id, other.id)
  })

  describe('grants are never duplicated', () => {
    const NO_COPY = 'Grants can’t be duplicated. Make a new grant instead.'
    /** Well formed, and no such row. */
    const MADE_UP = 'f'.repeat(24)
    type Ctx = {
      p: Payload
      boss: U & { email: string }
      lead: U & { email: string }
      holder: U & { email: string }
      /** A revoked grant in the given scope, made by server code: nothing about the data would stop a copy of it. */
      ended: (scopeId: string) => Promise<{ id: string }>
      count: () => Promise<number>
    }
    const state: { before: number } = { before: 0 }
    type HostCollection = { slug: string; disableDuplicate?: boolean; hooks?: { beforeOperation?: unknown[] } }
    /** A host plugin that runs after this one and changes the grants collection. */
    const hostChange = (change: (c: HostCollection) => HostCollection) => (config: never) => {
      const c0 = config as { collections: HostCollection[] }
      return { ...c0, collections: c0.collections.map((c) => (c.slug === 'position-grants' ? change(c) : c)) } as never
    }
    /** `lead` grants in p-1 only, and is allowed when no scope is named. */
    const withScoped = async (key: string, extra: ((c: never) => never)[], fn: (c: Ctx) => Promise<void>, start?: { disableOnInit: boolean }) => {
      state.before = 0
      await withSite(
        key,
        {
          canGrant: (a) => {
            if ((a.user as U).level === 'staff') return true
            return (a.user as U).level === 'lead' && (!a.data?.scopeId || a.data.scopeId === 'p-1')
          },
          canRead: (a) => (['staff', 'lead'].includes((a.user as U).level ?? '') ? true : ({ holder: { equals: a.user.id } } as never)),
          audit: {
            beforeGrant: () => {
              state.before++
            },
          },
        },
        extra,
        async (p, mk) => {
          const boss = await mk('boss@example.com', 'staff')
          const lead = await mk('lead@example.com', 'lead')
          const holder = await mk('holder@example.com', 'member')
          const ended = async (scopeId: string) => {
            const g = (await p.create({ collection: 'position-grants' as never, data: { holder: holder.id, position: 'editor', scopeKind: 'project', scopeId } as never, overrideAccess: true })) as never as { id: string }
            await p.update({ collection: 'position-grants' as never, id: g.id as never, data: { status: 'revoked' } as never, overrideAccess: true })
            return g
          }
          const count = async () => (await p.count({ collection: 'position-grants' as never, overrideAccess: true })).totalDocs
          await fn({ p, boss, lead, holder, ended, count })
        },
        start,
      )
    }
    const answerOf = async (run: Promise<unknown>) => {
      const e = (await run.then(() => null, (err: unknown) => err)) as { message?: string; status?: number } | null
      return e ? `${e.status} ${e.message}` : 'went through'
    }
    /** Every way to ask for a duplicate. Each returns what the caller is told. */
    const paths = ({ p, holder }: Ctx, who: U & { email: string }) => {
      const grants = 'position-grants' as never
      const local = (id: string, overrideAccess: boolean) => ({ collection: grants, user: as(who), overrideAccess, id: id as never })
      const viaCreate = (id: string, overrideAccess: boolean) => ({ collection: grants, user: as(who), overrideAccess, data: {} as never, duplicateFromID: id as never })
      return {
        rest: async (id: string) => {
          const res = await call(p, who, `/position-grants/${id}/duplicate`, 'POST', {})
          return `${res.status} ${res.text}`
        },
        graphql: async (id: string) => {
          const out = await gql(p, who, `mutation { duplicatePositionGrant(id: "${id}", data: { holder: "${holder.id}", position: editor }) { id scopeId status } }`)
          expect(out.data?.duplicatePositionGrant ?? null).toBeNull()
          return (out.errors ?? []).map((e) => e.message).join('; ') || 'went through'
        },
        localDuplicate: (id: string) => answerOf(p.duplicate(local(id, false))),
        localDuplicateOverride: (id: string) => answerOf(p.duplicate(local(id, true))),
        serverDuplicate: (id: string) => answerOf(p.duplicate({ collection: grants, id: id as never })),
        localCreate: (id: string) => answerOf(p.create(viaCreate(id, false))),
        localCreateOverride: (id: string) => answerOf(p.create(viaCreate(id, true))),
        serverCreate: (id: string) => answerOf(p.create({ collection: grants, data: { holder: holder.id, position: 'editor', scopeKind: 'project', scopeId: 'p-8' } as never, duplicateFromID: id as never })),
      }
    }
    type Path = keyof ReturnType<typeof paths>
    /**
     * One path, run against a real id, a made-up one and a badly formed one: refused with one answer, the source never
     * looked up, no grant or history row written, no audit hook run, and the source unchanged.
     */
    const expectRefused = async (c: Ctx, who: U & { email: string }, name: Path, id: string, says: RegExp) => {
      const before = await row(c.p, id)
      const n = await c.count()
      const h = await rows(c.p)
      const audits = state.before
      const spies = [vi.spyOn(c.p.db, 'findOne'), vi.spyOn(c.p.db, 'find')]
      const answers: string[] = []
      try {
        for (const from of [id, MADE_UP, 'nope']) answers.push((await paths(c, who)[name](from)).split(from).join('<id>'))
        const read = spies.flatMap((spy) => spy.mock.calls as unknown as [{ collection?: string }][]).filter(([a]) => a.collection === 'position-grants')
        expect(read, name).toEqual([])
      } finally {
        for (const spy of spies) spy.mockRestore()
      }
      expect(answers[0], name).toMatch(says)
      expect(answers[1], name).toBe(answers[0])
      expect(answers[2], name).toBe(answers[0])
      expect(await c.count(), name).toBe(n)
      expect(await rows(c.p), name).toBe(h)
      expect(await row(c.p, id), name).toBe(before)
      expect(state.before, name).toBe(audits)
    }
    const LOCAL_CREATES: Path[] = ['localCreate', 'localCreateOverride', 'serverCreate']
    const LOCAL_DUPLICATES: Path[] = ['localDuplicate', 'localDuplicateOverride', 'serverDuplicate']
    const ours = new RegExp(`^403 .*${NO_COPY}`)
    const turnedOff = /^400 .*cannot be duplicated/

    it('has duplication turned off, so the REST route and the GraphQL mutation don’t exist', async () => {
      await withScoped('nocopyoff', [], async (c) => {
        expect(c.p.config.collections.find((x) => (x.slug as string) === 'position-grants')?.disableDuplicate).toBe(true)
        const source = await c.ended('p-1')
        for (const who of [c.boss, c.lead]) {
          await expectRefused(c, who, 'rest', source.id, /^404 /)
          await expectRefused(c, who, 'graphql', source.id, /Cannot query field "duplicatePositionGrant"/)
        }
      })
    })

    for (const name of LOCAL_DUPLICATES)
      it(`refuses ${name} through the Local API`, async () => {
        await withScoped(`nocopy${name.toLowerCase()}`, [], async (c) => {
          const source = await c.ended('p-1')
          await expectRefused(c, c.boss, name, source.id, turnedOff)
        })
      })

    for (const name of LOCAL_CREATES)
      it(`refuses ${name} with duplicateFromID`, async () => {
        await withScoped(`nocopy${name.toLowerCase()}`, [], async (c) => {
          const source = await c.ended('p-1')
          await expectRefused(c, c.boss, name, source.id, ours)
        })
      })

    it('never copies over REST create with duplicateFromID in the query', async () => {
      await withScoped('nocopyquery', [], async (c) => {
        const source = await c.ended('p-2')
        const n = await c.count()
        const h = await rows(c.p)
        const answers: string[] = []
        for (const from of [source.id, MADE_UP, 'nope']) {
          const res = await call(c.p, c.boss, `/position-grants?duplicateFromID=${from}`, 'POST', {})
          answers.push(`${res.status} ${res.text}`)
        }
        expect(answers[0]).toMatch(/^403 .*Unknown position/)
        expect(new Set(answers).size).toBe(1)
        expect(await c.count()).toBe(n)
        expect(await rows(c.p)).toBe(h)
        // Payload 3.92 ignores the query here, so a full body is an ordinary create, judged and saved as sent.
        const body = { holder: c.holder.id, position: 'editor', scopeKind: 'project' }
        const outside = await call(c.p, c.lead, `/position-grants?duplicateFromID=${source.id}`, 'POST', { ...body, scopeId: 'p-3' })
        expect(outside.status, outside.text).toBe(403)
        const made = await call(c.p, c.lead, `/position-grants?duplicateFromID=${source.id}`, 'POST', { ...body, scopeId: 'p-1' })
        expect(made.status, made.text).toBe(201)
        expect((JSON.parse(made.text) as { doc: unknown }).doc).toMatchObject({ scopeId: 'p-1', status: 'pending' })
        expect(await c.count()).toBe(n + 1)
      })
    })

    for (const disableOnInit of [false, true])
      it(`still refuses every path when the host turns disableDuplicate off${disableOnInit ? ', with start-up skipped' : ''}`, async () => {
        await withScoped(
          `nocopyhost${disableOnInit ? 'skip' : ''}`,
          [hostChange((c) => ({ ...c, disableDuplicate: false, hooks: { ...c.hooks, beforeOperation: [...(c.hooks?.beforeOperation ?? []), () => undefined] } }))],
          async (c) => {
            const source = await c.ended('p-1')
            for (const who of [c.boss, c.lead]) {
              // The REST route was built from the host's setting, so it reaches the plugin's refusal. The test builds the
              // GraphQL schema from the config as it is now, which has the mutation only when start-up was skipped.
              await expectRefused(c, who, 'rest', source.id, ours)
              await expectRefused(c, who, 'graphql', source.id, disableOnInit ? new RegExp(NO_COPY) : /Cannot query field "duplicatePositionGrant"/)
            }
            // Start-up turns the setting back on, so Payload answers Local duplicates itself. Without it, the plugin does.
            for (const name of LOCAL_DUPLICATES) await expectRefused(c, c.boss, name, source.id, disableOnInit ? ours : turnedOff)
            for (const name of LOCAL_CREATES) await expectRefused(c, c.boss, name, source.id, ours)
          },
          { disableOnInit },
        )
      })

    for (const kept of [true, false])
      it(`refuses a create that a later host hook turns into a duplicate${kept ? '' : ', even when the host replaces the other hooks'}`, async () => {
        const mode: { from?: string } = {}
        const addsSource = ({ args, operation }: { args: object; operation: string }) => (operation === 'create' && mode.from ? { ...args, duplicateFromID: mode.from } : args)
        await withScoped(
          `nocopylate${kept ? 'kept' : 'replaced'}`,
          [hostChange((c) => ({ ...c, disableDuplicate: false, hooks: { ...c.hooks, beforeOperation: [...(kept ? (c.hooks?.beforeOperation ?? []) : []), addsSource] } }))],
          async (c) => {
            const source = await c.ended('p-1')
            const n = await c.count()
            mode.from = source.id
            const res = await call(c.p, c.boss, '/position-grants', 'POST', { holder: c.holder.id, position: 'editor', scopeKind: 'project', scopeId: 'p-2' })
            expect(res.status, res.text).toBe(403)
            expect(res.text).toContain(NO_COPY)
            expect(await answerOf(c.p.create({ collection: 'position-grants' as never, data: {} as never, overrideAccess: true }))).toMatch(ours)
            expect(await c.count()).toBe(n)
          },
        )
      })

    it('creates as usual over every create path, with create access judging the data sent', async () => {
      await withScoped('nocopycreate', [], async ({ p, lead, holder, count }) => {
        const grants = 'position-grants' as never
        const data = (scopeId: string) => ({ holder: holder.id, position: 'editor', scopeKind: 'project', scopeId })
        const local = (scopeId: string) => p.create({ collection: grants, data: data(scopeId) as never, user: as(lead), overrideAccess: false })
        const mutation = (scopeId: string) => gql(p, lead, `mutation { createPositionGrant(data: { holder: "${holder.id}", position: editor, scopeKind: project, scopeId: "${scopeId}" }) { id scopeId status } }`)
        expect((await call(p, lead, '/position-grants', 'POST', data('p-2'))).status).toBe(403)
        expect(await refused(local('p-2'))).toMatch(/not allowed/i)
        expect((await mutation('p-2')).errors?.[0]?.message).toMatch(/not allowed/i)
        expect(await count()).toBe(0)
        const end = async () => {
          const all = await p.find({ collection: grants, where: { status: { equals: 'pending' } }, pagination: false, overrideAccess: true })
          expect(all.docs).toHaveLength(1)
          await p.update({ collection: grants, id: all.docs[0]!.id as never, data: { status: 'revoked' } as never, overrideAccess: true })
        }
        const rest = await call(p, lead, '/position-grants', 'POST', data('p-1'))
        expect(rest.status, rest.text).toBe(201)
        await end()
        await local('p-1')
        await end()
        expect((await mutation('p-1')).errors ?? []).toEqual([])
        await end()
        await p.create({ collection: grants, data: data('p-2') as never })
        await end()
        expect(await count()).toBe(4)
      })
    })
  })

  it('applies a canRead where, a throwing canRead and the host’s own read rule to updates', async () => {
    const mode: { v: 'where' | 'throw' | 'false' } = { v: 'where' }
    // The host narrows reads further for one kind of account, after the plugin.
    const hostRead = (config: never) => {
      const c0 = config as { collections: { slug: string; access?: { read?: (args: never) => unknown } }[] }
      return {
        ...c0,
        collections: c0.collections.map((c) => {
          if (c.slug !== 'position-grants') return c
          const read = c.access!.read!
          return { ...c, access: { ...c.access, read: async (args: never) => ((args as { req: { user: U | null } }).req.user?.level === 'audited' ? { scopeId: { equals: 'p-1' } } : read(args)) } }
        }),
      } as never
    }
    await withSite(
      'readlimits',
      {
        canGrant: (a) => (a.user as U).level === 'staff',
        canRevoke: (a) => ['staff', 'revoker', 'audited'].includes((a.user as U).level ?? ''),
        canRead: (a) => {
          const level = (a.user as U).level
          if (level === 'staff' || level === 'audited') return true
          if (level !== 'revoker') return { holder: { equals: a.user.id } } as never
          if (mode.v === 'throw') throw new Error('unsure')
          return mode.v === 'false' ? false : ({ scopeId: { equals: 'p-1' } } as never)
        },
      },
      [hostRead],
      async (p, mk) => {
        const boss = await mk('boss@example.com', 'staff')
        const rev = await mk('rev@example.com', 'revoker')
        const aud = await mk('aud@example.com', 'audited')
        const holder = await mk('holder@example.com', 'member')
        const inside = await liveOn(p, boss, holder, 'p-1')
        const outside = await liveOn(p, boss, holder, 'p-2')
        await expectNoWayIn(p, rev, outside.id, holder.id)
        await expectNoWayIn(p, aud, outside.id, holder.id)
        mode.v = 'throw'
        await expectNoWayIn(p, rev, inside.id, holder.id)
        mode.v = 'false'
        await expectNoWayIn(p, rev, inside.id, holder.id)
        mode.v = 'where'
        const paused = await call(p, rev, `/position-grants/${inside.id}`, 'PATCH', { status: 'paused' })
        expect(paused.status, paused.text).toBe(200)
        const revoked = await call(p, aud, `/position-grants/${inside.id}`, 'PATCH', { status: 'revoked' })
        expect(revoked.status, revoked.text).toBe(200)
        expect(await statusOn(p, inside.id)).toBe('revoked')
      },
    )
  })
})

describe('answering several grants at once', () => {
  type G = { id: string }
  /** The call a signed-in person makes: their own request, and the user on it. */
  const answerAs = async (user: U, answer: Parameters<typeof answerGrants>[2], p: Payload = payload) =>
    answerGrants(p, as(user), answer, { req: await createLocalReq({ user: as(user) }, p) })
  const make1 = async (data: Record<string, unknown> = {}) => ((await grant({ ...base(), ...data })) as never as G).id
  const two = async (holder: U = alice) => {
    const a = await make1({ holder: holder.id })
    const b = await make1({ holder: holder.id, scopeId: 'p-2' })
    log.length = 0
    return [a, b] as const
  }
  const revoke = (id: string) =>
    payload.update({ collection: 'position-grants' as never, id: id as never, data: { status: 'revoked' } as never, user: as(staff), overrideAccess: false })
  const rows = async () => JSON.stringify([(await grants()).docs, await history()])
  const thrown = async (p: Promise<unknown>) => {
    const e = (await p.then(() => null, (err: unknown) => err)) as { status?: number; message?: string } | null
    return e && { status: e.status, message: e.message }
  }
  const FORBIDDEN = { status: 403, message: 'You are not allowed to perform this action.' }
  const LOST = { status: 403, message: 'The database transaction was lost during this change. Check the grant, then try again.' }
  const level = async () => ((await payload.findByID({ collection: 'users', id: alice.id })) as never as { level: string }).level
  /** A caller's own transaction, with a write of its own already in it. */
  const callers = async () => {
    const req = await createLocalReq({ user: as(alice) }, payload)
    await initTransaction(req)
    await payload.update({ collection: 'users', id: alice.id, data: { level: 'joined' } as never, req })
    return req
  }

  it('lists only the person’s own pending grants that can still be accepted', async () => {
    const [a, b] = await two()
    await make1({ holder: other.id })
    const active = await live({ ...base(), scopeId: 'p-3' })
    const dated = await make1({ scopeId: 'p-4', endsAt: iso(DAY) })
    const list = await pendingOf(payload, as(alice))
    expect(list.map((g) => g.id)).toEqual([a, b, dated])
    expect(list.map((g) => g.id)).not.toContain(active.id)
    expect(list[0]).toEqual({ id: a, position: 'editor', scope: { kind: 'project', id: 'p-1' }, startsAt: null, endsAt: null })
    expect((await pendingOf(payload, as(alice), { at: new Date(Date.now() + 2 * DAY) })).map((g) => g.id)).toEqual([a, b])
    expect(await pendingOf(payload, alice.id)).toHaveLength(3)
    for (const nobody of [null, undefined, {}, { id: alice.id }, { id: alice.id, collection: 'elsewhere' }])
      expect(await pendingOf(payload, nobody)).toEqual([])
  })

  it('accepts and declines together, with the same hooks and history as one at a time', async () => {
    const [a, b] = await two()
    expect(await answerAs(alice, { accept: [a, a], decline: [b] })).toEqual({ accepted: [a], declined: [b] })
    expect([await status0(a), await status0(b)]).toEqual(['active', 'revoked'])
    expect(accepts).toEqual(['before:accept', 'after:accept'])
    expect(log).toEqual(['before:revoke', 'after:revoke'])
    const changes = ((await history()) as unknown as { event: string; by: string }[]).filter((h) => h.event !== 'grant')
    expect(changes.map((h) => `${h.event} ${h.by}`).sort()).toEqual([`accept users:${alice.id}`, `revoke users:${alice.id}`])
    expect((await positionsOf(payload, as(alice))).map((g) => g.id)).toEqual([a])
  })

  it('grants nothing on a decline, and never asks the veto', async () => {
    const [a, b] = await two()
    let asked = 0
    answers.refuse = () => {
      asked += 1
      return 'No.'
    }
    await answerAs(alice, { decline: [a, b] })
    expect(asked).toBe(0)
    expect(accepts).toEqual([])
    expect(await positionsOf(payload, as(alice))).toEqual([])
    expect(await pendingOf(payload, as(alice))).toEqual([])
  })

  it('refuses another person’s grant, even from someone who may revoke it', async () => {
    const [a] = await two()
    const [theirs] = await two(other)
    const mine = ((await payload.create({ collection: 'position-grants' as never, data: { ...base(), holder: staff.id } as never })) as never as G).id
    log.length = 0
    const was = await rows()
    for (const answer of [{ accept: [a, theirs] }, { accept: [a], decline: [theirs] }, { decline: [theirs] }])
      expect(await thrown(answerAs(alice, answer))).toEqual(FORBIDDEN)
    for (const person of [staff, revoker]) expect(await thrown(answerAs(person, { decline: [a] }))).toEqual(FORBIDDEN)
    expect(await thrown(answerAs(staff, { accept: [mine], decline: [a] }))).toEqual(FORBIDDEN)
    for (const unknown of ['0123456789abcdef01234567', 'not-an-id', 42])
      expect(await thrown(answerAs(alice, { accept: [a, unknown] }))).toEqual(FORBIDDEN)
    expect(await rows()).toBe(was)
    expect([log, accepts]).toEqual([[], []])
  })

  it('refuses a missing user or a request signed in as someone else, and never acts as server code', async () => {
    const [a, b] = await two()
    const was = await rows()
    for (const nobody of [null, undefined, '', alice.id, {}, { id: alice.id }, { collection: 'users' }, { id: alice.id, collection: 'elsewhere' }]) {
      // Even on the holder's own signed-in request.
      const signedIn = await createLocalReq({ user: as(alice) }, payload)
      expect(await thrown(answerGrants(payload, nobody, { accept: [a] }, { req: signedIn }))).toEqual(FORBIDDEN)
      expect(await thrown(answerGrants(payload, nobody, {}, { req: signedIn }))).toEqual(FORBIDDEN)
    }
    const req = await createLocalReq({ user: as(staff) }, payload)
    expect(await thrown(answerGrants(payload, as(alice), { accept: [a] }, { req }))).toEqual(FORBIDDEN)
    expect(await rows()).toBe(was)
  })

  it('takes the holder only from the signed-in request, never from the object passed in', async () => {
    const [a] = await two()
    const was = await rows()
    const untyped = answerGrants as (...args: unknown[]) => Promise<unknown>
    const named = { collection: 'users', id: alice.id }
    expect(await thrown(untyped(payload, named, { accept: [a] }))).toEqual(FORBIDDEN)
    expect(await thrown(untyped(payload, named, { decline: [a] }, {}))).toEqual(FORBIDDEN)
    const bare = await createLocalReq({}, payload)
    expect(await thrown(untyped(payload, named, { accept: [a] }, { req: bare }))).toEqual(FORBIDDEN)
    expect(bare.user).toBeNull()
    expect(await rows()).toBe(was)
    expect([log, accepts]).toEqual([[], []])
  })

  it('undoes everything on one veto, with the answer a single accept gives', async () => {
    const [a, b] = await two()
    const c = await make1({ scopeId: 'p-3' })
    answers.refuse = (x) => ((x as unknown as { grant: { scopeId: string } }).grant.scopeId === 'p-2' ? 'The private reason.' : null)
    const single = await thrown(accept(b, alice))
    const was = await rows()
    expect(await thrown(answerAs(alice, { accept: [a, b], decline: [c] }))).toEqual(single)
    expect(single).toEqual(FORBIDDEN)
    expect(await rows()).toBe(was)
  })

  it('undoes everything when a hook, the history or an end date fails', async () => {
    const [a, b] = await two()
    let calls = 0
    answers.beforeAccept = () => {
      if (++calls === 2) throw new Error('down')
    }
    let was = await rows()
    expect(await refused(answerAs(alice, { accept: [a, b] }))).toMatch(/can’t be recorded/)
    expect(await rows()).toBe(was)
    delete answers.beforeAccept

    // The history write fails on the second grant, after the first has gone all the way through.
    const create = payload.db.create.bind(payload.db)
    let written = 0
    const spy = vi.spyOn(payload.db, 'create').mockImplementation(async (args) => {
      if (args.collection === 'position-grant-history' && ++written === 2) throw new Error('history down')
      return create(args)
    })
    try {
      expect(await refused(answerAs(alice, { accept: [a, b] }))).toBe('history down')
    } finally {
      spy.mockRestore()
    }
    expect(await rows()).toBe(was)

    const models = (payload.db as unknown as { collections: Record<string, { updateOne: (f: object, u: object) => Promise<unknown> }> }).collections
    await models['position-grants']!.updateOne({ _id: b }, { $set: { endsAt: new Date(Date.now() - DAY) } })
    was = await rows()
    expect(await refused(answerAs(alice, { accept: [a, b] }))).toBe('The end date has already passed.')
    expect(await rows()).toBe(was)
  })

  it('stops when a host hook loses the transaction and carries on', async () => {
    const [a, b] = await two()
    const was = await rows()
    const lose = async (e: AuditEvent) => {
      await e.req.payload.findByID({ collection: 'users', id: '0123456789abcdef01234567', req: e.req }).catch(() => null)
    }
    answers.beforeAccept = lose
    expect(await thrown(answerAs(alice, { accept: [a, b] }))).toEqual(LOST)
    expect(await rows()).toBe(was)
    expect(accepts.filter((x) => x.startsWith('after'))).toEqual([])
    delete answers.beforeAccept
    // In a caller's transaction the after hooks run before the commit, so one that loses it is refused too.
    answers.afterAccept = lose
    const req = await callers()
    expect(await thrown(answerGrants(payload, as(alice), { accept: [a, b] }, { req }))).toEqual(LOST)
    expect(await rows()).toBe(was)
    expect(await level()).toBe('member')
  })

  type Req = Parameters<typeof killTransaction>[0]
  type Doc = { scopeId?: string; status?: string }
  type Hooks = Record<'afterRead' | 'afterChange' | 'afterOperation', unknown[]>
  const grantsConfig = () =>
    (payload.collections as unknown as Record<string, { config: { hooks: Hooks; fields: { name?: string; hooks?: { beforeChange?: unknown[] } }[] } }>)['position-grants']!.config
  /** Fails a database call on the request and carries on, which takes the request's transaction with it. */
  const swallow = async (req: Req) => {
    await req.payload!.findByID({ collection: 'users', id: '0123456789abcdef01234567', req }).catch(() => null)
  }
  /** A host's own hook on the grants, for as long as `work` runs. It loses the transaction once p-2 is made active. */
  const withHostHook = async (kind: keyof Hooks, where: 'first' | 'last', work: () => Promise<void>) => {
    const was = grantsConfig().hooks[kind]
    const hook = async (a: { doc?: Doc; result?: Doc; req: Req }) => {
      const doc = a.doc ?? a.result
      if (doc?.scopeId === 'p-2' && doc.status === 'active') await swallow(a.req)
      return doc
    }
    grantsConfig().hooks[kind] = where === 'first' ? [hook, ...(was ?? [])] : [...(was ?? []), hook]
    // Start-up puts the plugin's own last `afterOperation` hook behind the host's.
    if (kind === 'afterOperation') claimLast(payload as never)
    try {
      await work()
    } finally {
      grantsConfig().hooks[kind] = was
    }
  }

  it.each([
    ['afterRead', 'last'],
    ['afterChange', 'first'],
  ] as const)('records and announces nothing in a batch when a host %s hook loses the transaction after the write', async (kind, where) => {
    const [a, b] = await two()
    const was = await rows()
    const sent = outbox()
    await withHostHook(kind, where, async () => {
      const own = await thrown(answerAs(alice, { accept: [a, b] }))
      expect(await rows()).toBe(was)
      expect(sent).toEqual([])
      const req = await callers()
      const joined = await thrown(answerGrants(payload, as(alice), { accept: [a, b] }, { req }))
      expect(await rows()).toBe(was)
      expect(sent).toEqual([])
      expect(await level()).toBe('member')
      expect([own, joined]).toEqual([LOST, LOST])
    })
  })

  it.each([
    ['afterRead', 'last', false],
    ['afterChange', 'first', false],
    ['afterChange', 'last', true],
    ['afterOperation', 'last', true],
  ] as const)('never reports a single accept saved when a host %s hook (%s) loses the transaction', async (kind, where, tooLate) => {
    const [, b] = await two()
    const was = await rows()
    const sent = outbox()
    await withHostHook(kind, where, async () => {
      for (const who of [alice, null]) expect(await thrown(accept(b, who))).toEqual(LOST)
    })
    expect(await rows()).toBe(was)
    // A hook that runs after the plugin's own is too late to hold the audit hook back.
    expect(sent).toEqual(tooLate ? ['accepted p-2', 'accepted p-2'] : [])
  })

  it('announces nothing when a host hook on the history loses the transaction', async () => {
    const [a] = await two()
    const was = await rows()
    const sent = outbox()
    const hooks = (payload.collections as unknown as Record<string, { config: { hooks: { afterChange: unknown[] } } }>)['position-grant-history']!.config.hooks
    const kept = hooks.afterChange
    hooks.afterChange = [
      async ({ doc, req }: { doc: unknown; req: Req }) => {
        await swallow(req)
        return doc
      },
    ]
    try {
      expect(await thrown(accept(a, alice))).toEqual(LOST)
    } finally {
      hooks.afterChange = kept
    }
    expect(await rows()).toBe(was)
    expect(sent).toEqual([])
  })

  it('keeps no history row when a host hook loses the transaction before the row is written', async () => {
    const [a, b] = await two()
    const was = await rows()
    const sent = outbox()
    const hooks = (payload.collections as unknown as Record<string, { config: { hooks: { beforeChange: unknown[] } } }>)['position-grant-history']!.config.hooks
    const kept = hooks.beforeChange
    hooks.beforeChange = [
      ...kept,
      async ({ data, req }: { data: unknown; req: Req }) => {
        await swallow(req)
        return data
      },
    ]
    try {
      expect(await thrown(accept(a, alice))).toEqual(LOST)
      expect(await thrown(answerAs(alice, { decline: [b] }))).toEqual(LOST)
    } finally {
      hooks.beforeChange = kept
    }
    expect(await rows()).toBe(was)
    expect([await status0(a), await status0(b)]).toEqual(['pending', 'pending'])
    expect(sent).toEqual([])
  })

  it('sees a transaction rolled back through a copy of the request', async () => {
    const [a, b] = await two()
    const was = await rows()
    const sent = outbox()
    const hooks = grantsConfig().hooks
    const kept = hooks.afterRead
    // The copy shares the transaction, so the failure rolls it back and leaves its id on the request itself.
    hooks.afterRead = [
      async ({ doc, req }: { doc: Doc; req: Req }) => {
        if (doc.status === 'active') await swallow({ ...req } as Req)
        return doc
      },
    ]
    try {
      expect(await thrown(accept(a, alice))).toEqual(LOST)
      expect(await thrown(answerAs(alice, { accept: [a, b] }))).toEqual(LOST)
    } finally {
      hooks.afterRead = kept
    }
    expect(await rows()).toBe(was)
    expect(sent).toEqual([])
  })

  it('refuses a single accept when its own after hook loses the transaction', async () => {
    const [a] = await two()
    const was = await rows()
    answers.afterAccept = (e) => swallow(e.req)
    expect(await thrown(accept(a, alice))).toEqual(LOST)
    expect(await rows()).toBe(was)
  })

  it('writes nothing when the transaction is lost before the write', async () => {
    const [a] = await two()
    const was = await rows()
    const sent = outbox()
    // In the plugin's `before` audit hook.
    answers.beforeAccept = (e) => swallow(e.req)
    expect(await thrown(accept(a, alice))).toEqual(LOST)
    expect(await rows()).toBe(was)
    delete answers.beforeAccept
    // In the host's veto, when it says yes.
    answers.refuse = (async (x: { req: Req }) => {
      await swallow(x.req)
      return null
    }) as never
    expect(await thrown(accept(a, alice))).toEqual(LOST)
    expect(await rows()).toBe(was)
    delete answers.refuse
    // In a field hook of the host's, which Payload runs after every collection `beforeChange` hook.
    const notes = grantsConfig().fields.find((f) => f.name === 'notes')!
    const hooks = notes.hooks
    const lose = async ({ req, value }: { req: Req; value: unknown }) => {
      await swallow(req)
      return value
    }
    notes.hooks = { ...hooks, beforeChange: [lose] }
    try {
      expect(await thrown(accept(a, alice))).toEqual(LOST)
      expect(await thrown(answerAs(alice, { accept: [a] }))).toEqual(LOST)
      expect(await thrown(grant({ ...base(), scopeId: 'p-9' }))).toEqual(LOST)
    } finally {
      notes.hooks = hooks
    }
    expect(await rows()).toBe(was)
    expect(sent).toEqual([])
  })

  const BUSY = { status: 403, message: 'Another grant change on this request is still running. Wait for it, then try again.' }
  const changeOn = (req: Req, id: string, status: string) =>
    payload.update({ collection: 'position-grants' as never, id: id as never, data: { status } as never, overrideAccess: true, req })

  it('refuses a second grant change on a request while the first is running, even as the first loses the transaction', async () => {
    const [a, b] = await two()
    const was = await rows()
    const sent = outbox()
    const notes = grantsConfig().fields.find((f) => f.name === 'notes')!
    const hooks = notes.hooks
    const lose = async ({ originalDoc, req, value }: { originalDoc?: Doc; req: Req; value: unknown }) => {
      if (originalDoc?.scopeId === 'p-1') await swallow(req)
      return value
    }
    notes.hooks = { ...hooks, beforeChange: [lose] }
    try {
      // Several rounds, because the two used to get past the check only some of the time.
      for (let round = 0; round < 5; round++) {
        const req = await callers()
        const [first, second] = await Promise.all([thrown(changeOn(req, a, 'revoked')), thrown(changeOn(req, b, 'revoked'))])
        expect([first, second]).toEqual([LOST, BUSY])
        expect(await rows()).toBe(was)
      }
    } finally {
      notes.hooks = hooks
    }
    expect(sent).toEqual([])
    expect(await level()).toBe('member')
  })

  it('takes grant changes on one request one after another, a change made on the way included', async () => {
    const [a, b] = await two()
    const req = await createLocalReq({}, payload)
    const [first, second] = await Promise.all([thrown(changeOn(req, a, 'revoked')), thrown(changeOn(req, b, 'revoked'))])
    expect([first, second]).toEqual([null, BUSY])
    expect([await status0(a), await status0(b)]).toEqual(['revoked', 'pending'])
    expect(await thrown(changeOn(req, b, 'revoked'))).toBeNull()
    // A grant past its end is expired by the create that replaces it, on the same request.
    const old = await make1({ scopeId: 'p-8' })
    const models = (payload.db as unknown as { collections: Record<string, { updateOne: (f: object, u: object) => Promise<unknown> }> }).collections
    await models['position-grants']!.updateOne({ _id: old }, { $set: { endsAt: new Date(Date.now() - DAY) } })
    await payload.create({ collection: 'position-grants' as never, data: { ...base(), scopeId: 'p-8' } as never, req })
    expect(await status0(old)).toBe('expired')
  })

  /** Three active grants whose end has passed. */
  const ended = async () => {
    const models = (payload.db as unknown as { collections: Record<string, { updateOne: (f: object, u: object) => Promise<unknown> }> }).collections
    const ids: string[] = []
    for (const scopeId of ['p-1', 'p-2', 'p-3']) {
      const { id } = await live({ ...base(), scopeId })
      await models['position-grants']!.updateOne({ _id: id }, { $set: { endsAt: new Date(Date.now() - DAY) } })
      ids.push(id)
    }
    log.length = 0
    return ids
  }
  /** Runs `work` while a host hook loses the transaction on the second grant to be expired. */
  const losingSecondExpiry = async (work: () => Promise<void>) => {
    const hooks = grantsConfig().hooks
    const was = hooks.afterRead
    let seenExpired = 0
    hooks.afterRead = [
      async ({ doc, req }: { doc: Doc; req: Req }) => {
        if (doc.status === 'expired' && ++seenExpired === 2) await swallow(req)
        return doc
      },
    ]
    try {
      await work()
    } finally {
      hooks.afterRead = was
    }
  }

  it('stops the sweep when an expiry loses the caller’s transaction', async () => {
    await ended()
    const was = await rows()
    // A job's request has no signed-in user. `callers()` signs in the holder, who can't expire their own grant.
    const req = await createLocalReq({}, payload)
    await initTransaction(req)
    await payload.update({ collection: 'users', id: alice.id, data: { level: 'joined' } as never, req })
    await losingSecondExpiry(async () => {
      expect(await thrown(expireGrants(payload, { req }))).toEqual(LOST)
    })
    // The first expiry is rolled back with it and the third is never tried. Only the first had run its hook.
    expect(await rows()).toBe(was)
    expect(await level()).toBe('member')
    expect(log.filter((x) => x === 'after:expire')).toHaveLength(1)
  })

  it('carries the sweep on past a lost transaction when each expiry has its own', async () => {
    const ids = await ended()
    await losingSecondExpiry(async () => {
      expect(await expireGrants(payload)).toBe(2)
    })
    expect((await Promise.all(ids.map(status0))).sort()).toEqual(['active', 'expired', 'expired'])
    expect(((await history()) as unknown as { event: string }[]).filter((h) => h.event === 'expire')).toHaveLength(2)
    expect(log.filter((x) => x === 'after:expire')).toHaveLength(2)
  })

  /** Stands for anything a hook sends outside the database. */
  const outbox = () => {
    const sent: string[] = []
    answers.afterAccept = (e) => void sent.push(`accepted ${e.grant.scopeId}`)
    answers.afterRevoke = (e) => void sent.push(`declined ${e.grant.scopeId}`)
    return sent
  }

  it('runs no after hook for a batch with a veto on a later grant', async () => {
    const [a, b] = await two()
    const sent = outbox()
    answers.refuse = (x) => ((x as unknown as { grant: { scopeId: string } }).grant.scopeId === 'p-2' ? 'No.' : null)
    expect(await thrown(answerAs(alice, { accept: [a, b] }))).toEqual(FORBIDDEN)
    const req = await callers()
    expect(await thrown(answerGrants(payload, as(alice), { accept: [a, b] }, { req }))).toEqual(FORBIDDEN)
    expect(sent).toEqual([])
  })

  it('runs no after hook when a later grant fails validation or its write', async () => {
    const [a, b] = await two()
    const c = await make1({ scopeId: 'p-3' })
    const sent = outbox()
    const models = (payload.db as unknown as { collections: Record<string, { updateOne: (f: object, u: object) => Promise<unknown> }> }).collections
    // Notes longer than the field allows, put there directly, so the second update fails Payload's own validation.
    await models['position-grants']!.updateOne({ _id: b }, { $set: { notes: 'x'.repeat(2001) } })
    expect((await thrown(answerAs(alice, { accept: [a, b] })))?.status).toBe(400)
    expect((await thrown(answerAs(alice, { accept: [a], decline: [b] })))?.status).toBe(400)
    expect((await thrown(answerAs(alice, { decline: [a, b] })))?.status).toBe(400)
    expect(sent).toEqual([])

    const update = payload.db.updateOne.bind(payload.db)
    for (const answer of [{ accept: [a, c] }, { accept: [a], decline: [c] }, { decline: [a, c] }]) {
      let written = 0
      const spy = vi.spyOn(payload.db, 'updateOne').mockImplementation(async (args) => {
        if (args.collection === 'position-grants' && (args.data as { status?: string }).status && ++written === 2) throw new Error('write down')
        return update(args)
      })
      try {
        expect(await refused(answerAs(alice, answer))).toBe('write down')
      } finally {
        spy.mockRestore()
      }
    }
    expect(sent).toEqual([])
    expect([await status0(a), await status0(c)]).toEqual(['pending', 'pending'])
  })

  it('runs no after hook when the commit fails', async () => {
    const [a, b] = await two()
    const was = await rows()
    const sent = outbox()
    const spy = vi.spyOn(payload.db, 'commitTransaction').mockImplementationOnce(async () => {
      throw new Error('commit down')
    })
    try {
      expect(await refused(answerAs(alice, { accept: [a], decline: [b] }))).toBe('commit down')
    } finally {
      spy.mockRestore()
    }
    expect(sent).toEqual([])
    expect(await rows()).toBe(was)
  })

  it('runs each after hook once, in order, after its own commit', async () => {
    const [a, b] = await two()
    const c = await make1({ scopeId: 'p-3' })
    const seenThen: string[] = []
    const look = async (e: AuditEvent) => {
      // Read with no request, so this sees only what is committed.
      seenThen.push(`${e.grant.scopeId} ${await status0(a)} ${await status0(b)} ${await status0(c)} ${String(await e.req.transactionID)}`)
    }
    answers.afterAccept = look
    answers.afterRevoke = look
    await answerAs(alice, { accept: [a, b], decline: [c] })
    expect(seenThen).toEqual(['p-1', 'p-2', 'p-3'].map((s) => `${s} active active revoked undefined`))
  })

  it('keeps a committed answer when an after hook throws', async () => {
    const [a, b] = await two()
    answers.afterAccept = () => {
      throw null
    }
    expect(await answerAs(alice, { accept: [a, b] })).toEqual({ accepted: [a, b], declined: [] })
    expect([await status0(a), await status0(b)]).toEqual(['active', 'active'])
  })

  it('joins the caller’s transaction, and leaves the commit to the caller', async () => {
    const [a, b] = await two()
    const was = await rows()
    const run = async () => {
      const req = await callers()
      const id = req.transactionID
      await answerGrants(payload, as(alice), { accept: [a], decline: [b] }, { req })
      expect(req.transactionID).toBe(id)
      return req
    }
    await killTransaction(await run())
    expect(await rows()).toBe(was)
    expect(await level()).toBe('member')
    await commitTransaction(await run())
    expect([await status0(a), await status0(b), await level()]).toEqual(['active', 'revoked', 'joined'])
  })

  it('rolls the caller’s own writes back when it refuses', async () => {
    const [a] = await two()
    const [theirs] = await two(other)
    const cases = [
      { answer: { accept: [a] }, veto: true },
      { answer: { accept: [theirs] }, veto: false },
      { answer: { accept: [a], decline: [a] }, veto: false },
    ]
    for (const { answer, veto } of cases) {
      if (veto) answers.refuse = () => 'No.'
      else delete answers.refuse
      const req = await callers()
      expect(await thrown(answerGrants(payload, as(alice), answer, { req }))).toBeTruthy()
      expect(req.transactionID).toBeUndefined()
      await commitTransaction(req)
      expect(await level()).toBe('member')
    }
    expect(await status0(a)).toBe('pending')
  })

  it('refuses an id in both lists, bad input and very long lists, and does nothing with an empty one', async () => {
    const [a] = await two()
    const was = await rows()
    const many = Array.from({ length: MAX_ANSWERS + 1 }, (_, i) => `id-${i}`)
    expect(await thrown(answerAs(alice, { accept: [a], decline: [a] }))).toEqual({ status: 400, message: 'A grant can’t be both accepted and declined.' })
    for (const long of [{ accept: many }, { decline: many }, { accept: many.slice(0, 60), decline: many.slice(60) }, { accept: new Array(5_000_000).fill(a) }])
      expect(await thrown(answerAs(alice, long))).toEqual({ status: 400, message: `Answer at most ${MAX_ANSWERS} grants at a time.` })
    for (const junk of [a, null, {}, [null], [''], [{ id: a }], [Number.NaN], ['x'.repeat(201)], new Array(2)])
      expect((await thrown(answerAs(alice, { accept: junk as never })))?.status).toBe(400)
    const req = await createLocalReq({ user: as(alice) }, payload)
    for (const empty of [{}, { accept: [], decline: [] }, undefined])
      expect(await answerGrants(payload, as(alice), empty as never, { req })).toEqual({ accepted: [], declined: [] })
    expect(req.transactionID).toBeUndefined()
    expect(await rows()).toBe(was)
  })

  it('takes the most it allows in one call, and lists no more than that', async () => {
    const ids: string[] = []
    for (let i = 0; i <= MAX_ANSWERS; i++) ids.push(await make1({ scopeId: `p-${i}` }))
    expect((await pendingOf(payload, as(alice))).map((g) => g.id)).toEqual(ids.slice(0, MAX_ANSWERS))
    await answerAs(alice, { accept: ids.slice(0, MAX_ANSWERS) })
    expect(await positionsOf(payload, as(alice))).toHaveLength(MAX_ANSWERS)
    expect((await pendingOf(payload, as(alice))).map((g) => g.id)).toEqual([ids[MAX_ANSWERS]])
  }, 120_000)

  it('lets a revoke that lands first stand, and saves nothing else', async () => {
    const [a, b] = await two()
    await revoke(b)
    let was = await rows()
    expect(await thrown(answerAs(alice, { accept: [a, b] }))).toEqual(FORBIDDEN)
    expect(await rows()).toBe(was)

    // The revoke lands in the middle of the answer: after its check for pending grants, before it reaches that one.
    const c = await make1({ scopeId: 'p-3' })
    answers.beforeAccept = async () => {
      delete answers.beforeAccept
      await revoke(c)
      was = await rows()
    }
    expect((await thrown(answerAs(alice, { accept: [a, c] })))?.status).toBe(403)
    expect(await rows()).toBe(was)
    expect([await status0(a), await status0(c)]).toEqual(['pending', 'revoked'])
  })

  it('never leaves half an answer or an undone revoke when the two run at once', async () => {
    for (let round = 0; round < 5; round++) {
      const a = await make1({ scopeId: `r-${round}-a` })
      const b = await make1({ scopeId: `r-${round}-b` })
      const [answered, revoked] = await Promise.allSettled([answerAs(alice, { accept: [a, b] }), revoke(b)])
      for (const r of [answered, revoked]) if (r.status === 'rejected') expect((r.reason as { status?: number }).status).toBe(403)
      expect(answered.status === 'fulfilled' || revoked.status === 'fulfilled').toBe(true)
      if (revoked.status === 'fulfilled') expect(await status0(b)).toBe('revoked')
      expect(await status0(a)).toBe(answered.status === 'fulfilled' ? 'active' : 'pending')
    }
  })

  it('refuses without a transaction, even when single changes are allowed without one', async () => {
    const config = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('batchnotx'), transactionOptions: false }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [positions({ positionTypes: [{ value: 'steward', unscoped: true }], scopeKinds: [], refuseGrant: false, allowWithoutTransactions: true })],
    })
    try {
      const p = await getPayload({ config, key: 'batchnotx' })
      await settle(p)
      const u = (await p.create({ collection: 'users', data: { email: 'n@example.com', password: PW } as never })) as unknown as U
      const g = (await p.create({ collection: 'position-grants' as never, data: { holder: u.id, position: 'steward' } as never })) as never as G
      await marker(answerAs(u, { accept: [g.id] }, p))
      expect((await pendingOf(p, as(u))).map((x) => x.id)).toEqual([g.id])
    } finally {
      await close(config, 'batchnotx')
    }
  })
})
