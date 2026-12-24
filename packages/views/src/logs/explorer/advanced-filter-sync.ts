import { Number as Num, Match, Array as Arr, Option, Record as Rec, String as Str } from "effect"
import {
	type AttributeFilterEntry,
	type AttributeMaps,
	parseFilterClauses,
} from "@maple/views/lib/where-clause-filters"
import { parseLogSearch } from "./search-query"
import { severityFloorOf } from "./severity-floor"

// The `/logs` advanced filter: a where clause mapped onto the logs URL params (the traces
// counterpart is page/traces/advanced-filter-sync.ts).

/** The logs URL params a where clause can set. */
export interface LogsClauseFields {
	services?: ReadonlyArray<string> | undefined
	severities?: ReadonlyArray<string> | undefined
	deploymentEnvs?: ReadonlyArray<string> | undefined
	deploymentEnvMatchMode?: "contains" | undefined
	namespaces?: ReadonlyArray<string> | undefined
	namespaceMatchMode?: "contains" | undefined
	excludedServices?: ReadonlyArray<string> | undefined
	excludedSeverities?: ReadonlyArray<string> | undefined
	excludedDeploymentEnvs?: ReadonlyArray<string> | undefined
	excludedNamespaces?: ReadonlyArray<string> | undefined
	minSeverity?: number | undefined
	search?: string | undefined
	traceId?: string | undefined
	attributeFilters?: ReadonlyArray<AttributeFilterEntry> | undefined
	resourceAttributeFilters?: ReadonlyArray<AttributeFilterEntry> | undefined
}

export type LogsSearchLike = LogsClauseFields & { whereClause?: string | undefined }

interface ParsedLogsClause extends AttributeMaps {
	service?: string | undefined
	severity?: string | undefined
	deploymentEnv?: string | undefined
	namespace?: string | undefined
	/** `severity >= "WARN"`: the severity number the clause floors at. */
	minSeverity?: number | undefined
	body?: string | undefined
	traceId?: string | undefined
	deploymentEnvMatchMode?: "contains" | undefined
	namespaceMatchMode?: "contains" | undefined
	excludedServices: string[]
	excludedSeverities: string[]
	excludedDeploymentEnvs: string[]
	excludedNamespaces: string[]
}

const emptyClause = (): ParsedLogsClause => ({
	attributeFilters: [],
	resourceAttributeFilters: [],
	excludedServices: [],
	excludedSeverities: [],
	excludedDeploymentEnvs: [],
	excludedNamespaces: [],
})

// `ListLogsRequest` has a substring mode for these two only.
const CONTAINS_FIELD_KEYS = new Set(["deployment.environment", "service.namespace"])
const EQUALITY_FIELD_KEYS = new Set(["service.name", "severity"])
const ORDERED_OPERATORS: ReadonlySet<string> = new Set([">", ">=", "<", "<="])
/** The instrumentation scope, filtered under the attribute keys OpenTelemetry gives it. */
const SCOPE_ATTRIBUTE_KEYS = {
	"scope.name": "otel.scope.name",
	"scope.version": "otel.scope.version",
} satisfies Record<string, string>
/** The names a log line and its trace go by elsewhere. `attr.message` still means an attribute. */
const FIELD_ALIASES = {
	message: "body",
	search: "body",
	traceid: "trace_id",
	"trace.id": "trace_id",
	spanid: "span_id",
	"span.id": "span_id",
} satisfies Record<string, string>
const SEVERITY_LEVELS = "TRACE, DEBUG, INFO, WARN, ERROR, FATAL"

