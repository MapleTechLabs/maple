import { PROFILE_SPAN_IDS_MAX } from "@maple/domain/profiles"
import { Number as Num, Array as Arr } from "effect"
import type { SpanNodeData } from "../trace-data"

export const TAB_VALUES = ["details", "logs", "infrastructure", "profile"] as const

/** Span ids one profile read names, the API's limit: a deeper subtree is cut off, widest levels first. */
export const PROFILE_SPAN_CAP = PROFILE_SPAN_IDS_MAX

/** The span and its descendants, breadth first: a sample belongs to the innermost running span. */
export const subtreeSpanIds = (span: SpanNodeData): ReadonlyArray<string> => {
	const ids: Array<string> = []
	let level: ReadonlyArray<SpanNodeData> = [span]
	while (level.length > 0 && ids.length < PROFILE_SPAN_CAP) {
		ids.push(...Arr.map(level, (node) => node.spanId))
		level = Arr.flatMap(level, (node) => node.children)
	}
	return ids.slice(0, PROFILE_SPAN_CAP)
}

/** Whether more spans sit under `span` than one read names, so its profile covers only some. */
export const subtreeIsCut = (span: SpanNodeData): boolean => {
	let count = 0
	let level: ReadonlyArray<SpanNodeData> = [span]
	while (level.length > 0) {
		count = Num.sum(count, level.length)
		if (count > PROFILE_SPAN_CAP) return true
		level = Arr.flatMap(level, (node) => node.children)
	}
	return false
}
