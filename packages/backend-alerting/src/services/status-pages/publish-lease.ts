import { Number as Num, Option, Array as Arr, String as Str } from "effect"

/** Marks a `published_hash` that holds a running publish's lease instead of a content hash. */
export const PUBLISH_LEASE_PREFIX = "publishing:"

/** How long one publish owns its page's edge copy, by the database's clock; a dead worker's page frees up after it. */
export const PUBLISH_LEASE_MS = Num.multiply(3, 60_000)

/** Well inside the lease, so a write this cut off has settled before another publish may start. */
export const PUBLISH_TIMEOUT_MS = 60_000

export const encodePublishLease = (untilMs: number, token: string): string =>
	`${PUBLISH_LEASE_PREFIX}${untilMs}:${token}`

/** Added to a running publish's lease when an older one wrote after it: its owner then loses it too. */
export const PUBLISH_LEASE_STALE_SUFFIX = ":stale"

/** True while another publish owns the page: a content hash or an expired lease does not. */
export const isPublishLeaseHeld = (publishedHash: string | null, nowMs: number): boolean =>
	publishedHash !== null &&
	Str.startsWith(PUBLISH_LEASE_PREFIX)(publishedHash) &&
	Option.exists(Arr.get(Str.split(":")(publishedHash), 1), (untilMs) => nowMs < Number(untilMs))
