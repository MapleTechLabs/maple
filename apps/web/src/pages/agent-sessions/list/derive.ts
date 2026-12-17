/** The sessions list's search: its filters, sort, warehouse inputs and evaluation options. */
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import type { AiSessionSortDir, AiSessionSortKey } from "@maple/domain/http"
import type { ListAiSessionsInput } from "@maple/web-data/warehouse/ai-sessions"
import type { Types } from "effect"
import type { TimeWindow } from "../../../data/time-range"
import type { AgentSessionsSearch } from "../../../route/search"
import type { RangeKey, SessionRow } from "./schemas"
import { urlSortPatch } from "../../../kit/table-sort"

export type Search = typeof AgentSessionsSearch.Type

export const PAGE_SIZE = 50
export const MAX_RETAINED_SESSIONS = 500

/** A page's ranked count, falling back to its row count for a server that predates the field. */
export const rankedOf = (page: { readonly data: ReadonlyArray<unknown>; readonly ranked?: number }): number =>
	page.ranked ?? page.data.length

export const FILTER_KEYS = [
	"vendors",
	"services",
	"environments",
	"models",
	"agents",
	"tools",
	"providers",
	"operations",
	"q",
	"hasErrors",
	"grouped",
	"durationMin",
	"durationMax",
	"costMin",
	"costMax",
	"tokensMin",
	"tokensMax",
	"llmCallsMin",
	"llmCallsMax",
	"toolCallsMin",
	"toolCallsMax",
	"evaluator",
	"evaluatorVerdict",
] as const satisfies ReadonlyArray<keyof Search>

/** Each range section's URL params. */
export const RANGE_PARAMS = {
	duration: ["durationMin", "durationMax"],
	cost: ["costMin", "costMax"],
	tokens: ["tokensMin", "tokensMax"],
	llmCalls: ["llmCallsMin", "llmCallsMax"],
	toolCalls: ["toolCallsMin", "toolCallsMax"],
} as const satisfies Record<RangeKey, readonly [keyof Search, keyof Search]>

export type Sort = Readonly<{ sortBy: AiSessionSortKey; sortDir: AiSessionSortDir }>

const DEFAULT_SORT: Sort = { sortBy: "startTime", sortDir: "desc" }

const isDefaultSort = (sort: Sort) =>
	sort.sortBy === DEFAULT_SORT.sortBy && sort.sortDir === DEFAULT_SORT.sortDir

export const sortOf = (search: Search): Sort => ({
	sortBy: search.sortBy ?? DEFAULT_SORT.sortBy,
	sortDir: search.sortDir ?? DEFAULT_SORT.sortDir,
})

/** The sorted column flips; any other starts descending; the default order clears both params. */
export const sortPatch = (search: Search, key: AiSessionSortKey) =>
	urlSortPatch(sortOf(search), key, DEFAULT_SORT)

export const hasFilters = (search: Search): boolean =>
	Arr.some(FILTER_KEYS, (key) => {
		const value = search[key]
		return Arr.isArray(value) ? value.length > 0 : value !== undefined && value !== false
	})

const some = (values: ReadonlyArray<string> | undefined) =>
	values !== undefined && values.length > 0 ? [...values] : undefined

export type FilterInputs = Omit<ListAiSessionsInput, "limit" | "offset">

/** The search an org reads under: the evaluation filter only inside the `llmEvals` rollout. */
export const effectiveSearch = (search: Search, hasEvals: boolean): Search =>
	hasEvals ? search : { ...search, evaluator: undefined, evaluatorVerdict: undefined }

/** The evaluation filter of a search; a verdict alone filters nothing, a name alone means `fail`. */
export const evaluationOf = (search: Search) => {
	const name = search.evaluator === undefined ? "" : Str.trim(search.evaluator)
	return name === "" ? undefined : { name, verdict: search.evaluatorVerdict ?? "fail" }
}

