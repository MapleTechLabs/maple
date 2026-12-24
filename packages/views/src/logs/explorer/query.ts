import { Number as Num, Array as Arr, Equal, Option, Record as Rec, Schema } from "effect"
import { severitySpellings } from "@maple/domain/log-severity"
import { splitWhereClause } from "@maple/domain/where-clause"
import { decodeLogAttributeFilter, logAttributeQueryFilters } from "../../lib/log-attribute-filters"
import { attributeChipText, toQueryAttributeFilter } from "../../lib/where-clause-filters"
import { facetChipsOf } from "../../kit/filters/facet-lists"
import { EVENT_NAME_ATTRIBUTE } from "../log-fidelity"
import type { LogsFilterInput } from "../log-source"
import { clauseParams, parseLogsWhereClause } from "./advanced-filter-sync"
import { severityFloorLabel, validSeverityFloor } from "./severity-floor"

// What the logs explorer shows, as plain data: each app keeps it in its own URL (the dashboard's
// typed search, Maple Local's hash) under the same names, so a filtered link reads the same in both.

const StringList = Schema.optional(Schema.Array(Schema.String))
const Contains = Schema.optional(Schema.Literal("contains"))

const attributeFilterLeafFields = {
	key: Schema.String,
	value: Schema.String,
	matchMode: Schema.optionalKey(Schema.Literals(["contains", "has", "exists", "gt", "gte", "lt", "lte"])),
	negated: Schema.optionalKey(Schema.Boolean),
}

/** A where clause's attribute predicate, with the other members of an `(a OR b)` group. */
const AttributeFilterEntry = Schema.Struct({
	...attributeFilterLeafFields,
	or: Schema.optionalKey(Schema.Array(Schema.Struct(attributeFilterLeafFields))),
})

export const LogsMode = Schema.Literals(["list", "patterns"])
export type LogsMode = typeof LogsMode.Type

export const LogsQuery = Schema.Struct({
	services: StringList,
	severities: StringList,
	deploymentEnvs: StringList,
	deploymentEnvMatchMode: Contains,
	namespaces: StringList,
	namespaceMatchMode: Contains,
	excludedServices: StringList,
	excludedSeverities: StringList,
	excludedDeploymentEnvs: StringList,
	excludedNamespaces: StringList,
	/** A severity floor: only logs whose severity number is this or above (`13` is WARN and above). */
	minSeverity: Schema.optional(Schema.Number),
	/** Exact attribute filters from a row or the sheet: `[!]log:<key>=<value>` / `[!]res:<key>=<value>`. */
	attrs: StringList,
	/** The advanced filter's clause; the facet params it sets are synced into their own params. */
	whereClause: Schema.optional(Schema.String),
	attributeFilters: Schema.optional(Schema.Array(AttributeFilterEntry)),
	resourceAttributeFilters: Schema.optional(Schema.Array(AttributeFilterEntry)),
	/** Attribute keys pinned as stream columns, in pin order. */
	columns: StringList,
	/** Exact OTel event names: only records whose event name is one of these. */
	eventNames: StringList,
	/** The events view: only records that carry an event name, whatever it is. */
	eventsOnly: Schema.optional(Schema.Boolean),
	/** Substring match on the body. */
	search: Schema.optional(Schema.String),
	traceId: Schema.optional(Schema.String),
	/** `patterns` clusters the matching logs instead of listing them (a source with `logPatterns`). */
	mode: Schema.optional(LogsMode),
})
export type LogsQuery = typeof LogsQuery.Type

/** The keys of `LogsQuery`: what a host copies out of (and back into) its own URL. */
export const LOGS_QUERY_KEYS = Rec.keys(LogsQuery.fields)

/** The `LogsQuery` part of a wider URL search. */
export const logsQueryOf = (search: LogsQuery): LogsQuery =>
	Rec.fromEntries(Arr.map(LOGS_QUERY_KEYS, (key) => [key, search[key]] as const))

export const modeOf = (query: LogsQuery): LogsMode => query.mode ?? "list"

/** The sidebar's facets, by their include param. */
export const Facet = Schema.Literals(["severities", "deploymentEnvs", "namespaces", "services"])
export type Facet = typeof Facet.Type

export const EXCLUDED_OF = {
	severities: "excludedSeverities",
	deploymentEnvs: "excludedDeploymentEnvs",
	namespaces: "excludedNamespaces",
	services: "excludedServices",
} as const satisfies Record<Facet, keyof LogsQuery>

/** A facet's include param and its excluded twin. */
export const paramsOf = (facet: Facet) => ({ include: facet, exclude: EXCLUDED_OF[facet] })

