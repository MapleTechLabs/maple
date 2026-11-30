import { severitySpellings } from "@maple/query-engine"
import * as LogsExplorer from "@maple/views/logs/explorer"
import { Array as Arr, Option, Record as Rec, Schema } from "effect"
import type { ParamUpdates } from "../contract"

// The logs explorer's `LogsQuery` in the hash: list params repeat their key (`services=a&services=b`),
// the advanced filter's predicates are JSON. Links from before the shared explorer used `service`,
// `severity` and `q`; they still open on the same filters.

type ListKey = {
	[K in keyof LogsExplorer.LogsQuery]-?: NonNullable<
		LogsExplorer.LogsQuery[K]
	> extends ReadonlyArray<string>
		? K
		: never
}[keyof LogsExplorer.LogsQuery]

const LIST_KEYS: ReadonlyArray<ListKey> = [
	"services",
	"severities",
	"deploymentEnvs",
	"namespaces",
	"excludedServices",
	"excludedSeverities",
	"excludedDeploymentEnvs",
	"excludedNamespaces",
	"attrs",
	"columns",
]

const LEGACY_KEYS = ["service", "severity", "q"] as const

const AttributeFilters = Schema.fromJsonString(LogsExplorer.LogsQuery.fields.attributeFilters)
const decodeAttributeFilters = Schema.decodeUnknownOption(AttributeFilters)
const encodeAttributeFilters = Schema.encodeSync(AttributeFilters)

const listOrUndefined = (values: ReadonlyArray<string>) => {
	const kept = Arr.filter(values, (value) => value !== "")
	return kept.length > 0 ? Arr.dedupe(kept) : undefined
}

const listOf = (query: URLSearchParams, key: string, legacy?: string) =>
	listOrUndefined([...query.getAll(key), ...(legacy === undefined ? [] : query.getAll(legacy))])

const scalarOf = (query: URLSearchParams, key: string) => query.get(key) || undefined

export const logsQueryOf = (query: URLSearchParams): LogsExplorer.LogsQuery => ({
	...Rec.fromEntries(Arr.map(LIST_KEYS, (key) => [key, listOf(query, key)] as const)),
	services: listOf(query, "services", "service"),
	// The old scalar `severity` matched every spelling of its level, as the warehouse's scalar filter does.
	severities: listOrUndefined([
		...(query.getAll("severities") ?? []),
		...Arr.flatMap(query.getAll("severity"), severitySpellings),
	]),
	search: scalarOf(query, "search") ?? scalarOf(query, "q"),
	traceId: scalarOf(query, "traceId"),
	whereClause: scalarOf(query, "whereClause"),
	deploymentEnvMatchMode: query.get("deploymentEnvMatchMode") === "contains" ? "contains" : undefined,
	namespaceMatchMode: query.get("namespaceMatchMode") === "contains" ? "contains" : undefined,
	attributeFilters: Option.getOrUndefined(decodeAttributeFilters(query.get("attributeFilters"))),
	resourceAttributeFilters: Option.getOrUndefined(
		decodeAttributeFilters(query.get("resourceAttributeFilters")),
	),
	mode: query.get("mode") === "patterns" ? "patterns" : undefined,
})

const jsonParam = (value: LogsExplorer.LogsQuery["attributeFilters"]) =>
	value === undefined || value.length === 0 ? null : encodeAttributeFilters(value)

/** Every explorer param set from `query` (absent ones removed), and the legacy spellings dropped. */
export const paramsOf = (query: LogsExplorer.LogsQuery): ParamUpdates => ({
	...Rec.fromEntries(Arr.map(LIST_KEYS, (key) => [key, query[key] ?? null] as const)),
	...Rec.fromEntries(Arr.map(LEGACY_KEYS, (key) => [key, null] as const)),
	search: query.search ?? null,
	traceId: query.traceId ?? null,
	whereClause: query.whereClause ?? null,
	deploymentEnvMatchMode: query.deploymentEnvMatchMode ?? null,
	namespaceMatchMode: query.namespaceMatchMode ?? null,
	attributeFilters: jsonParam(query.attributeFilters),
	resourceAttributeFilters: jsonParam(query.resourceAttributeFilters),
	mode: query.mode === "patterns" ? "patterns" : null,
})