/** A facet option of the evaluation section: the verdict, a colon, the evaluator's name. */
export const evaluationOptionKey = (evaluation: { readonly name: string; readonly verdict: string }) =>
	`${evaluation.verdict}:${evaluation.name}`

const EVALUATION_OPTION = /^(pass|fail):([\s\S]+)$/

/** The evaluator and verdict an option key names; undefined for a key no option has. */
export const parseEvaluationOptionKey = (
	key: string,
): { readonly name: string; readonly verdict: "pass" | "fail" } | undefined => {
	const match = Option.getOrUndefined(Str.match(EVALUATION_OPTION)(key))
	const verdict = match?.[1]
	const name = match?.[2]
	return (verdict === "pass" || verdict === "fail") && name !== undefined ? { name, verdict } : undefined
}

/** The warehouse filter inputs for a search and the resolved window. */
export const filterInputs = (search: Search, window: TimeWindow): FilterInputs => {
	const sort = sortOf(search)
	const query = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(search.q), Str.trim))
	return {
		startTime: window.startTime,
		endTime: window.endTime,
		vendorIds: some(search.vendors),
		serviceNames: some(search.services),
		deploymentEnvs: some(search.environments),
		models: some(search.models),
		agentNames: some(search.agents),
		toolNames: some(search.tools),
		providers: some(search.providers),
		operations: some(search.operations),
		search: query === undefined || query === "" ? undefined : query,
		hasErrors: search.hasErrors === true ? true : undefined,
		excludeTraceSessions: search.grouped === true ? true : undefined,
		durationMinMs: Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(search.durationMin), (durationMin) =>
				Num.multiply(durationMin, 1000),
			),
		),
		durationMaxMs: Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(search.durationMax), (durationMax) =>
				Num.multiply(durationMax, 1000),
			),
		),
		costMin: search.costMin,
		costMax: search.costMax,
		tokensMin: search.tokensMin,
		tokensMax: search.tokensMax,
		llmCallsMin: search.llmCallsMin,
		llmCallsMax: search.llmCallsMax,
		toolCallsMin: search.toolCallsMin,
		toolCallsMax: search.toolCallsMax,
		evaluation: evaluationOf(search),
		...(isDefaultSort(sort) ? undefined : sort),
	}
}

const OPTIONAL_INPUT_KEYS = [
	"vendorIds",
	"serviceNames",
	"deploymentEnvs",
	"models",
	"agentNames",
	"toolNames",
	"providers",
	"operations",
	"search",
	"hasErrors",
	"excludeTraceSessions",
	"durationMinMs",
	"durationMaxMs",
	"costMin",
	"costMax",
	"tokensMin",
	"tokensMax",
	"llmCallsMin",
	"llmCallsMax",
	"toolCallsMin",
	"toolCallsMax",
	"evaluation",
	"sortBy",
	"sortDir",
] as const satisfies ReadonlyArray<keyof FilterInputs>

/** The inputs without their unset keys, as a JSON round trip would leave them. */
export const presentInputs = (inputs: FilterInputs): FilterInputs => {
	const present: Types.Mutable<FilterInputs> = {
		startTime: inputs.startTime,
		endTime: inputs.endTime,
	}
	const copy = <K extends (typeof OPTIONAL_INPUT_KEYS)[number]>(key: K) => {
		const value = inputs[key]
		if (value !== undefined) present[key] = value
	}
	Arr.forEach(OPTIONAL_INPUT_KEYS, copy)
	return present
}

/** The filters the details read is scoped by; a sort or window change keeps them. */
export const countedFilters = (inputs: FilterInputs) => ({
	vendorIds: inputs.vendorIds,
	serviceNames: inputs.serviceNames,
	deploymentEnvs: inputs.deploymentEnvs,
	models: inputs.models,
	agentNames: inputs.agentNames,
	toolNames: inputs.toolNames,
	providers: inputs.providers,
	operations: inputs.operations,
	search: inputs.search,
})

export type DisplayRow = SessionRow & { readonly hasDetails: boolean }