type AttributeParam = "attributeFilters" | "resourceAttributeFilters"

const joined = <A, B>(first: ReadonlyArray<A> | undefined, second: ReadonlyArray<B>) => {
	const all: ReadonlyArray<A | B> = [...(first ?? []), ...second]
	return all.length > 0 ? all : undefined
}

/** The `attrs` chips and the advanced filter's attribute predicates, as the requests take them. */
export const attributeQueryFilters = (query: LogsQuery) => {
	const chips = logAttributeQueryFilters(query.attrs)
	const clause = (param: AttributeParam) => Arr.map(query[param] ?? [], toQueryAttributeFilter)
	return {
		attributeFilters: joined(chips.attributeFilters, clause("attributeFilters")),
		resourceAttributeFilters: joined(chips.resourceAttributeFilters, clause("resourceAttributeFilters")),
	}
}

/** The events view as a filter: the record carries an event name. */
const HAS_EVENT_NAME = { key: EVENT_NAME_ATTRIBUTE, mode: "exists" } as const

/** The attribute filters with the events view among them: it narrows whatever they narrow. */
const attributeFiltersOf = (
	query: LogsQuery,
): Pick<LogsFilterInput, "attributeFilters" | "resourceAttributeFilters"> => {
	const attributes = attributeQueryFilters(query)
	return query.eventsOnly === true
		? { ...attributes, attributeFilters: [...(attributes.attributeFilters ?? []), HAS_EVENT_NAME] }
		: attributes
}

/** A level the advanced filter names covers every spelling of it; one ticked in the rail is that exact text. */
const spelledOut = (values: ReadonlyArray<string> | undefined, typed: ReadonlyArray<string>) =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(values), (levels) =>
			Arr.dedupe(
				Arr.flatMap(levels, (level) =>
					typed.includes(level) ? [...severitySpellings(level), level] : [level],
				),
			),
		),
	)

/**
 * The stream's filters. An app-wide namespace pin overrides the query's namespace filters (they
 * stay in the URL; unpinning restores them).
 */
export const listFiltersOf = (query: LogsQuery, pinnedNamespace: string | null): LogsFilterInput => {
	const isPinned = pinnedNamespace !== null
	const typed = parseLogsWhereClause(query.whereClause).filters
	return {
		serviceNames: query.services,
		severities: spelledOut(query.severities, Arr.fromNullishOr(typed.severity)),
		environments: query.deploymentEnvs,
		deploymentEnvMatchMode: query.deploymentEnvMatchMode,
		namespaces: isPinned ? [pinnedNamespace] : query.namespaces,
		namespaceMatchMode: isPinned ? undefined : query.namespaceMatchMode,
		excludedServiceNames: query.excludedServices,
		excludedSeverities: spelledOut(query.excludedSeverities, typed.excludedSeverities),
		excludedEnvironments: query.excludedDeploymentEnvs,
		excludedNamespaces: isPinned ? undefined : query.excludedNamespaces,
		minSeverity: Option.getOrUndefined(validSeverityFloor(query.minSeverity)),
		search: query.search,
		traceId: query.traceId,
		eventNames: query.eventNames,
		...attributeFiltersOf(query),
	}
}

/** The histogram counts exactly what the stream lists: its bars are that list over time. */
export const volumeFiltersOf = (query: LogsQuery, pinnedNamespace: string | null): LogsFilterInput =>
	listFiltersOf(query, pinnedNamespace)

/** Facet counts within the attribute-filtered set and the pin, so every option stays pickable. */
export const facetFiltersOf = (query: LogsQuery, pinnedNamespace: string | null): LogsFilterInput => ({
	namespaces: pinnedNamespace === null ? undefined : [pinnedNamespace],
	...attributeFiltersOf(query),
})

/** How many filters narrow the stream: each non-empty facet or attribute list, the floor, the search, the trace scope, the events view. */
export const activeFilterCount = (query: LogsQuery): number =>
	Num.sumAll([
		Arr.filter(
			[
				query.services,
				query.severities,
				query.deploymentEnvs,
				query.namespaces,
				query.excludedServices,
				query.excludedSeverities,
				query.excludedDeploymentEnvs,
				query.excludedNamespaces,
				query.eventNames,
				query.attrs,
				query.attributeFilters,
				query.resourceAttributeFilters,
			],
			(values) => (values?.length ?? 0) > 0,
		).length,
		Arr.fromOption(validSeverityFloor(query.minSeverity)).length,
		query.search ? 1 : 0,
		query.traceId ? 1 : 0,
		query.eventsOnly === true ? 1 : 0,
	])

