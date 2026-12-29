/** The traces list's URL filters: the facets in both polarities, the chips, and the search edits. */
import { encodeJson } from "@maple/views/data/request-key"
import { Number as Num, Array as Arr, String as Str, Option, Schema } from "effect"
import { attributeChipText } from "@maple/views/lib/where-clause-filters"
import { AppRoute, hrefOf } from "../../route"
import type { TracesSearch } from "../../route/search"
import { facetChipsOf } from "@maple/views/kit/filters/facet-lists"

export type Search = typeof TracesSearch.Type

/** The sidebar's facets, by their include param. */
export const Facet = Schema.Literals([
	"deploymentEnvs",
	"namespaces",
	"services",
	"spanNames",
	"httpMethods",
	"httpStatusCodes",
])
export type Facet = typeof Facet.Type

export const SortKey = Schema.Literals(["timestamp", "durationMs", "spanCount"])
export type SortKey = typeof SortKey.Type
type AttributeParam = "attributeFilters" | "resourceAttributeFilters"
type AttributeEntry = NonNullable<Search["attributeFilters"]>[number]

/** One facet in both polarities, as the sidebar spells it. */
export const FACETS = [
	{ label: "Environment", include: "deploymentEnvs", exclude: "excludedDeploymentEnvs" },
	{ label: "Namespace", include: "namespaces", exclude: "excludedNamespaces" },
	{ label: "Service", include: "services", exclude: "excludedServices" },
	{ label: "Root span", include: "spanNames", exclude: "excludedSpanNames" },
	{ label: "HTTP method", include: "httpMethods", exclude: "excludedHttpMethods" },
	{ label: "Status code", include: "httpStatusCodes", exclude: "excludedHttpStatusCodes" },
] as const satisfies ReadonlyArray<{ label: string; include: Facet; exclude: keyof Search }>

export type ExcludedParam = (typeof FACETS)[number]["exclude"]

export const excludedOf = (facet: Facet): ExcludedParam =>
	Option.match(
		Arr.findFirst(FACETS, (entry) => entry.include === facet),
		{ onNone: (): ExcludedParam => "excludedServices", onSome: (entry) => entry.exclude },
	)

export interface TraceFilterChip {
	readonly id: string
	readonly label: string
	readonly values: ReadonlyArray<string>
	readonly negated: boolean
	/** The connector in place of is / is not (attribute chips). */
	readonly operator?: string
	/** The search without this chip's filter. */
	readonly remove: (search: Search) => Search
}

const sameEntry = (a: AttributeEntry, b: AttributeEntry): boolean =>
	a.key === b.key &&
	a.value === b.value &&
	a.negated === b.negated &&
	a.matchMode === b.matchMode &&
	encodeJson(a.or ?? []) === encodeJson(b.or ?? [])

const attributeChips = (search: Search, param: AttributeParam): ReadonlyArray<TraceFilterChip> => {
	const prefix = param === "resourceAttributeFilters" ? "resource." : ""
	return Arr.map(search[param] ?? [], (entry) => {
		const text = attributeChipText(prefix, entry)
		const group = entry.or !== undefined && entry.or.length > 0 ? `:or:${encodeJson(entry.or)}` : ""
		const mode = entry.matchMode === undefined ? "" : `:${entry.matchMode}`
		return {
			id: `${param}:${entry.key}:${entry.value}:${entry.negated === true ? "not" : "is"}${mode}${group}`,
			label: text.label,
			values: text.value === "" ? [] : [text.value],
			...Option.match(Option.fromUndefinedOr(text.operator), {
				onNone: () => undefined,
				onSome: (operator) => ({ operator }),
			}),
			negated: entry.negated === true,
			remove: (s: Search): Search => {
				const rest = Arr.filter(s[param] ?? [], (other) => !sameEntry(other, entry))
				return { ...s, [param]: rest.length > 0 ? rest : undefined }
			},
		}
	})
}

/** The `contains` switch each include param can carry; removing the chip drops it too. */
export const matchModeOf = (
	param: string,
): "serviceMatchMode" | "spanNameMatchMode" | "deploymentEnvMatchMode" | "namespaceMatchMode" | undefined => {
	switch (param) {
		case "services":
			return "serviceMatchMode"
		case "spanNames":
			return "spanNameMatchMode"
		case "deploymentEnvs":
			return "deploymentEnvMatchMode"
		case "namespaces":
			return "namespaceMatchMode"
		default:
			return undefined
	}
}

const facetChip = (
	search: Search,
	param: (typeof FACETS)[number]["include" | "exclude"],
	label: string,
	values: ReadonlyArray<string>,
	negated: boolean,
): TraceFilterChip => {
	const modeParam = negated ? undefined : matchModeOf(param)
	const remove = (s: Search): Search =>
		modeParam === undefined
			? { ...s, [param]: undefined }
			: { ...s, [param]: undefined, [modeParam]: undefined }
	const chip: TraceFilterChip = { id: param, label, values, negated, remove }
	return modeParam !== undefined && search[modeParam] === "contains"
		? { ...chip, operator: "contains" }
		: chip
}

/** The rail's checkbox shows `hasError: true`; a clause can also ask for the traces without an error. */
const NO_ERROR_CHIP: TraceFilterChip = {
	id: "hasError",
	label: "Has error",
	values: ["false"],
	negated: false,
	remove: (search) => ({ ...search, hasError: undefined }),
}

