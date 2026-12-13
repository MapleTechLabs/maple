import { PROFILE_SPAN_IDS_MAX } from "@maple/domain/profiles"
import { Number as Num, Array as Arr } from "effect"
import * as Tabs from "../../kit/tabs.helpers"
import type { SpanNodeData } from "../trace-data"

export const TAB_VALUES = ["details", "logs", "infrastructure", "profile"] as const

/**
 * The tabs model over the tabs on screen. Its indexes count against `shown` alone: the highlight
 * follows its tab by value, and one left by a longer earlier set falls back to the selected tab.
 */
export const tabsOver = (tabs: Tabs.Model, shown: ReadonlyArray<string>): Tabs.Model => {
	const selected = shown.includes(tabs.selected) ? tabs.selected : (shown[0] ?? tabs.selected)
	const highlighted = tabs.values[tabs.highlightedIndex]
	const kept = highlighted === undefined ? -1 : shown.indexOf(highlighted)
	return {
		...tabs,
		values: shown,
		selected,
		highlightedIndex: kept >= 0 ? kept : Num.ReducerMax.combine(0, shown.indexOf(selected)),
	}
}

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
