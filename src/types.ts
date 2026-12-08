import type { Payload, PayloadRequest, Where } from 'payload'

export const GRANTS = 'position-grants'
export const HISTORY = 'position-grant-history'
export const INVITES = 'position-invites'
export const CONTACTS = 'position-contacts'

export type PositionStatus = 'pending' | 'active' | 'paused' | 'revoked' | 'expired'

export type PositionScope = { kind: string; id: string }

/** A kind of position the host offers. `value` is stored; `label` is shown in the admin. */
export type PositionType = {
  value: string
  label?: string
  /** Scope kinds this type may be granted on. Omit to allow any of the host's scope kinds. */
  scopeKinds?: string[]
  /** A position with no scope, such as one that applies to the whole site. Such grants carry no scope kind or id. */
  unscoped?: boolean
}

export type ScopeKind = { value: string; label?: string }

/** What a grant looks like to the host's hooks. Ids are plain strings or numbers, never populated documents. */
export type PositionGrant = {
  id?: string | number
  holder: string | number
  position: string
  scopeKind?: string | null
  scopeId?: string | null
  startsAt?: string | null
  endsAt?: string | null
  grantedBy?: string | number | null
  status: PositionStatus
  revokedAt?: string | null
  revokedBy?: string | number | null
  notes?: string | null
}

export type AccessArgs = {
  req: PayloadRequest
  user: { id: string | number; collection?: string } & Record<string, unknown>
  /** The change being made: the new grant's data, or the fields of an update. The holder is always a plain id. */
  data?: Partial<PositionGrant>
  /** The id of the grant being changed, for an update. */
  id?: string | number
  /** The grant as it is now, when the question is about changing one. Set for `resume` and `extend`. */
  grant?: PositionGrant
  /**
   * What is being asked: a new `grant`, a paused grant switched back on (`resume`), an end date moved later or removed
   * (`extend`), a new invite (`invite`, with `holder: null` because nobody holds it yet) or ending an open invite
   * (`revokeInvite`, with `id` the invite's id).
   */
  change?: 'grant' | 'resume' | 'extend' | 'invite' | 'revokeInvite'
}

export type RefuseArgs = {
  req: PayloadRequest
  /** The holder's user document. */
  holder: Record<string, unknown> & { id: string | number }
  grant: PositionGrant
  /** Always `grant`: the veto runs when the holder accepts a grant, including a grant that was resumed or extended and is pending again. */
  action: 'grant'
}

export type AuditName = 'grant' | 'accept' | 'revoke' | 'expire' | 'pause' | 'resume' | 'endDate'

export type AuditEvent = {
  event: AuditName
  phase: 'before' | 'after'
  grant: PositionGrant
  /** The grant as it was before a revoke or expiry. Absent for a grant. */
  previous?: PositionGrant
  /** Who acted: the signed-in user's auth collection and id, or null for server code and the expiry sweep. */
  by: { collection: string; id: string | number } | null
  req: PayloadRequest
}

export type AuditHook = (event: AuditEvent) => void | Promise<void>

/** The invite and contact events. They have their own hooks and no history rows: the invite and contact rows are the record. */
export type InviteAuditName = 'invite' | 'claim' | 'inviteRevoked' | 'contactConfirmed'

/** An invite as hooks and helpers see it. Never the code, its hash or the email address. */
export type InviteView = {
  id: string | number
  kind: 'code' | 'email'
  position: string
  scopeKind: string | null
  scopeId: string | null
  startsAt: string | null
  endsAt: string | null
  expiresAt: string
  status: 'open' | 'claimed' | 'revoked' | 'expired'
  createdBy: string | number | null
  /** Set once the invite is claimed: who claimed it and the grant it made. */
  claimedBy?: string | number | null
  grant?: string | number | null
}

export type InviteAuditEvent = {
  event: InviteAuditName
  phase: 'before' | 'after'
  /** The invite, for `invite`, `claim` and `inviteRevoked`. */
  invite?: InviteView
  /** For `claim`: the grant made for the person who claimed it, once it exists (the `after` event). */
  grant?: string | number
  /** For `contactConfirmed`: the contact's id, holder and position. Never the address. */
  contact?: { id: string | number; holder: string | number; position: string }
  by: { collection: string; id: string | number } | null
  req: PayloadRequest
}

export type InviteAuditHook = (event: InviteAuditEvent) => void | Promise<void>

/**
 * A message the plugin asks the host to send. The plugin never sends mail itself. `invite` goes to the address an
 * invite was made for, `confirmContact` to an address someone added as a contact, and `position` only to a confirmed
 * contact address. Sign-in and security mail never comes through here.
 */
export type PositionMail = {
  to: string
  kind: 'invite' | 'confirmContact' | 'position'
  /** The invite code or the confirmation token, for `invite` and `confirmContact`. Put it in a link; never log it. */
  code?: string
  /** For `position`: what the message is about. */
  about?: 'offered' | 'ending' | 'ended'
  /** For `position`: the grant's id. */
  grant?: string | number
  position: string
  scopeKind?: string | null
  scopeId?: string | null
  /** For `invite` and `confirmContact`: when the code stops working. */
  expiresAt?: string
  req: PayloadRequest
}