/** Applied facet and attribute filters, sidebar order, exclusions first. */
export const traceFilterChips = (search: Search): ReadonlyArray<TraceFilterChip> => {
	const facetChips = (isNegated: boolean) =>
		Arr.map(
			facetChipsOf(FACETS, (param) => search[param], isNegated),
			(chip) => facetChip(search, chip.param, chip.label, chip.values, chip.isNegated),
		)
	const attributes = [
		...attributeChips(search, "attributeFilters"),
		...attributeChips(search, "resourceAttributeFilters"),
	]
	return [
		...facetChips(true),
		...facetChips(false),
		...(search.hasError === false ? [NO_ERROR_CHIP] : []),
		...Arr.filter(attributes, (chip) => chip.negated),
		...Arr.filter(attributes, (chip) => !chip.negated),
	]
}

export const removeTraceFilterChips = (search: Search, chips: ReadonlyArray<TraceFilterChip>): Search =>
	Arr.reduce(chips, search, (acc, chip) => chip.remove(acc))

/** Any facet, attribute, where-clause or error/duration filter. */
export const isFiltered = (search: Search): boolean =>
	traceFilterChips(search).length > 0 ||
	Str.trim(search.whereClause ?? "") !== "" ||
	search.hasError === true ||
	search.minDurationMs !== undefined ||
	search.maxDurationMs !== undefined ||
	search.minSpanCount !== undefined ||
	search.maxSpanCount !== undefined ||
	search.root !== undefined

/** The list is the traces with no stored root, alone or beside the rest (the grouped list only). */
export const listsRootless = (search: Search): boolean =>
	(search.rootOnly ?? true) && search.root !== undefined

/**
 * A span count bound or a root filter pages over the trace index, which holds no duration: the
 * engine refuses a duration sort beside either. The per-span list sends neither.
 */
export const canSortByDuration = (search: Search): boolean =>
	!(search.rootOnly ?? true) ||
	(search.root === undefined && search.minSpanCount === undefined && search.maxSpanCount === undefined)

/** Any sidebar filter is set. */
export const hasSidebarFilters = (search: Search): boolean =>
	Arr.some(
		FACETS,
		(facet) => (search[facet.include]?.length ?? 0) > 0 || (search[facet.exclude]?.length ?? 0) > 0,
	) ||
	search.hasError !== undefined ||
	search.minDurationMs !== undefined ||
	search.maxDurationMs !== undefined ||
	search.minSpanCount !== undefined ||
	search.maxSpanCount !== undefined ||
	search.root !== undefined ||
	(search.attributeFilters?.length ?? 0) > 0 ||
	(search.resourceAttributeFilters?.length ?? 0) > 0

// --- the peek and the trace links ----------------------------------------------------------------

const PEEK_CLEARED = { peek: undefined, peekRow: undefined, peekT: undefined, peekSpan: undefined }

/** The search without the peek: the open sheet is one visit's, not the list's. */
export const withoutPeek = (search: Search): Search => ({ ...search, ...PEEK_CLEARED })

/** A row's trace, its time and (per-span lists) its span. */
export const peekSearchFor = (
	search: Search,
	row: Readonly<{ traceId: string; startTime: string; isRootSpan: boolean; spanId: string }>,
): Search => ({
	...search,
	peek: row.traceId,
	peekT: row.startTime,
	peekRow: row.isRootSpan ? undefined : row.spanId,
	peekSpan: row.isRootSpan ? undefined : row.spanId,
})

// Every row prints a link per render; one map per search object keeps a re-render from printing them again.
const traceHrefs = new WeakMap<Search, Map<string, string>>()

/** A trace page link that keeps the list's search. */
export const traceHrefFrom = (
	search: Search,
	traceId: string,
	t: string | undefined,
	spanId: string | undefined,
): string => {
	const hrefs = traceHrefs.get(search) ?? new Map<string, string>()
	traceHrefs.set(search, hrefs)
	const key = `${traceId}\u0000${t ?? ""}\u0000${spanId ?? ""}`
	const known = hrefs.get(key)
	if (known !== undefined) return known
	const href = printTraceHref(search, traceId, t, spanId)
	hrefs.set(key, href)
	return href
}

const printTraceHref = (
	search: Search,
	traceId: string,
	t: string | undefined,
	spanId: string | undefined,
) => {
	const list = hrefOf(AppRoute.Traces({ search: withoutPeek(search) }))
	const page = hrefOf(AppRoute.Trace({ traceId, search: { t, spanId } }))
	const listQuery = Option.match(Str.indexOf("?")(list), {
		onNone: () => "",
		onSome: (question) => Str.slice(Num.increment(question))(list),
	})
	const [path, pageQuery = ""] = Str.split("?")(page)
	const query = Arr.join(
		Arr.filter([listQuery, pageQuery], (part) => part !== ""),
		"&",
	)
	return query === "" ? path : `${path}?${query}`
}

/** The list's window alone, as a query string: what the peeked trace's links keep. */
export const timeQueryOf = ({ startTime, endTime, timePreset }: Search): string =>
	Str.split("?")(hrefOf(AppRoute.Traces({ search: { startTime, endTime, timePreset } })))[1] ?? ""

/** The list's URL for a search. */
export const tracesHref = (search: Search): string => hrefOf(AppRoute.Traces({ search }))
