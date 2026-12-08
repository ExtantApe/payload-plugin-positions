# K931: requirements for Invitations, from the Positions invite review

Invites live in the Invitations plugin, `@extantape/payload-plugin-invitations` (owner ruling, 2026-12-08, through the chief of staff). Positions had its own invite code in PR #12. It was cut before any release, and these are the things its review found that Invitations has to hold too. Each one had a test in Positions, and each test failed when its guard was removed. Where Invitations works differently (it binds an invitation to an email address and a single link, not to codes), the requirement applies to its own equivalent step.

Positions still does its part: `canAcceptInvite` runs the `refuseGrant` veto at the `canAccept` step, and `grantFromInvite` asks `canGrant`, the self-grant rule and the veto again at the `grant` step, refusing each the same way. The list below is what Invitations owns.

## The requirements

1. **A vetoed minor's address gets no offer mail.** If the host's veto would refuse the holder, nothing about a position offer is sent to their address, ever. The count or status an adult can see must be identical to the one for an address that isn't confirmed, so the adult can't tell a vetoed child from an unconfirmed address. Nothing is written either. This was a real bug found in the PR #12 review: a minor's confirmed contact address could still be mailed an offer.
2. **A wrong code spends a try only for a signed-in caller who is the same user passed in.** Nobody signed in, or somebody signed in who isn't the user passed in, gets the refusal and spends nothing. Otherwise anyone could burn another person's tries.
3. **A contact confirmation is refused when its tries run out between the check and the write.** The confirming write must itself require tries left (one conditional write), so a try spent elsewhere in that gap stops it.
4. **A helper refuses with the transactions marker when no transaction opens.** The marker is a 403 whose data is exactly `{ refusal: 'transactions-required' }`, and nothing is written.
5. **No self-claim.** The inviter can't take their own offer.
6. **A claim is one conditional write.** The invitation goes from open to taken in a single write that matches its status (and, for Invitations, its current token hash), so of two claims at once only one wins.
7. **Every refusal is identical.** Unknown, malformed, wrong, used, withdrawn, expired, wrong-person and vetoed all give the same status and the same body, with no reason.
8. **Never record an accepted offer the host's grant refused.** Today Invitations spends the link and records the offer as accepted before it calls `grant`, and keeps that record when `grant` throws. Staff who read the record then see an accepted offer with no grant behind it, and can work out that a child was vetoed. Invitations must not record an accepted offer that `grant` refused, or, until it does, the host must set `canAccept` to Positions' `canAcceptInvite`, which runs the same veto before anything is spent or recorded. The Positions README makes `canAccept` required for this reason, and `grantFromInvite` refuses unless `canAcceptInvite` said yes on the same request, so Invitations must keep passing one request object to `canAccept` and then `grant`.

## The shape of the test for requirement 1

From the removed `test/invites.test.ts`, as it stood at commit `a7bd87b` (`git show a7bd87b:test/invites.test.ts`, the test named "never mails a holder the veto would refuse, and answers as for an unconfirmed address"). Shortened:

```ts
const kidGrant = await offer(kid) // kid is flagged underage; the host veto refuses them
const unconfirmedGrant = await offer(alice) // an adult whose address is added but not confirmed
await addContact({ position: 'editor', address: 'alice.unconfirmed@example.com', user: as(alice), req: await reqAs(alice) })
await confirmFor(kid) // the minor's address is confirmed
mail.length = 0
const was = await state()
const vetoed = await notifyHolder({ grant: kidGrant, about: 'offered', req: await reqAs(staff) })
const unconfirmed = await notifyHolder({ grant: unconfirmedGrant, about: 'offered', req: await reqAs(staff) })
expect(vetoed).toBe(0)
expect(vetoed).toEqual(unconfirmed) // the adult sees the same answer for both
expect(mail).toEqual([]) // no mail at all
expect(await state()).toBe(was) // nothing written
// A veto that throws is a no as well; with the veto removed, the adult's notice goes out.
```

For Invitations, the same shape: send an offer of a position to a vetoed child's address and to an address with no account yet, then check that no mail went to the child, that what the sender sees is the same for both, and that nothing was written for the child.
