import { formatCompact } from "@maple/views/ui/filters/range-format"
import { String as Str } from "effect"
import type { Search } from "./derive"

/** `applyWhereClause(search, "")`: the clause and every param a clause can set leave the URL. */
export const clearedWhereClause = (search: Search): Search => ({
	...search,
	whereClause: undefined,
	services: undefined,
	spanNames: undefined,
	hasError: undefined,
	minDurationMs: undefined,
	maxDurationMs: undefined,
	httpMethods: undefined,
	httpStatusCodes: undefined,
	deploymentEnvs: undefined,
	namespaces: undefined,
	rootOnly: undefined,
	attributeFilters: undefined,
	resourceAttributeFilters: undefined,
	serviceMatchMode: undefined,
	spanNameMatchMode: undefined,
	deploymentEnvMatchMode: undefined,
	namespaceMatchMode: undefined,
	excludedServices: undefined,
	excludedSpanNames: undefined,
	excludedDeploymentEnvs: undefined,
	excludedNamespaces: undefined,
	excludedHttpMethods: undefined,
	excludedHttpStatusCodes: undefined,
})

/** A reversed pair is swapped rather than committed. */
export const withDuration = (search: Search, min: number | undefined, max: number | undefined): Search => {
	const [low, high] = min !== undefined && max !== undefined && min > max ? [max, min] : [min, max]
	return { ...search, minDurationMs: low, maxDurationMs: high }
}

export const durationDraftOf = (search: Search) => ({
	min: formatCompact(search.minDurationMs, "ms"),
	max: formatCompact(search.maxDurationMs, "ms"),
})

/** The toolbar search's text: one root span name matched by `contains`, else none. */
export const spanSearchTextOf = (search: Search): string =>
	search.spanNameMatchMode === "contains" && search.spanNames?.length === 1
		? (search.spanNames[0] ?? "")
		: ""

/**
 * The toolbar search replaces the root span filter with a `contains` match, and drops a where
 * clause, whose text would no longer say what the list shows.
 */
export const withSpanSearch = (search: Search, text: string): Search => {
	const trimmed = Str.trim(text)
	if (trimmed === spanSearchTextOf(search)) return search
	if (trimmed === "" && search.spanNameMatchMode !== "contains") return search
	return {
		...search,
		whereClause: undefined,
		spanNames: trimmed === "" ? undefined : [trimmed],
		spanNameMatchMode: trimmed === "" ? undefined : "contains",
	}
}
