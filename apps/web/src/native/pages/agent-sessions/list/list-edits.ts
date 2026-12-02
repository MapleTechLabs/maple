/** The sessions list's search edits: what a filter, a range or a clear writes to the URL. */
import { formatCompact, parseRange } from "@maple/views/ui/filters/range-format"
import { Array as Arr, Record as Rec } from "effect"
import {
	evaluationOf,
	evaluationOptionKey,
	FILTER_KEYS,
	parseEvaluationOptionKey,
	RANGE_PARAMS,
} from "../../../../page/agent-sessions/list/derive"
import type { ListFacet } from "../../../../page/agent-sessions/list/message"
import type { RangeKey } from "../../../../page/agent-sessions/list/model"
import { RANGE_UNITS } from "../../../../page/agent-sessions/list/update"
import type { Search } from "./messages"

export type Draft = Readonly<{ min: string; max: string }>

export const RANGE_KEYS: ReadonlyArray<RangeKey> = ["duration", "cost", "tokens", "llmCalls", "toolCalls"]

export const rangeOf = (search: Search, range: RangeKey) => {
	const [minKey, maxKey] = RANGE_PARAMS[range]
	const min = search[minKey]
	const max = search[maxKey]
	return { min: typeof min === "number" ? min : undefined, max: typeof max === "number" ? max : undefined }
}

/** A range's draft: the canonical text of each bound. */
export const draftOf = (range: RangeKey, min: number | undefined, max: number | undefined): Draft => {
	const unit = RANGE_UNITS[range]
	return { min: formatCompact(min, unit), max: formatCompact(max, unit) }
}

/** The drafts the inputs show for a search. */
export const draftsOf = (search: Search): Readonly<Record<string, Draft>> =>
	Rec.fromEntries(
		Arr.map(RANGE_KEYS, (range) => {
			const { min, max } = rangeOf(search, range)
			return [range, draftOf(range, min, max)]
		}),
	)

/** A reversed pair is a typo, so it is swapped rather than committed as-is. */
export const withRange = (
	search: Search,
	range: RangeKey,
	min: number | undefined,
	max: number | undefined,
): Search => {
	const [minKey, maxKey] = RANGE_PARAMS[range]
	const isReversed = min !== undefined && max !== undefined && min > max
	return { ...search, [minKey]: isReversed ? max : min, [maxKey]: isReversed ? min : max }
}

/** A typed draft's bounds, parsed in the range's unit. */
export const parsedDraft = (range: RangeKey, draft: Draft) => {
	const unit = RANGE_UNITS[range]
	return { min: parseRange(draft.min, unit), max: parseRange(draft.max, unit) }
}

const toggled = (values: ReadonlyArray<string> | undefined, name: string) => {
	const current = values ?? []
	const next = current.includes(name) ? Arr.filter(current, (value) => value !== name) : [...current, name]
	return next.length > 0 ? next : undefined
}

export const toggledFacet = (search: Search, facet: ListFacet, name: string): Search => ({
	...search,
	[facet]: toggled(search[facet], name),
})

/** One evaluation option at a time: a new one replaces the current, the current one clears. */
export const toggledEvaluation = (search: Search, key: string): Search => {
	const current = evaluationOf(search)
	const chosen = parseEvaluationOptionKey(key)
	const isCurrent = current !== undefined && evaluationOptionKey(current) === key
	return isCurrent || chosen === undefined
		? { ...search, evaluator: undefined, evaluatorVerdict: undefined }
		: { ...search, evaluator: chosen.name, evaluatorVerdict: chosen.verdict }
}

/** Every rail and toolbar filter cleared; the sort stays. */
export const clearedAllFilters = (search: Search): Search => ({
	...search,
	...Rec.fromEntries(Arr.map(FILTER_KEYS, (key) => [key, undefined])),
})

export const withoutKey = (record: Readonly<Record<string, number>>, key: string) =>
	Rec.fromEntries(Arr.filter(Rec.toEntries(record), ([entry]) => entry !== key))
