import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, createLocalReq, getPayload, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { secretWork } from '../src/invites.js'
import {
  addContact,
  claimInvite,
  confirmContact,
  createInvite,
  notifyHolder,
  pendingFor,
  positions,
  removeContact,
  revokeInvite,
  type InviteAuditEvent,
  type PositionMail,
  type PositionsOptions,
} from '../src/index.js'

/**
 * A made-up site for invites: staff may grant, a revoker may revoke, members hold, and anyone flagged `underage` is
 * vetoed when they accept. Mail is caught in memory. Nothing here is real data.
 */
const PW = 'correct-horse-battery'
const DAY = 86_400_000
const INVITES = 'position-invites'
const CONTACTS = 'position-contacts'
let payload: Payload
let mongo: MongoMemoryReplSet
const mail: PositionMail[] = []
const audit: string[] = []
const host: { sendMail?: (m: PositionMail) => unknown; refuse?: (holder: { id: unknown }) => unknown; canGrant?: () => unknown; beforeClaim?: () => unknown; beforeConfirm?: () => unknown } = {}

type U = { id: string | number; level?: string }
let staff: U, alice: U, other: U, kid: U, revoker: U

const as = (user: U) => ({ ...user, collection: 'users' }) as never
const make = (email: string, extra: Record<string, unknown> = {}) =>
  payload.create({ collection: 'users', data: { email, password: PW, ...extra } as never }) as unknown as Promise<U>
const reqAs = (user: U | null, p: Payload = payload) => createLocalReq(user ? { user: as(user) } : {}, p)
const terms = (extra: Record<string, unknown> = {}) => ({ position: 'editor', scopeKind: 'project', scopeId: 'p-1', ...extra })
const codeInvite = async (extra: Record<string, unknown> = {}, by: U = staff, p: Payload = payload) =>
  createInvite({ ...terms(extra), req: await reqAs(by, p) } as never) as Promise<{ id: string; kind: string; code: string; expiresAt: string }>
const emailInvite = async (email: string, extra: Record<string, unknown> = {}) => {
  const made = (await createInvite({ ...terms(extra), email, req: await reqAs(staff) } as never)) as { id: string; code?: string }
  const sent = mail.filter((m) => m.kind === 'invite').at(-1)
  return { ...made, code: sent?.code as string }
}
const claimAs = async (user: U | null, code: unknown, p: Payload = payload) =>
  claimInvite({ code, user: user ? as(user) : null, req: await reqAs(user, p) } as never) as Promise<{ grant: string | number }>
const models = () => (payload.db as unknown as { collections: Record<string, { find: (f: object) => { lean: () => Promise<unknown[]> }; updateOne: (f: object, u: object) => Promise<unknown>; deleteMany: (f: object) => Promise<unknown> }> }).collections
const raw = async (slug: string) => JSON.parse(JSON.stringify(await models()[slug]!.find({}).lean())) as Record<string, unknown>[]
const setRaw = (slug: string, id: unknown, data: object) => models()[slug]!.updateOne({ _id: id }, { $set: data })
const grants = async () => (await payload.find({ collection: 'position-grants' as never, pagination: false, overrideAccess: true, depth: 0 })).docs as unknown as Record<string, unknown>[]
const history = async () => (await payload.find({ collection: 'position-grant-history' as never, pagination: false, overrideAccess: true })).docs as unknown as Record<string, unknown>[]
/** Everything a refusal could have changed. */
const state = async () => JSON.stringify([await raw(INVITES), await raw(CONTACTS), await raw('position-grants'), await raw('position-grant-history')])
/** What a caller sees of an error: everything on it but the stack. */
const thrown = async (p: Promise<unknown>) => {
  const e = (await p.then(() => null, (err: unknown) => err)) as Record<string, unknown> | null
  if (!e) return null
  return { name: e.name, status: e.status, message: e.message, data: e.data ?? null, keys: Object.keys(e).filter((k) => k !== 'stack').sort() }
}
const REFUSED = { name: 'Forbidden', status: 403, message: 'You are not allowed to perform this action.' }
const record = (e: InviteAuditEvent) => {
  audit.push(`${e.phase}:${e.event}`)
}

const siteOptions = (extra: Partial<PositionsOptions> = {}): PositionsOptions => ({
  positionTypes: [{ value: 'editor', label: 'Editor' }, { value: 'steward', unscoped: true }],
  scopeKinds: [{ value: 'project' }, { value: 'group' }],
  canGrant: (a) => (host.canGrant ? (host.canGrant() as boolean) : (a.user as U).level === 'staff'),
  canRevoke: (a) => ['staff', 'revoker'].includes((a.user as U).level ?? ''),
  canReadPrivate: ({ user }) => (user as U).level === 'staff',
  refuseGrant: ({ holder }) => {
    if (host.refuse) return host.refuse(holder as { id: unknown }) as string | null
    return (holder as { underage?: boolean }).underage ? 'Not available for this account.' : null
  },
  sendMail: async (m) => {
    if (host.sendMail) return host.sendMail(m) as boolean
    mail.push(m)
    return true
  },
  refusalFloorMs: 0,
  audit: {
    beforeInvite: record,
    afterInvite: record,
    beforeClaim: async (e) => {
      await host.beforeClaim?.()
      record(e)
    },
    afterClaim: record,
    beforeInviteRevoked: record,
    afterInviteRevoked: record,
    beforeContactConfirmed: async (e) => {
      await host.beforeConfirm?.()
      record(e)
    },
    afterContactConfirmed: record,
  },
  ...extra,
})