/** Any filter narrowing the stream, the search and trace scope included. */
export const hasActiveFilters = (query: LogsQuery): boolean => activeFilterCount(query) > 0

/**
 * The query's display state (columns, mode) with every filter key present and `undefined`, so a
 * host that merges it over its wider URL search clears them there too.
 */
export const withoutFilters = (query: LogsQuery): LogsQuery => ({
	...Rec.fromEntries(Arr.map(LOGS_QUERY_KEYS, (key) => [key, undefined] as const)),
	columns: query.columns,
	mode: query.mode,
})

/** The query without its exclusions: negated facets, attribute chips and clause predicates. */
export const withoutExclusions = (query: LogsQuery): LogsQuery =>
	withoutChips(
		query,
		Arr.filter(logFilterChips(query), (chip) => chip.negated),
	)

/** Every excluded value, for the empty state's "why is this empty" hint. */
export const excludedValues = (query: LogsQuery): ReadonlyArray<string> =>
	Arr.flatMap(
		Arr.filter(logFilterChips(query), (chip) => chip.negated),
		(chip: LogFilterChip) => chip.values,
	)

const FACETS = [
	{ label: "Severity", include: "severities", exclude: "excludedSeverities" },
	{ label: "Service", include: "services", exclude: "excludedServices" },
	{ label: "Environment", include: "deploymentEnvs", exclude: "excludedDeploymentEnvs" },
	{ label: "Namespace", include: "namespaces", exclude: "excludedNamespaces" },
] as const

export type ChipParam =
	| (typeof FACETS)[number]["include" | "exclude"]
	| "traceId"
	| "minSeverity"
	| "eventNames"
	| "eventsOnly"
	| "attrs"
	| AttributeParam

export interface LogFilterChip {
	readonly param: ChipParam
	readonly label: string
	readonly values: ReadonlyArray<string>
	readonly negated: boolean
	/** Set on attribute chips: the one `attrs` entry the chip removes, not the whole param. */
	readonly attr?: string
	/** Set on advanced-filter attribute chips: the index of the entry the chip removes. */
	readonly index?: number
	/** The connector in place of is / is not (advanced-filter attribute chips). */
	readonly operator?: string | undefined
}

/** The substring mode an include list carries (`env contains "prod"`); it goes when the list changes. */
const matchModeOf = (param: string) =>
	param === "deploymentEnvs"
		? ("deploymentEnvMatchMode" as const)
		: param === "namespaces"
			? ("namespaceMatchMode" as const)
			: undefined

/** The query with `param`'s substring mode cleared, if it has one. */
export const withoutMatchMode = (query: LogsQuery, param: string): LogsQuery => {
	const mode = matchModeOf(param)
	return mode === undefined ? query : { ...query, [mode]: undefined }
}

/** The severity floor as a chip: `Severity is at least WARN`. */
const floorChips = (query: LogsQuery): ReadonlyArray<LogFilterChip> =>
	Arr.map(Arr.fromOption(validSeverityFloor(query.minSeverity)), (floor) => ({
		param: "minSeverity",
		label: "Severity",
		values: [severityFloorLabel(floor)],
		negated: false,
		operator: "is at least",
	}))

/** The event name picks as one chip, and the events view as `Event name exists`. */
const eventChips = (query: LogsQuery): ReadonlyArray<LogFilterChip> => [
	...(query.eventNames !== undefined && query.eventNames.length > 0
		? [{ param: "eventNames" as const, label: "Event", values: query.eventNames, negated: false }]
		: []),
	...(query.eventsOnly === true
		? [
				{
					param: "eventsOnly" as const,
					label: "Event name",
					values: [],
					negated: false,
					operator: "exists",
				},
			]
		: []),
]

