import { toExactAttributeFilters } from "@maple/views/lib/where-clause-filters"
import { formatCompact } from "@maple/views/kit/filters/range-format"
import { applyWhereClause, type TracesSearchLike } from "./model/advanced-filter-sync"
import { String as Str, Option } from "effect"
import { type Search, tracesHref } from "./list-derive"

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

/** The trace index holds no duration: a search it answers cannot keep a duration sort. */
const withoutDurationSort = (search: Search): Search =>
	search.sortBy === "durationMs" ? { ...search, sortBy: undefined, sortDir: undefined } : search

/** A reversed pair is swapped; a bound under one span is no bound. A bound set drops a duration sort. */
export const withSpanCount = (search: Search, min: number | undefined, max: number | undefined): Search => {
	const bound = (value: number | undefined) => (value !== undefined && value >= 1 ? value : undefined)
	const [low, high] = min !== undefined && max !== undefined && min > max ? [max, min] : [min, max]
	const next = { ...search, minSpanCount: bound(low), maxSpanCount: bound(high) }
	return next.minSpanCount === undefined && next.maxSpanCount === undefined
		? next
		: withoutDurationSort(next)
}

export const spanCountDraftOf = (search: Search) => ({
	min: formatCompact(search.minSpanCount, "count"),
	max: formatCompact(search.maxSpanCount, "count"),
})

/**
 * The list of traces whose root span was never stored. Such a trace has no root span to filter
 * on, so only the service filters, the span count bounds and the window stay; a duration sort
 * goes too, since the trace index holds no duration.
 */
export const withMissingRoot = (search: Search): Search =>
	withoutDurationSort({
		...clearedWhereClause(search),
		services: search.services,
		serviceMatchMode: search.serviceMatchMode,
		excludedServices: search.excludedServices,
		rootOnly: undefined,
		root: "missing",
	})

export const withoutMissingRoot = (search: Search): Search => ({ ...search, root: undefined })

/**
 * "Root traces only" flipped. The per-span list reads no trace index: it applies no root filter,
 * no span count bound and no span count sort, and its rail hides their controls, so they go.
 */
export const withRootOnlyToggled = (search: Search): Search => {
	if (!(search.rootOnly ?? true)) return { ...search, rootOnly: undefined }
	const perSpan = {
		...search,
		rootOnly: false,
		root: undefined,
		minSpanCount: undefined,
		maxSpanCount: undefined,
	}
	return perSpan.sortBy === "spanCount" ? { ...perSpan, sortBy: undefined, sortDir: undefined } : perSpan
}

const some = (values: ReadonlyArray<unknown> | undefined) => values !== undefined && values.length > 0

/** A filter on the root span is set: everything a search can narrow by but the services. */
const filtersOnRootSpan = (search: Search): boolean =>
	search.hasError !== undefined ||
	search.minDurationMs !== undefined ||
	search.maxDurationMs !== undefined ||
	some(search.spanNames) ||
	some(search.excludedSpanNames) ||
	some(search.httpMethods) ||
	some(search.excludedHttpMethods) ||
	some(search.httpStatusCodes) ||
	some(search.excludedHttpStatusCodes) ||
	some(search.deploymentEnvs) ||
	some(search.excludedDeploymentEnvs) ||
	some(search.namespaces) ||
	some(search.excludedNamespaces) ||
	some(search.attributeFilters) ||
	some(search.resourceAttributeFilters)

/**
 * A trace with no stored root has no root span to filter on, and the engine refuses such a filter
 * beside `root`. The filter was asked for last, so it stays and the root filter goes.
 */
const leavingRootless = (search: Search): Search =>
	search.root !== undefined && filtersOnRootSpan(search) ? { ...search, root: undefined } : search

/** The toolbar search's text: one root span name matched by `contains`, else none. */
export const spanSearchTextOf = (search: Search): string =>
	search.spanNameMatchMode === "contains" && search.spanNames?.length === 1
		? (search.spanNames[0] ?? "")
		: ""

/**
 * The toolbar search replaces the root span filter with a `contains` match, and drops a where
 * clause, whose text would no longer say what the list shows. Text leaves the rootless list.
 */
export const withSpanSearch = (search: Search, text: string): Search => {
	const trimmed = Str.trim(text)
	if (trimmed === spanSearchTextOf(search)) return search
	if (trimmed === "" && search.spanNameMatchMode !== "contains") return search
	return leavingRootless({
		...search,
		whereClause: undefined,
		spanNames: trimmed === "" ? undefined : [trimmed],
		spanNameMatchMode: trimmed === "" ? undefined : "contains",
	})
}

const copy = (values: ReadonlyArray<string> | undefined) =>
	Option.getOrUndefined(Option.map(Option.fromUndefinedOr(values), (values) => [...values]))

/** The URL's filters as `applyWhereClause` reads them (its arrays are mutable). */
const asSearchLike = (search: Search): TracesSearchLike => ({
	...search,
	services: copy(search.services),
	spanNames: copy(search.spanNames),
	httpMethods: copy(search.httpMethods),
	httpStatusCodes: copy(search.httpStatusCodes),
	deploymentEnvs: copy(search.deploymentEnvs),
	namespaces: copy(search.namespaces),
	excludedServices: copy(search.excludedServices),
	excludedSpanNames: copy(search.excludedSpanNames),
	excludedDeploymentEnvs: copy(search.excludedDeploymentEnvs),
	excludedNamespaces: copy(search.excludedNamespaces),
	excludedHttpMethods: copy(search.excludedHttpMethods),
	excludedHttpStatusCodes: copy(search.excludedHttpStatusCodes),
})

/**
 * An edit in the rail or the chip bar keeps the clause's text only while every param the clause
 * sets still holds what it says; the filters themselves stay.
 */
export const withoutStaleClause = (search: Search): Search =>
	search.whereClause === undefined ||
	tracesHref(withClause(search, search.whereClause)) === tracesHref(search)
		? search
		: { ...search, whereClause: undefined }

/** `applyWhereClause`: every param a clause can own is replaced by what this clause (and the rest) sets. */
export const withClause = (search: Search, clause: string): Search => {
	const next = applyWhereClause(asSearchLike(search), clause)
	return leavingRootless({
		...clearedWhereClause(search),
		whereClause: next.whereClause,
		services: next.services,
		spanNames: next.spanNames,
		hasError: next.hasError,
		minDurationMs: next.minDurationMs,
		maxDurationMs: next.maxDurationMs,
		httpMethods: next.httpMethods,
		httpStatusCodes: next.httpStatusCodes,
		deploymentEnvs: next.deploymentEnvs,
		namespaces: next.namespaces,
		rootOnly: next.rootOnly,
		attributeFilters: toExactAttributeFilters(next.attributeFilters),
		resourceAttributeFilters: toExactAttributeFilters(next.resourceAttributeFilters),
		serviceMatchMode: next.serviceMatchMode,
		spanNameMatchMode: next.spanNameMatchMode,
		deploymentEnvMatchMode: next.deploymentEnvMatchMode,
		namespaceMatchMode: next.namespaceMatchMode,
		excludedServices: next.excludedServices,
		excludedSpanNames: next.excludedSpanNames,
		excludedDeploymentEnvs: next.excludedDeploymentEnvs,
		excludedNamespaces: next.excludedNamespaces,
		excludedHttpMethods: next.excludedHttpMethods,
		excludedHttpStatusCodes: next.excludedHttpStatusCodes,
	})
}