const configFor = (db: string, extra: Partial<PositionsOptions> = {}) =>
  buildConfig({
    secret: 'test-secret-not-for-production',
    telemetry: false,
    typescript: { autoGenerate: false },
    db: mongooseAdapter({ url: mongo.getUri(db), ensureIndexes: true }),
    collections: [{ slug: 'users', auth: true, fields: [{ name: 'level', type: 'text' }, { name: 'underage', type: 'checkbox' }] }],
    plugins: [positions(siteOptions(extra))],
  })

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({ config: await configFor('positions-invites') })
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
  mail.length = 0
  audit.length = 0
  vi.restoreAllMocks()
  for (const slug of ['position-grants', 'position-grant-history', INVITES, CONTACTS]) await models()[slug]!.deleteMany({})
  await payload.delete({ collection: 'users', where: { id: { exists: true } }, overrideAccess: true })
  staff = await make('staff@example.com', { level: 'staff' })
  alice = await make('alice@example.com', { level: 'member' })
  other = await make('other@example.com', { level: 'member' })
  kid = await make('kid@example.com', { underage: true })
  revoker = await make('revoker@example.com', { level: 'revoker' })
})

describe('making an invite', () => {
  it('gives a code once, at least 128 random bits, stored only as a hash, open for 30 days with five tries', async () => {
    const before = Date.now()
    const made = await codeInvite()
    expect(made.kind).toBe('code')
    const letters = made.code.replace(/-/g, '')
    expect(letters).toMatch(/^[a-z2-7]{48}$/)
    // 32 of the 48 letters are the secret part: 160 bits.
    expect(Date.parse(made.expiresAt) - before).toBeGreaterThanOrEqual(30 * DAY - 1000)
    expect(Date.parse(made.expiresAt) - before).toBeLessThanOrEqual(30 * DAY + 5000)
    const [row] = await raw(INVITES)
    expect(row).toMatchObject({ kind: 'code', status: 'open', triesLeft: 5, position: 'editor', scopeKind: 'project', scopeId: 'p-1' })
    const stored = JSON.stringify(row)
    expect(stored).not.toContain(letters)
    expect(stored).not.toContain(letters.slice(16))
    expect(String(row!.codeHash)).toMatch(/^[0-9a-f]{64}$/)
    const second = await codeInvite({ scopeId: 'p-2' })
    expect(second.code).not.toBe(made.code)
    expect(audit).toEqual(['before:invite', 'after:invite', 'before:invite', 'after:invite'])
  })

  it('needs a signed-in person whom canGrant allows, and valid terms', async () => {
    for (const who of [alice, revoker]) expect(await thrown(codeInvite({}, who))).toMatchObject({ status: 403 })
    expect(await thrown(createInvite({ ...terms(), req: await reqAs(null) } as never))).toMatchObject({ status: 403 })
    host.canGrant = () => {
      throw new Error('broken rule')
    }
    expect(await thrown(codeInvite())).toMatchObject({ status: 403 })
    host.canGrant = () => 'yes'
    expect(await thrown(codeInvite())).toMatchObject({ status: 403 })
    delete host.canGrant
    expect(await thrown(codeInvite({ position: 'nope' }))).toMatchObject({ status: 403 })
    expect(await thrown(codeInvite({ scopeKind: undefined, scopeId: undefined }))).toMatchObject({ status: 403 })
    expect(await thrown(codeInvite({ endsAt: new Date(Date.now() - DAY).toISOString() }))).toMatchObject({ status: 403 })
    expect(await raw(INVITES)).toEqual([])
  })

  it('sends an email invite through the host’s sendMail only, and never hands the code to the inviter', async () => {
    const made = (await createInvite({ ...terms(), email: ' New.Person@example.com ', req: await reqAs(staff) } as never)) as Record<string, unknown>
    expect(made.kind).toBe('email')
    expect(made.code).toBeUndefined()
    expect(mail).toHaveLength(1)
    expect(mail[0]).toMatchObject({ to: 'new.person@example.com', kind: 'invite', position: 'editor', scopeKind: 'project', scopeId: 'p-1' })
    expect(String(mail[0]!.code).replace(/-/g, '')).toMatch(/^[a-z2-7]{48}$/)
    const [row] = await raw(INVITES)
    expect(JSON.stringify(row)).not.toMatch(/new\.person/i)
    expect(String(row!.emailHash)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('makes no email invite when sendMail fails, throws or answers anything but true', async () => {
    for (const answer of [() => false, () => 'yes', () => undefined, () => Promise.reject(new Error('down')), () => { throw new Error('down') }]) {
      host.sendMail = answer
      expect(await thrown(createInvite({ ...terms(), email: 'someone@example.com', req: await reqAs(staff) } as never))).toMatchObject({ status: 403 })
    }
    expect(await raw(INVITES)).toEqual([])
    expect(audit.filter((a) => a === 'after:invite')).toEqual([])
  })

  it('refuses an email invite with no sendMail set up, and a malformed address', async () => {
    const p = await getPayload({ config: await configFor('positions-invites-nomail', { sendMail: undefined }), key: 'nomail' })
    try {
      const staff2 = (await p.create({ collection: 'users', data: { email: 'staff@example.com', password: PW, level: 'staff' } as never })) as unknown as U
      expect(await thrown(createInvite({ ...terms(), email: 'someone@example.com', req: await reqAs(staff2, p) } as never))).toMatchObject({ status: 403 })
      // A code invite needs no mail.
      expect((await codeInvite({}, staff2, p)).code).toBeTruthy()
    } finally {
      await p.db.destroy?.()
    }
    for (const bad of ['', 'not-an-address', 'a@b', `${'x'.repeat(250)}@example.com`, 42])
      expect(await thrown(createInvite({ ...terms(), email: bad, req: await reqAs(staff) } as never))).toMatchObject({ status: 403 })
  })
})

describe('the invites collection is written only by the plugin', () => {
  it('refuses create, update and delete through Payload, for people and server code alike', async () => {
    const made = await codeInvite()
    const was = await state()
    const data = { kind: 'code', status: 'open', triesLeft: 99, position: 'editor', expiresAt: new Date(Date.now() + DAY).toISOString() }
    for (const overrideAccess of [false, true]) {
      const user = overrideAccess ? undefined : as(staff)
      expect(await thrown(payload.create({ collection: INVITES as never, data: data as never, user, overrideAccess } as never))).toMatchObject({ status: 403 })
      expect(await thrown(payload.update({ collection: INVITES as never, id: made.id as never, data: { triesLeft: 99, status: 'open' } as never, user, overrideAccess } as never))).toMatchObject({ status: 403 })
      expect(await thrown(payload.delete({ collection: INVITES as never, id: made.id as never, user, overrideAccess } as never))).toMatchObject({ status: 403 })
      const bulk = (await payload.update({ collection: INVITES as never, where: { id: { exists: true } }, data: { triesLeft: 99 } as never, user, overrideAccess } as never).catch((e: unknown) => e)) as { docs?: unknown[] }
      expect(bulk.docs ?? []).toEqual([])
    }
    expect(await state()).toBe(was)
  })

  it('never shows the hashes, and shows invites only to those canReadPrivate allows', async () => {
    await codeInvite()
    const seen = await payload.find({ collection: INVITES as never, user: as(staff), overrideAccess: false })
    expect(seen.docs).toHaveLength(1)
    for (const hidden of ['codeHash', 'emailHash', 'selector']) expect(seen.docs[0]).not.toHaveProperty(hidden)
    // Refused outright (a 403) or no rows: either way nothing.
    for (const who of [alice, revoker]) expect((await payload.find({ collection: INVITES as never, user: as(who), overrideAccess: false }).catch(() => ({ docs: [] }))).docs).toEqual([])
    // A where on a hidden field is refused too: which rows match would leak it.
    const probe = await payload.find({ collection: INVITES as never, where: { codeHash: { exists: true } }, user: as(staff), overrideAccess: false }).catch(() => ({ docs: [] }))
    expect(probe.docs).toEqual([])
  })
})

describe('claiming a code', () => {
  it('grants and accepts in one go for the signed-in person, with history rows, and closes the invite', async () => {
    const made = await codeInvite()
    audit.length = 0
    const { grant } = await claimAs(alice, made.code)
    const [g] = await grants()
    expect(g).toMatchObject({ id: grant, holder: alice.id, position: 'editor', scopeId: 'p-1', status: 'active', grantedBy: staff.id })
    const rows = (await history()).map((h) => `${h.event} ${h.by}`)
    expect(rows.sort()).toEqual([`accept users:${alice.id}`, `grant users:${staff.id}`])
    const [row] = await raw(INVITES)
    expect(row).toMatchObject({ status: 'claimed', grant: String(grant), claimedBy: alice.id })
    expect(audit).toEqual(['before:claim', 'after:claim'])
  })

  it('takes the code in any case, with or without spaces and dashes', async () => {
    const made = await codeInvite()
    const messy = ` ${made.code.toUpperCase().replace(/-/g, ' ')} `
    expect((await claimAs(alice, messy)).grant).toBeTruthy()
  })

  it('answers unknown, malformed, wrong, reused, revoked, expired and wrong-person codes with one identical refusal', async () => {
    const used = await codeInvite({ scopeId: 'used' })
    await claimAs(other, used.code)
    const revoked = await codeInvite({ scopeId: 'revoked' })
    await revokeInvite({ invite: revoked.id, req: await reqAs(staff) } as never)
    const expired = await codeInvite({ scopeId: 'expired' })
    await setRaw(INVITES, expired.id, { expiresAt: new Date(Date.now() - 1000) })
    const open = await codeInvite({ scopeId: 'open' })
    const bound = await emailInvite('bound@example.com', { scopeId: 'bound' })
    const wrong = `${open.code.replace(/-/g, '').slice(0, 16)}${'a'.repeat(32)}`
    const unknown = `${'b'.repeat(16)}${open.code.replace(/-/g, '').slice(16)}`
    const answers = []
    for (const code of [unknown, 'short', '', 42, null, { $ne: null }, 'x'.repeat(5000), wrong, used.code, revoked.code, expired.code, bound.code])
      answers.push(await thrown(claimAs(alice, code)))
    for (const a of answers) expect(a).toEqual({ ...REFUSED, data: null, keys: answers[0]!.keys })
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1)
    // The open invite is still claimable, with one try spent by the wrong code.
    expect((await raw(INVITES)).find((r) => r.scopeId === 'open')).toMatchObject({ status: 'open', triesLeft: 4 })
    expect((await claimAs(alice, open.code)).grant).toBeTruthy()
  })

  it('does the same hashing work for an unknown code as for a wrong one', async () => {
    const open = await codeInvite()
    const letters = open.code.replace(/-/g, '')
    const hash = vi.spyOn(secretWork, 'hash')
    const equal = vi.spyOn(secretWork, 'equal')
    const work = async (code: unknown) => {
      hash.mockClear()
      equal.mockClear()
      await claimAs(alice, code).catch(() => null)
      return [hash.mock.calls.length, equal.mock.calls.length]
    }
    const wrong = await work(`${letters.slice(0, 16)}${'a'.repeat(32)}`)
    expect(wrong).toEqual([1, 1])
    for (const code of [`${'c'.repeat(16)}${letters.slice(16)}`, 'short', '', 42, null]) expect(await work(code)).toEqual(wrong)
  })

  it('ends the invite after five wrong tries, so even the right code is refused', async () => {
    const made = await codeInvite()
    const wrong = `${made.code.replace(/-/g, '').slice(0, 16)}${'a'.repeat(32)}`
    for (let i = 0; i < 5; i += 1) await claimAs(other, wrong).catch(() => null)
    expect((await raw(INVITES))[0]).toMatchObject({ status: 'expired', triesLeft: 0 })
    expect(await thrown(claimAs(alice, made.code))).toMatchObject(REFUSED)
    expect(await grants()).toEqual([])
  })

  it('spends no try on a wrong code when nobody, or somebody else, is signed in', async () => {
    const made = await codeInvite()
    const wrong = `${made.code.replace(/-/g, '').slice(0, 16)}${'a'.repeat(32)}`
    for (let i = 0; i < 6; i += 1) {
      expect(await thrown(claimAs(null, wrong))).toMatchObject(REFUSED)
      expect(await thrown(claimInvite({ code: wrong, user: as(other), req: await reqAs(alice) } as never))).toMatchObject(REFUSED)
    }
    expect((await raw(INVITES))[0]).toMatchObject({ status: 'open', triesLeft: 5 })
    expect((await claimAs(alice, made.code)).grant).toBeTruthy()
  })

  it('spends tries one at a time when wrong codes arrive together', async () => {
    const made = await codeInvite()
    const wrong = `${made.code.replace(/-/g, '').slice(0, 16)}${'a'.repeat(32)}`
    await Promise.all(Array.from({ length: 8 }, () => claimAs(other, wrong).catch(() => null)))
    expect((await raw(INVITES))[0]).toMatchObject({ status: 'expired', triesLeft: 0 })
  })

  it('refuses a minor with the same plain answer, never the reason, and changes nothing', async () => {
    const made = await codeInvite()
    audit.length = 0
    const was = await state()
    const answer = await thrown(claimAs(kid, made.code))
    expect(answer).toMatchObject(REFUSED)
    expect(JSON.stringify(answer)).not.toMatch(/\b(available|minor|age|underage)\b/i)
    // Byte for byte: no grant, no history row, the invite still open with every try left.
    expect(await state()).toBe(was)
    expect(audit).toEqual([])
    // The same answer as an unknown code.
    const unknown = await thrown(claimAs(kid, `${'d'.repeat(48)}`))
    expect(answer).toEqual(unknown)
    // An adult can still claim it.
    expect((await claimAs(alice, made.code)).grant).toBeTruthy()
  })

  it('treats a veto that throws or answers oddly as a no', async () => {
    const made = await codeInvite()
    for (const answer of [() => { throw new Error('broken') }, () => '', () => false, () => 0, () => ({})]) {
      host.refuse = answer
      expect(await thrown(claimAs(alice, made.code))).toMatchObject(REFUSED)
    }
    expect(await grants()).toEqual([])
  })

  it('needs a signed-in person, who is the user passed in', async () => {
    const made = await codeInvite()
    const was = await state()
    expect(await thrown(claimAs(null, made.code))).toMatchObject(REFUSED)
    for (const user of [alice.id, { id: alice.id }, { id: alice.id, collection: 'elsewhere' }, as(other)])
      expect(await thrown(claimInvite({ code: made.code, user, req: await reqAs(alice) } as never))).toMatchObject(REFUSED)
    expect(await thrown(claimInvite({ code: made.code, user: as(alice) } as never))).toMatchObject(REFUSED)
    expect(await state()).toBe(was)
  })

  it('refuses the inviter claiming their own invite, and an inviter who can no longer grant', async () => {
    const made = await codeInvite()
    audit.length = 0
    expect(await thrown(claimAs(staff, made.code))).toMatchObject(REFUSED)
    host.canGrant = () => false
    expect(await thrown(claimAs(alice, made.code))).toMatchObject(REFUSED)
    delete host.canGrant
    expect((await raw(INVITES))[0]).toMatchObject({ status: 'open', triesLeft: 5 })
    // Refused before the claim hooks run.
    expect(audit).toEqual([])
  })

  it('refuses someone who already holds the position, with the same answer', async () => {
    const first = await codeInvite()
    await claimAs(alice, first.code)
    const second = await codeInvite()
    expect(await thrown(claimAs(alice, second.code))).toMatchObject(REFUSED)
    expect((await raw(INVITES)).find((r) => r._id === second.id || r.id === second.id)).toMatchObject({ status: 'open' })
  })

  it('lets one of two claims at once through', async () => {
    const made = await codeInvite()
    const results = await Promise.allSettled([claimAs(alice, made.code), claimAs(other, made.code)])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(await grants()).toHaveLength(1)
    expect((await raw(INVITES))[0]).toMatchObject({ status: 'claimed' })
  })

  it('refuses a claim that passed its checks before another claim of the same invite committed', async () => {
    const made = await codeInvite()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let reached!: () => void
    const waiting = new Promise<void>((r) => (reached = r))
    // Alice's claim is held in the veto, after the invite was read as open and before her transaction starts.
    host.refuse = async (holder) => {
      if (String(holder.id) === String(alice.id)) {
        reached()
        await gate
      }
      return null
    }
    const slow = claimAs(alice, made.code).then(() => 'claimed', () => 'refused')
    await waiting
    await claimAs(other, made.code)
    release()
    expect(await slow).toBe('refused')
    expect((await grants()).map((g) => String(g.holder))).toEqual([String(other.id)])
  })

  it('undoes everything when a before-claim hook fails', async () => {
    const made = await codeInvite()
    const was = await state()
    host.beforeClaim = () => {
      throw new Error('audit store down')
    }
    expect(await thrown(claimAs(alice, made.code))).toMatchObject(REFUSED)
    expect(await state()).toBe(was)
  })

  it('leaves the caller’s request as it was: no context keys and no transaction', async () => {
    const made = await codeInvite()
    const req = (await createLocalReq({ user: as(alice), context: { probe: 'x' } }, payload)) as PayloadRequest
    const before = JSON.stringify(req.context)
    await claimInvite({ code: made.code, user: as(alice), req } as never)
    expect(JSON.stringify(req.context)).toBe(before)
    expect(req.transactionID).toBeUndefined()
    const staffReq = (await createLocalReq({ user: as(staff), context: { probe: 'y' } }, payload)) as PayloadRequest
    const again = await createInvite({ ...terms({ scopeId: 'p-9' }), req: staffReq } as never)
    await revokeInvite({ invite: (again as { id: string }).id, req: staffReq } as never)
    expect(JSON.stringify(staffReq.context)).toBe(JSON.stringify({ probe: 'y' }))
    expect(staffReq.transactionID).toBeUndefined()
  })
})

describe('email invites are bound to a confirmed contact address', () => {
  const confirmed = async (user: U, address: string, position = 'editor') => {
    await addContact({ position, address, user: as(user), req: await reqAs(user) } as never)
    const token = mail.filter((m) => m.kind === 'confirmContact').at(-1)!.code
    await confirmContact({ token, user: as(user), req: await reqAs(user) } as never)
  }

  it('lets the person with that confirmed address claim it', async () => {
    await confirmed(alice, 'alice.contact@example.com')
    const made = await emailInvite('Alice.Contact@example.com')
    expect((await claimAs(alice, made.code)).grant).toBeTruthy()
  })

  it('refuses anyone else holding the link, and an address that is only added, not confirmed', async () => {
    const made = await emailInvite('alice.contact@example.com')
    expect(await thrown(claimAs(other, made.code))).toMatchObject(REFUSED)
    await addContact({ position: 'editor', address: 'alice.contact@example.com', user: as(alice), req: await reqAs(alice) } as never)
    expect(await thrown(claimAs(alice, made.code))).toMatchObject(REFUSED)
    // A confirmed address for another position doesn't count either.
    await confirmed(other, 'alice.contact@example.com', 'steward')
    expect(await thrown(claimAs(other, made.code))).toMatchObject(REFUSED)
    expect(await grants()).toEqual([])
    expect((await raw(INVITES))[0]).toMatchObject({ status: 'open', triesLeft: 5 })
  })
})

describe('revoking an invite', () => {
  it('goes through canRevoke, and a revoked invite can’t be claimed', async () => {
    const made = await codeInvite()
    for (const who of [alice, other]) expect(await thrown(revokeInvite({ invite: made.id, req: await reqAs(who) } as never))).toMatchObject({ status: 403 })
    expect(await thrown(revokeInvite({ invite: made.id, req: await reqAs(null) } as never))).toMatchObject({ status: 403 })
    audit.length = 0
    await revokeInvite({ invite: made.id, req: await reqAs(revoker) } as never)
    expect((await raw(INVITES))[0]).toMatchObject({ status: 'revoked', revokedBy: revoker.id })
    expect(audit).toEqual(['before:inviteRevoked', 'after:inviteRevoked'])
    expect(await thrown(claimAs(alice, made.code))).toMatchObject(REFUSED)
    // Only an open invite can be revoked.
    expect(await thrown(revokeInvite({ invite: made.id, req: await reqAs(staff) } as never))).toMatchObject({ status: 403 })
  })
})

describe('a helper whose transaction never opens', () => {
  it('refuses with the transactions marker and writes nothing', async () => {
    const made = await codeInvite()
    const was = await state()
    const begin = vi.spyOn(payload.db, 'beginTransaction').mockResolvedValue(null as never)
    try {
      const e = (await revokeInvite({ invite: made.id, req: await reqAs(staff) } as never).then(() => null, (err: unknown) => err)) as { status?: number; data?: unknown } | null
      expect(e?.status).toBe(403)
      expect(e?.data).toEqual({ refusal: 'transactions-required' })
    } finally {
      begin.mockRestore()
    }
    expect(await state()).toBe(was)
  })
})

describe('contact addresses', () => {
  const tokenOf = () => mail.filter((m) => m.kind === 'confirmContact').at(-1)!.code as string

  it('sends a confirmation through sendMail and confirms only for the holder with the right token', async () => {
    const added = (await addContact({ position: 'editor', address: 'ME@example.com', user: as(alice), req: await reqAs(alice) } as never)) as Record<string, unknown>
    expect(added).toMatchObject({ position: 'editor', address: 'me@example.com', confirmed: false })
    expect(mail.at(-1)).toMatchObject({ to: 'me@example.com', kind: 'confirmContact', position: 'editor' })
    const token = tokenOf()
    const [row] = await raw(CONTACTS)
    expect(JSON.stringify(row)).not.toContain(token.replace(/-/g, '').slice(16))
    // Someone else with the token can't confirm it.
    expect(await thrown(confirmContact({ token, user: as(other), req: await reqAs(other) } as never))).toMatchObject(REFUSED)
    expect(await thrown(confirmContact({ token: 'e'.repeat(48), user: as(alice), req: await reqAs(alice) } as never))).toMatchObject(REFUSED)
    audit.length = 0
    await confirmContact({ token, user: as(alice), req: await reqAs(alice) } as never)
    expect(audit).toEqual(['before:contactConfirmed', 'after:contactConfirmed'])
    const [done] = await raw(CONTACTS)
    expect(done!.confirmedAt).toBeTruthy()
    // A used token is refused the same way.
    expect(await thrown(confirmContact({ token, user: as(alice), req: await reqAs(alice) } as never))).toMatchObject(REFUSED)
  })

  it('ends a confirmation token after five wrong tries', async () => {
    await addContact({ position: 'editor', address: 'me@example.com', user: as(alice), req: await reqAs(alice) } as never)
    const token = tokenOf()
    const wrong = `${token.replace(/-/g, '').slice(0, 16)}${'a'.repeat(32)}`
    for (let i = 0; i < 5; i += 1) await confirmContact({ token: wrong, user: as(alice), req: await reqAs(alice) } as never).catch(() => null)
    expect(await thrown(confirmContact({ token, user: as(alice), req: await reqAs(alice) } as never))).toMatchObject(REFUSED)
    expect((await raw(CONTACTS))[0]!.confirmedAt ?? null).toBeNull()
  })

  it('refuses a right token whose tries ran out while it was being confirmed', async () => {
    await addContact({ position: 'editor', address: 'me@example.com', user: as(alice), req: await reqAs(alice) } as never)
    const token = tokenOf()
    const [row] = await raw(CONTACTS)
    // The checks have passed; the last try is spent before the confirming write.
    host.beforeConfirm = () => setRaw(CONTACTS, row!._id, { triesLeft: 0 })
    expect(await thrown(confirmContact({ token, user: as(alice), req: await reqAs(alice) } as never))).toMatchObject(REFUSED)
    expect((await raw(CONTACTS))[0]!.confirmedAt ?? null).toBeNull()
  })

  it('never mails a holder the veto would refuse, and answers as for an unconfirmed address', async () => {
    const offer = async (holder: U) => ((await payload.create({ collection: 'position-grants' as never, data: { holder: holder.id, ...terms() } as never })) as unknown as { id: string }).id
    const confirmFor = async (user: U) => {
      await addContact({ position: 'editor', address: `${user === kid ? 'kid' : 'adult'}.contact@example.com`, user: as(user), req: await reqAs(user) } as never)
      await confirmContact({ token: tokenOf(), user: as(user), req: await reqAs(user) } as never)
    }
    const kidGrant = await offer(kid)
    const unconfirmedGrant = await offer(alice)
    await addContact({ position: 'editor', address: 'alice.unconfirmed@example.com', user: as(alice), req: await reqAs(alice) } as never)
    await confirmFor(kid)
    mail.length = 0
    const was = await state()
    const vetoed = await notifyHolder({ grant: kidGrant, about: 'offered', req: await reqAs(staff) } as never)
    const unconfirmed = await notifyHolder({ grant: unconfirmedGrant, about: 'offered', req: await reqAs(staff) } as never)
    expect(vetoed).toBe(0)
    expect(vetoed).toEqual(unconfirmed)
    expect(mail).toEqual([])
    expect(await state()).toBe(was)
    // A veto that throws is a no as well.
    const adultGrant = await offer(other)
    await confirmFor(other)
    mail.length = 0
    host.refuse = () => {
      throw new Error('broken')
    }
    expect(await notifyHolder({ grant: adultGrant, about: 'offered', req: await reqAs(staff) } as never)).toBe(0)
    delete host.refuse
    expect(await notifyHolder({ grant: adultGrant, about: 'offered', req: await reqAs(staff) } as never)).toBe(1)
    expect(mail.map((m) => m.to)).toEqual(['adult.contact@example.com'])
  })

  it('keeps no contact when the confirmation mail fails', async () => {
    host.sendMail = () => false
    expect(await thrown(addContact({ position: 'editor', address: 'me@example.com', user: as(alice), req: await reqAs(alice) } as never))).toMatchObject({ status: 403 })
    expect(await raw(CONTACTS)).toEqual([])
  })

  it('is only for the signed-in person, and can be removed by them', async () => {
    expect(await thrown(addContact({ position: 'editor', address: 'me@example.com', user: as(other), req: await reqAs(alice) } as never))).toMatchObject({ status: 403 })
    expect(await thrown(addContact({ position: 'editor', address: 'me@example.com', user: null, req: await reqAs(null) } as never))).toMatchObject({ status: 403 })
    expect(await thrown(addContact({ position: 'nope', address: 'me@example.com', user: as(alice), req: await reqAs(alice) } as never))).toMatchObject({ status: 403 })
    await addContact({ position: 'editor', address: 'me@example.com', user: as(alice), req: await reqAs(alice) } as never)
    expect(await thrown(removeContact({ position: 'editor', user: as(other), req: await reqAs(alice) } as never))).toMatchObject({ status: 403 })
    await removeContact({ position: 'editor', user: as(alice), req: await reqAs(alice) } as never)
    expect(await raw(CONTACTS)).toEqual([])
  })

  it('can’t be written through Payload, and is read only by its holder and private readers', async () => {
    await addContact({ position: 'editor', address: 'me@example.com', user: as(alice), req: await reqAs(alice) } as never)
    const [row] = await raw(CONTACTS)
    const id = row!._id
    const was = await state()
    for (const overrideAccess of [false, true]) {
      const user = overrideAccess ? undefined : as(alice)
      expect(await thrown(payload.create({ collection: CONTACTS as never, data: { holder: alice.id, position: 'editor', address: 'x@example.com', confirmedAt: new Date().toISOString() } as never, user, overrideAccess } as never))).toMatchObject({ status: 403 })
      expect(await thrown(payload.update({ collection: CONTACTS as never, id: id as never, data: { confirmedAt: new Date().toISOString() } as never, user, overrideAccess } as never))).toMatchObject({ status: 403 })
      expect(await thrown(payload.delete({ collection: CONTACTS as never, id: id as never, user, overrideAccess } as never))).toMatchObject({ status: 403 })
    }
    expect(await state()).toBe(was)
    const mine = await payload.find({ collection: CONTACTS as never, user: as(alice), overrideAccess: false })
    expect(mine.docs).toHaveLength(1)
    for (const hidden of ['tokenHash', 'selector']) expect(mine.docs[0]).not.toHaveProperty(hidden)
    expect((await payload.find({ collection: CONTACTS as never, user: as(other), overrideAccess: false })).docs).toEqual([])
    expect((await payload.find({ collection: CONTACTS as never, user: as(staff), overrideAccess: false })).docs).toHaveLength(1)
  })

  it('sends position mail only to a confirmed address, and only through sendMail', async () => {
    const first = await codeInvite()
    const { grant } = await claimAs(alice, first.code)
    await addContact({ position: 'editor', address: 'me@example.com', user: as(alice), req: await reqAs(alice) } as never)
    mail.length = 0
    expect(await notifyHolder({ grant, about: 'ending', req: await reqAs(null) } as never)).toBe(0)
    expect(mail).toEqual([])
    await confirmContact({ token: (await (async () => {
      await addContact({ position: 'editor', address: 'me@example.com', user: as(alice), req: await reqAs(alice) } as never)
      return tokenOf()
    })()), user: as(alice), req: await reqAs(alice) } as never)
    mail.length = 0
    expect(await notifyHolder({ grant, about: 'ending', req: await reqAs(null) } as never)).toBe(1)
    expect(mail).toEqual([expect.objectContaining({ to: 'me@example.com', kind: 'position', about: 'ending', grant })])
    host.sendMail = () => {
      throw new Error('down')
    }
    expect(await notifyHolder({ grant, about: 'ended', req: await reqAs(null) } as never)).toBe(0)
    expect(await thrown(notifyHolder({ grant, about: 'password-reset', req: await reqAs(null) } as never))).toMatchObject({ status: 400 })
  })
})

describe('pendingFor', () => {
  it('lists only the caller’s own pending grants, and nobody else’s', async () => {
    const mine = (await payload.create({ collection: 'position-grants' as never, data: { holder: alice.id, ...terms() } as never })) as unknown as { id: string }
    await payload.create({ collection: 'position-grants' as never, data: { holder: other.id, ...terms() } as never })
    const list = await pendingFor(as(alice), { req: await reqAs(alice) })
    expect(list.map((g) => g.id)).toEqual([mine.id])
    expect(list[0]).toEqual({ id: mine.id, position: 'editor', scope: { kind: 'project', id: 'p-1' }, startsAt: null, endsAt: null })
    for (const [user, req] of [[as(other), await reqAs(alice)], [as(alice), await reqAs(null)], [alice.id, await reqAs(alice)], [null, await reqAs(alice)]] as const)
      expect(await thrown(pendingFor(user, { req }))).toMatchObject({ status: 403 })
  })
})

describe('refusals take the same time', () => {
  it('holds every refusal to the floor, so an unknown code and a wrong one can’t be told apart by time', async () => {
    const p = await getPayload({ config: await configFor('positions-invites-timing', { refusalFloorMs: 200 }), key: 'timing' })
    try {
      const staff2 = (await p.create({ collection: 'users', data: { email: 'staff@example.com', password: PW, level: 'staff' } as never })) as unknown as U
      const alice2 = (await p.create({ collection: 'users', data: { email: 'alice@example.com', password: PW, level: 'member' } as never })) as unknown as U
      const made = await codeInvite({}, staff2, p)
      const letters = made.code.replace(/-/g, '')
      const time = async (code: string) => {
        const t = performance.now()
        await claimAs(alice2, code, p).catch(() => null)
        return performance.now() - t
      }
      const unknown = [await time('f'.repeat(48)), await time('g'.repeat(48)), await time('h'.repeat(48))]
      const wrong = [await time(`${letters.slice(0, 16)}${'a'.repeat(32)}`), await time(`${letters.slice(0, 16)}${'b'.repeat(32)}`), await time(`${letters.slice(0, 16)}${'c'.repeat(32)}`)]
      for (const t of [...unknown, ...wrong]) expect(t).toBeGreaterThanOrEqual(195)
      const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
      expect(Math.abs(avg(unknown) - avg(wrong))).toBeLessThan(60)
    } finally {
      await p.db.destroy?.()
    }
  })

  it('refuses every invite and contact helper when start-up was skipped', async () => {
    const config = await configFor('positions-invites-nostart')
    const p = await getPayload({ config, key: 'nostart', disableOnInit: true })
    try {
      const staff2 = (await p.create({ collection: 'users', data: { email: 'staff@example.com', password: PW, level: 'staff' } as never })) as unknown as U
      const req = await reqAs(staff2, p)
      expect(await thrown(createInvite({ ...terms(), req } as never))).toMatchObject(REFUSED)
      expect(await thrown(claimInvite({ code: 'a'.repeat(48), user: as(staff2), req } as never))).toMatchObject(REFUSED)
      expect(await thrown(addContact({ position: 'editor', address: 'me@example.com', user: as(staff2), req } as never))).toMatchObject(REFUSED)
      expect(await thrown(confirmContact({ token: 'a'.repeat(48), user: as(staff2), req } as never))).toMatchObject(REFUSED)
      expect(await thrown(revokeInvite({ invite: 'x', req } as never))).toMatchObject(REFUSED)
    } finally {
      await p.db.destroy?.()
    }
  })

  it('refuses a floor that isn’t a sensible number at setup', async () => {
    for (const bad of [-1, Number.NaN, 60_001, '250']) expect(() => positions(siteOptions({ refusalFloorMs: bad as never }))({ collections: [] } as never)).toThrow(/refusalFloorMs/)
    expect(() => positions(siteOptions({ sendMail: 'yes' as never }))({ collections: [] } as never)).toThrow(/sendMail/)
  })
})
