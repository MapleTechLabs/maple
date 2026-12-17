/**
 * Why an incident resolved when no check said so. A notification shows the note in place of
 * "back within its threshold", which would be untrue.
 */
import { String as Str } from "effect"

export const DELETED_RULE_RESOLVE_DETAIL = "Resolved: the alert was deleted"

/** A split rule that alerts on no data stopped expecting a group silent for its whole memory. */
export const SILENT_GROUP_RESOLVE_DETAIL = "Resolved: this group sent no data for 24 hours"

const MANUAL_RESOLVE_PREFIX = "Resolved by "

/** "Resolved by Dana Kim"; a click from an unnamed account reads "a teammate". */
export const manualResolveNote = (name: string | null): string =>
	`${MANUAL_RESOLVE_PREFIX}${name ?? "a teammate"}`

export const isResolutionNote = (detail: string | null | undefined): detail is string =>
	detail != null &&
	(detail === DELETED_RULE_RESOLVE_DETAIL ||
		detail === SILENT_GROUP_RESOLVE_DETAIL ||
		Str.startsWith(MANUAL_RESOLVE_PREFIX)(detail))