export type RefuseFn = (args: RefuseArgs) => string | null | undefined | Promise<string | null | undefined>

export type PositionsOptions = {
  /** Turn the plugin off without removing it. Default true. */
  enabled?: boolean
  /** The users collection holders come from. Default `users`. */
  users?: string
  /** The kinds of position the host offers. With none, nothing can be granted. */
  positionTypes: PositionType[]
  /** The kinds of record a position can be scoped to, such as an organization or a project. */
  scopeKinds: ScopeKind[]
  /**
   * Who may grant. Only an exact `true` counts: a truthy value, a throw or no hook at all means nobody can. Called with
   * the new grant's data when a grant is created.
   */
  canGrant?: (args: AccessArgs) => boolean | Promise<boolean>
  /** Who may revoke, pause or shorten a grant. Default: whoever `canGrant` allows. Fails closed the same way. Only grants the person can also read can be changed: the read rule limits every update. Resuming a grant or moving its end date later or to none always needs `canGrant` too, and the veto. */
  canRevoke?: (args: AccessArgs) => boolean | Promise<boolean>
  /**
   * Who may read grants. Default: anyone `canGrant` allows reads all; everyone else reads only their own. May return a
   * Payload `where` to narrow what is visible. Updates are limited the same way: nobody changes a grant they can't read.
   */
  canRead?: (args: Omit<AccessArgs, 'data'>) => boolean | Where | Promise<boolean | Where>
  /**
   * A veto the host controls. It runs when the holder accepts a grant, never when someone grants it, so the granter
   * can't learn who is barred. Every grant, and every resume or extension, leaves the grant pending until the holder
   * accepts, the same for everyone. Required: pass a function, or exactly `false` for no veto (`null`, `0` and `''` are
   * refused at setup). A signed-in holder who is vetoed gets a plain Forbidden; the reason is only seen by server code
   * with no signed-in user. Return `null` (or nothing) to go ahead, or a reason to refuse. A throw, `false` or anything else
   * also refuses, with a general reason.
   */
  refuseGrant: RefuseFn | false
  /**
   * Who may read a grant's notes and the history. Separate from `canGrant`, so a granter limited to one scope doesn't
   * read everything. Nobody can unless this is given. For notes it is called with the `grant` and must answer exactly
   * `true`. For the history it is called with no grant, and may answer `true` or a Payload `where` on the history rows
   * (`snapshot.scopeKind`, `snapshot.scopeId`, `snapshot.holder` and so on) to narrow what is visible.
   */
  canReadPrivate?: (args: { req: PayloadRequest; user: AccessArgs['user']; grant: PositionGrant | undefined }) => boolean | Where | Promise<boolean | Where>
  /**
   * The plugin writes the history in the same database transaction as the grant, so a history failure undoes the
   * change. Without transactions it can't promise that, so it refuses every change. Set true only if you accept a
   * grant that can be saved without its history row. Default false.
   */
  allowWithoutTransactions?: boolean
  /** Audit hooks. A `before` hook that throws stops the change. An `after` hook that throws is logged and ignored. */
  audit?: {
    beforeGrant?: AuditHook
    afterGrant?: AuditHook
    beforeAccept?: AuditHook
    afterAccept?: AuditHook
    beforeRevoke?: AuditHook
    afterRevoke?: AuditHook
    beforeExpire?: AuditHook
    afterExpire?: AuditHook
    beforePause?: AuditHook
    afterPause?: AuditHook
    beforeResume?: AuditHook
    afterResume?: AuditHook
    beforeEndDateChange?: AuditHook
    afterEndDateChange?: AuditHook
    beforeInvite?: InviteAuditHook
    afterInvite?: InviteAuditHook
    beforeClaim?: InviteAuditHook
    afterClaim?: InviteAuditHook
    beforeInviteRevoked?: InviteAuditHook
    afterInviteRevoked?: InviteAuditHook
    beforeContactConfirmed?: InviteAuditHook
    afterContactConfirmed?: InviteAuditHook
  }
  /**
   * Sends the plugin's mail: email invites, contact confirmations and position notices. Only an exact `true` counts as
   * sent; a throw or anything else is a failure, and the invite or contact that needed it isn't kept. Without it, email
   * invites and contact addresses are refused. Never wire sign-in or security mail to the contact addresses.
   */
  sendMail?: (mail: PositionMail) => boolean | Promise<boolean>
  /**
   * The least time, in milliseconds, a refused claim or contact confirmation takes, so a refusal can't be told apart by
   * how long it took. Default 250. From 0 to 60000.
   */
  refusalFloorMs?: number
  /** Let people grant positions to themselves. Default false: a person can't grant, resume or extend their own. */
  allowSelfGrant?: boolean
  /** The admin group the collection sits in. Default `Accounts`. */
  adminGroup?: string
}

export type PayloadLike = Payload | { payload: Payload }