export function parseLogsWhereClause(whereClause: string | undefined): {
	filters: ParsedLogsClause
	/** One message per clause that was not applied, for the editor to show. */
	warnings: string[]
} {
	const { filters, warnings } = parseFilterClauses(
		whereClause,
		emptyClause,
		(parsed, { clause, key: typedKey, warnings, pushAttribute, unsupported }) => {
			const key = Option.getOrElse(Rec.get<string, string>(FIELD_ALIASES, typedKey), () => typedKey)
			const isNegated = clause.operator === "!="
			const isEquality = clause.operator === "=" || isNegated
			const scopeKey = Rec.get<string, string>(SCOPE_ATTRIBUTE_KEYS, key)
			if (Option.isSome(scopeKey)) {
				// A scope name or version is text: an ordered comparison would read it as a number.
				if (ORDERED_OPERATORS.has(clause.operator)) unsupported("=, !=, contains and exists")
				else pushAttribute(scopeKey.value)
				return parsed
			}
			// `severity >= "WARN"` (or `>`) is a floor on the severity number, not a text match.
			if (key === "severity" && (clause.operator === ">=" || clause.operator === ">"))
				return Option.match(severityFloorOf(clause.value, clause.operator === ">"), {
					onNone: () => {
						warnings.push(
							`severity ${clause.operator} takes a level (${SEVERITY_LEVELS}) or a severity number; ignoring ${clause.value}`,
						)
						return parsed
					},
					// Clauses are ANDed, so of two floors the higher one holds.
					onSome: (floor) => ({
						...parsed,
						minSeverity: Num.ReducerMax.combine(floor, parsed.minSeverity ?? 0),
					}),
				})
			if (key === "severity" && !isEquality) {
				unsupported("=, !=, >= and >")
				return parsed
			}
			if (EQUALITY_FIELD_KEYS.has(key) && !isEquality) {
				unsupported("= and !=")
				return parsed
			}
			if (CONTAINS_FIELD_KEYS.has(key) && !isEquality && clause.operator !== "contains") {
				unsupported("=, != and contains")
				return parsed
			}
			if (key === "body" && clause.operator !== "contains") {
				unsupported("contains")
				return parsed
			}
			if (key === "trace_id" && clause.operator !== "=") {
				unsupported("=")
				return parsed
			}
			if (key === "span_id") {
				warnings.push(`Logs filter by trace_id, not by span; ignoring ${clause.key}`)
				return parsed
			}
			const mode = clause.operator === "contains" ? ("contains" as const) : undefined
			return Match.value(key).pipe(
				Match.when("service.name", () =>
					isNegated
						? { ...parsed, excludedServices: [...parsed.excludedServices, clause.value] }
						: { ...parsed, service: clause.value },
				),
				Match.when("severity", () =>
					isNegated
						? { ...parsed, excludedSeverities: [...parsed.excludedSeverities, clause.value] }
						: { ...parsed, severity: clause.value },
				),
				Match.when("deployment.environment", () =>
					isNegated
						? {
								...parsed,
								excludedDeploymentEnvs: [...parsed.excludedDeploymentEnvs, clause.value],
							}
						: { ...parsed, deploymentEnv: clause.value, deploymentEnvMatchMode: mode },
				),
				Match.when("service.namespace", () =>
					isNegated
						? { ...parsed, excludedNamespaces: [...parsed.excludedNamespaces, clause.value] }
						: { ...parsed, namespace: clause.value, namespaceMatchMode: mode },
				),
				// The list's text search is a substring match on the body; an empty one matches all.
				Match.when("body", () => ({
					...parsed,
					body: clause.value === "" ? undefined : clause.value,
				})),
				Match.when("trace_id", () => {
					const search = parseLogSearch(clause.value)
					if (search?.kind === "trace") return { ...parsed, traceId: search.traceId }
					warnings.push(`${clause.key} takes a whole trace id; ignoring ${clause.value}`)
					return parsed
				}),
				// Any other key is a log attribute (`request.id = "x"` means `attr.request.id`).
				Match.orElse(() => {
					pushAttribute()
					return parsed
				}),
			)
		},
	)
	return { filters, warnings }
}

const nonEmpty = <A>(values: ReadonlyArray<A>) => (values.length > 0 ? values : undefined)

