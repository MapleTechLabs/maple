import { Number as Num, Option, String as Str } from "effect"

const DELETING_PREFIX = "deleting:"

/** How long a cleanup worker holds a Cloudflare delete lease before another sweep takes over. */
export const CLEANUP_DELETE_LEASE_MS = Num.multiply(3, 60_000)

type CleanupCloudflareState =
	| { readonly _tag: "plain"; readonly id: string }
	| { readonly _tag: "deleting"; readonly untilMs: number; readonly id: string }

/** Encodes a durable in-flight Cloudflare deletion lease into a cleanup column value. */
export const encodeCleanupDeleteLease = (id: string, untilMs: number): string =>
	`${DELETING_PREFIX}${untilMs}:${id}`

/** True once teardown has stamped a delete lease on a cleanup column value. */
export const isCleanupDeleting = (value: string | null): boolean =>
	value !== null && Str.startsWith(DELETING_PREFIX)(value)

/** Decodes a non-null cleanup Cloudflare ID into either a plain adoptable ID or an in-flight delete lease. */
export const parseCleanupCloudflareId = (value: string): CleanupCloudflareState => {
	if (!Str.startsWith(DELETING_PREFIX)(value)) return { _tag: "plain", id: value }
	const rest = Str.slice(DELETING_PREFIX.length)(value)
	const colon = Str.indexOf(":")(rest)
	if (Option.isNone(colon)) return { _tag: "plain", id: value }
	const untilMs = Number(Str.slice(0, colon.value)(rest))
	const id = Str.slice(Num.increment(colon.value))(rest)
	if (!Number.isFinite(untilMs) || id.length === 0) return { _tag: "plain", id: value }
	return { _tag: "deleting", untilMs, id }
}
