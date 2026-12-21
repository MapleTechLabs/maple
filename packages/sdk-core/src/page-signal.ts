// Page-wide signal leases, kept separate from `page.ts` so the eager bundle
// does not ship collector leasing when only the deferred chunk calls it.
import { page, type PageSignal } from "./page"

/** This bundled copy: instances of one copy share a lease, another copy does not. */
const COPY = Symbol("maple-sdk-copy")

/**
 * Lease one page collector for this bundled copy. `undefined` means another
 * copy already runs it, and starting it again would report everything twice.
 */
export function claimPageSignal(signal: PageSignal): (() => void) | undefined {
	const leases = page().leases
	const lease = leases.get(signal)
	if (lease && lease.owner !== COPY) return undefined
	const held = lease ?? { owner: COPY, count: 0 }
	held.count++
	leases.set(signal, held)
	let released = false
	return () => {
		if (released) return
		released = true
		held.count--
		if (held.count <= 0 && leases.get(signal) === held) leases.delete(signal)
	}
}

/** Test seam: how many instances of this copy hold `signal`, 0 when another copy or nobody does. */
export function pageSignalLeasesForTests(signal: PageSignal): number {
	const lease = page().leases.get(signal)
	return lease?.owner === COPY ? lease.count : 0
}

/** Test seam: have another bundled copy hold `signal`. */
export function leasePageSignalAsOtherCopyForTests(signal: PageSignal): void {
	page().leases.set(signal, { owner: Symbol("other maple-sdk copy"), count: 1 })
}