/** The params a clause sets, holding only the keys it actually sets. */
function clauseFields(filters: ParsedLogsClause): LogsClauseFields {
	const fields: LogsClauseFields = {}
	if (filters.service !== undefined) fields.services = [filters.service]
	if (filters.severity !== undefined) fields.severities = [filters.severity]
	if (filters.deploymentEnv !== undefined) {
		fields.deploymentEnvs = [filters.deploymentEnv]
		fields.deploymentEnvMatchMode = filters.deploymentEnvMatchMode
	}
	if (filters.namespace !== undefined) {
		fields.namespaces = [filters.namespace]
		fields.namespaceMatchMode = filters.namespaceMatchMode
	}
	if (filters.minSeverity !== undefined) fields.minSeverity = filters.minSeverity
	if (filters.body !== undefined) fields.search = filters.body
	if (filters.traceId !== undefined) fields.traceId = filters.traceId
	const lists = {
		excludedServices: nonEmpty(filters.excludedServices),
		excludedSeverities: nonEmpty(filters.excludedSeverities),
		excludedDeploymentEnvs: nonEmpty(filters.excludedDeploymentEnvs),
		excludedNamespaces: nonEmpty(filters.excludedNamespaces),
		attributeFilters: nonEmpty(filters.attributeFilters),
		resourceAttributeFilters: nonEmpty(filters.resourceAttributeFilters),
	}
	return Arr.reduce(
		Arr.filter(
			// @effect-diagnostics-next-line preferEffectRecord:off -- a fixed-key struct; Rec.toEntries would need a cast
			Object.entries(lists),
			([, value]) => value !== undefined,
		),
		fields,
		(acc, [key, value]) => ({ ...acc, [key]: value }),
	)
}

/** The params a clause sets (`services`, `attributeFilters`, ...). */
export const clauseParams = (whereClause: string | undefined): ReadonlyArray<string> =>
	whereClause === undefined
		? []
		: // @effect-diagnostics-next-line preferEffectRecord:off -- a fixed-key struct; Rec.keys would need a cast
			Object.keys(clauseFields(parseLogsWhereClause(whereClause).filters))

/** What an empty clause clears. A trace scope goes only with the clause that set it. */
export const CLEARED_CLAUSE_FIELDS = {
	whereClause: undefined,
	services: undefined,
	severities: undefined,
	deploymentEnvs: undefined,
	deploymentEnvMatchMode: undefined,
	namespaces: undefined,
	namespaceMatchMode: undefined,
	excludedServices: undefined,
	excludedSeverities: undefined,
	excludedDeploymentEnvs: undefined,
	excludedNamespaces: undefined,
	minSeverity: undefined,
	search: undefined,
	attributeFilters: undefined,
	resourceAttributeFilters: undefined,
} satisfies { readonly [K in keyof Required<Omit<LogsSearchLike, "traceId">>]: undefined }

/**
 * The clause into the search: params the previous clause set are dropped first, so removing a
 * clause removes its filter; params it never set (sidebar picks) stay. An empty clause clears
 * every param a clause can set, as on /traces.
 */
export function applyLogsWhereClause<S extends LogsSearchLike>(
	search: S,
	whereClause: string,
): S & LogsSearchLike {
	const trimmed = Str.trim(whereClause)
	// Only a clause sets the attribute predicates, so they go with it whatever key an older link used.
	const previous =
		search.whereClause === undefined
			? {}
			: {
					attributeFilters: undefined,
					resourceAttributeFilters: undefined,
					...clauseFields(parseLogsWhereClause(search.whereClause).filters),
				}
	const carried = Arr.reduce(
		// @effect-diagnostics-next-line preferEffectRecord:off -- a fixed-key struct; Rec.keys would need a cast
		Object.keys(previous),
		{ ...search },
		(acc, key) => ({ ...acc, [key]: undefined }),
	)
	if (trimmed === "") return { ...carried, ...CLEARED_CLAUSE_FIELDS }
	return { ...carried, ...clauseFields(parseLogsWhereClause(trimmed).filters), whereClause: trimmed }
}
