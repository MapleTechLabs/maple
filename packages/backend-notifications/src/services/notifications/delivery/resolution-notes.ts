/**
 * Why an incident resolved when no check said so. A notification shows the note in place of
 * "back within its threshold", which would be untrue.
 */
import { Array as Arr, String as Str } from "effect"

export const DELETED_RULE_RESOLVE_DETAIL = "Resolved: the alert was deleted"

/** A split rule that alerts on no data stopped expecting a group silent for its whole memory. */
export const SILENT_GROUP_RESOLVE_DETAIL = "Resolved: this group sent no data for 24 hours"

const MANUAL_RESOLVE_PREFIX = "Resolved by "

/** An edit or a pause retired the incident: its value was not measured again. */
export const RULE_CHANGED_RESOLVE_DETAIL = `${MANUAL_RESOLVE_PREFIX}a change to the alert`

const FLOW_HANDOFF_PREFIX = "Handed to alert flow "

/** A live alert flow took over a rule whose own incident was open. */
export const flowHandoffNote = (flowNames: ReadonlyArray<string>): string =>
	`${FLOW_HANDOFF_PREFIX}${Arr.join(flowNames, ", ")}`

/** Every note starts one of these ways; an evaluator's own reason starts with none of them. */
const NOTE_PREFIXES = [MANUAL_RESOLVE_PREFIX, FLOW_HANDOFF_PREFIX, "Resolved: "]

/** "Resolved by Dana Kim"; a click from an unnamed account reads "a teammate". */
export const manualResolveNote = (name: string | null): string =>
	`${MANUAL_RESOLVE_PREFIX}${name ?? "a teammate"}`

export const isResolutionNote = (detail: string | null | undefined): detail is string =>
	detail != null && Arr.some(NOTE_PREFIXES, (prefix) => Str.startsWith(prefix)(detail))
