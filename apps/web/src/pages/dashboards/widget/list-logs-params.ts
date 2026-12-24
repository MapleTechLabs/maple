import {
	type AttributeMaps,
	parseFilterClauses,
	toQueryAttributeFilter,
} from "@maple/views/lib/where-clause-filters"
import type { ListLogsInput } from "@maple/web-data/warehouse/logs"
import { Array as Arr, Struct } from "effect"

// A logs list widget's where clause as `list_logs` filters, unsupported clauses reported as
// warnings.

type IncludeKey = "service" | "severity" | "deploymentEnv" | "namespace"
type ExcludeKey = "excludedServices" | "excludedSeverities" | "excludedDeploymentEnvs" | "excludedNamespaces"
type MatchModeKey = "deploymentEnvMatchMode" | "namespaceMatchMode"

interface ListLogsField {
	readonly include: IncludeKey
	readonly exclude: ExcludeKey
	readonly matchMode?: MatchModeKey
}

const LIST_LOGS_FIELDS = new Map<string, ListLogsField>([
	["service.name", { include: "service", exclude: "excludedServices" }],
	["severity", { include: "severity", exclude: "excludedSeverities" }],
	[
		"deployment.environment",
		{ include: "deploymentEnv", exclude: "excludedDeploymentEnvs", matchMode: "deploymentEnvMatchMode" },
	],
	[
		"service.namespace",
		{ include: "namespace", exclude: "excludedNamespaces", matchMode: "namespaceMatchMode" },
	],
])

type ParsedList = Omit<ListLogsInput, keyof AttributeMaps> & AttributeMaps

export const buildListLogsParams = (
	whereClause: string,
	limit: number,
): { params: ListLogsInput; warnings: ReadonlyArray<string> } => {
	const { filters, warnings } = parseFilterClauses<ParsedList>(
		whereClause,
		() => ({ attributeFilters: [], resourceAttributeFilters: [] }),
		(parsed, { clause, key, warnings }) => {
			const typedKey = clause.rawKey ?? clause.key
			const warn = (warning: string): ParsedList => {
				warnings.push(warning)
				return parsed
			}
			if (key === "search" || key === "body" || key === "message") {
				if (clause.operator !== "=" && clause.operator !== "contains")
					return warn(
						`Logs list filter ${typedKey} supports only = and contains; ignoring ${clause.operator}`,
					)
				// Same rule as the query builder: the first body clause wins.
				if (parsed.search !== undefined)
					return warn(
						`Only one body filter supported; ignoring ${typedKey} ${clause.operator} ${clause.value}`,
					)
				return { ...parsed, search: clause.value }
			}
			const field = LIST_LOGS_FIELDS.get(key)
			if (field === undefined) return warn(`Unsupported logs list filter ignored: ${typedKey}`)
			const mode = field.matchMode
			if (clause.operator === "=" || (clause.operator === "contains" && mode !== undefined))
				return {
					...(mode === undefined ? parsed : Struct.omit(parsed, [mode])),
					...(mode !== undefined && clause.operator === "contains"
						? { [mode]: "contains" }
						: undefined),
					[field.include]: clause.value,
				}
			if (clause.operator === "!=")
				return { ...parsed, [field.exclude]: [...(parsed[field.exclude] ?? []), clause.value] }
			const supported = mode !== undefined ? "=, != and contains" : "= and !="
			return warn(
				`Logs list filter ${typedKey} supports only ${supported}; ignoring ${clause.operator}`,
			)
		},
	)
	const { attributeFilters, resourceAttributeFilters, ...named } = filters
	return {
		params: {
			limit,
			...named,
			...(attributeFilters.length > 0
				? { attributeFilters: Arr.map(attributeFilters, toQueryAttributeFilter) }
				: undefined),
			...(resourceAttributeFilters.length > 0
				? { resourceAttributeFilters: Arr.map(resourceAttributeFilters, toQueryAttributeFilter) }
				: undefined),
		},
		warnings,
	}
}