/** The applied filters, exclusions first; the trace scope and the severity floor lead them all. */
export const logFilterChips = (query: LogsQuery): ReadonlyArray<LogFilterChip> => {
	const attrs = Arr.flatMap(query.attrs ?? [], (entry) => {
		const filter = decodeLogAttributeFilter(entry)
		return filter ? [{ entry, filter }] : []
	})
	const facetChips = (isNegated: boolean): ReadonlyArray<LogFilterChip> =>
		Arr.map(
			facetChipsOf(FACETS, (param) => query[param], isNegated),
			({ param, label, values }) => {
				const mode = matchModeOf(param)
				const operator = mode !== undefined && query[mode] === "contains" ? "contains" : undefined
				return { param, label, values, negated: isNegated, operator }
			},
		)
	const attrChips = (isNegated: boolean): ReadonlyArray<LogFilterChip> =>
		Arr.map(
			Arr.filter(attrs, (a) => a.filter.negated === isNegated),
			({ entry, filter }) => ({
				param: "attrs" as const,
				label: filter.key,
				values: [filter.value],
				negated: isNegated,
				attr: entry,
			}),
		)
	const clauseChips = (isNegated: boolean): ReadonlyArray<LogFilterChip> =>
		Arr.flatMap(["attributeFilters", "resourceAttributeFilters"] as const, (param) =>
			Arr.flatMap(query[param] ?? [], (entry, index) => {
				if ((entry.negated === true) !== isNegated) return []
				const text = attributeChipText(param === "resourceAttributeFilters" ? "resource." : "", entry)
				const values = text.value === "" ? [] : [text.value]
				return [
					{ param, label: text.label, values, operator: text.operator, negated: isNegated, index },
				]
			}),
		)
	return [
		...(query.traceId
			? [{ param: "traceId" as const, label: "Trace", values: [query.traceId], negated: false }]
			: []),
		...floorChips(query),
		...facetChips(true),
		...attrChips(true),
		...clauseChips(true),
		...facetChips(false),
		...eventChips(query),
		...attrChips(false),
		...clauseChips(false),
	]
}

/**
 * The clause without the conditions that set these params: one that still described them would name
 * another list, and one dropped whole would narrow a level it names to a single spelling.
 */
const clauseWithout = (whereClause: string | undefined, params: ReadonlyArray<string>) => {
	if (!Arr.some(clauseParams(whereClause), (param) => params.includes(param))) return whereClause
	const kept = Arr.filter(splitWhereClause(whereClause ?? ""), (condition) => {
		const owned = clauseParams(condition)
		return owned.length > 0 && !Arr.some(owned, (param) => params.includes(param))
	})
	return kept.length > 0 ? Arr.join(kept, " AND ") : undefined
}

/** The query with these chips' filters removed: a facet chip clears its param, an attribute chip its entry. */
export const withoutChips = (query: LogsQuery, chips: ReadonlyArray<LogFilterChip>): LogsQuery => {
	const cleared = Rec.fromEntries(
		Arr.flatMap(
			Arr.filter(chips, (chip) => chip.attr === undefined && chip.index === undefined),
			(chip: LogFilterChip): ReadonlyArray<readonly [string, undefined]> => {
				const mode = matchModeOf(chip.param)
				return mode === undefined
					? [[chip.param, undefined]]
					: [
							[chip.param, undefined],
							[mode, undefined],
						]
			},
		),
	)
	const dropped = new Set(Arr.flatMap(chips, (chip) => (chip.attr === undefined ? [] : [chip.attr])))
	const attrs = Arr.filter(query.attrs ?? [], (entry) => !dropped.has(entry))
	const kept = (param: AttributeParam) => {
		const indexes = new Set(
			Arr.flatMap(chips, (chip) =>
				chip.param === param && chip.index !== undefined ? [chip.index] : [],
			),
		)
		const rest = Arr.filter(query[param] ?? [], (_, index) => !indexes.has(index))
		return rest.length > 0 ? rest : undefined
	}
	return {
		...query,
		...cleared,
		attrs: attrs.length > 0 ? attrs : undefined,
		attributeFilters: kept("attributeFilters"),
		resourceAttributeFilters: kept("resourceAttributeFilters"),
		// A chip the advanced filter set takes its condition with it.
		whereClause: clauseWithout(
			query.whereClause,
			Arr.map(chips, (chip) => chip.param),
		),
	}
}

/**
 * An edited query. One that changes a param the advanced filter set takes that condition with it, as
 * a removed chip does, so the panel never describes another list.
 */
export const editedQuery = (query: LogsQuery, next: LogsQuery): LogsQuery => {
	const whereClause = clauseWithout(
		next.whereClause,
		Arr.filter(LOGS_QUERY_KEYS, (key) => !Equal.equals(query[key], next[key])),
	)
	return whereClause === next.whereClause ? next : { ...next, whereClause }
}

/** The rail's floor pick: the pressed floor picked again lifts it. */
export const withSeverityFloor = (query: LogsQuery, floor: number): LogsQuery => ({
	...query,
	minSeverity: query.minSeverity === floor ? undefined : floor,
})

/** The chip's id: its param, `attrs:<entry>` or `<param>:<index>`. */
export const chipId = (chip: LogFilterChip): string =>
	chip.attr !== undefined
		? `attrs:${chip.attr}`
		: chip.index !== undefined
			? `${chip.param}:${chip.index}`
			: chip.param
