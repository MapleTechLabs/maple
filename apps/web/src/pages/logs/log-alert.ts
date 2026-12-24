import { formatFiltersAsWhereClause } from "@maple/query-client/query-builder"
import type { LogsQueryDraftSchema } from "@maple/query-model"
import { EVENT_NAME_ATTRIBUTE } from "@maple/views/logs/log-fidelity"
import { hasActiveFilters, listFiltersOf, type LogsQuery } from "@maple/views/logs/explorer/query"
import { Array as Arr, Option } from "effect"
import { AppRoute, hrefOf } from "../../route"
import { encodeChartParam } from "../alerts/model/shared/chart-param"

type Mode = "equals" | "contains"
type AttributeMatch = Readonly<{ key: string; value: string; mode: Mode }>

/** One filter that any of `values` meets, as the where clause's OR group. */
const anyOf = (key: string, values: ReadonlyArray<string> = [], mode: Mode = "equals") => {
	const [first, ...or] = Arr.map(values, (value): AttributeMatch => ({ key, value, mode }))
	return first === undefined ? [] : [{ ...first, ...(or.length > 0 ? { or } : undefined) }]
}

const noneOf = (key: string, values: ReadonlyArray<string> = []) =>
	Arr.map(values, (value) => ({ key, value, mode: "equals" as const, negated: true }))

const ENVIRONMENT = "deployment.environment"
const NAMESPACE = "service.namespace"

/**
 * The stream's filters as a rule's where clause. A rule filters on one severity and has no floor:
 * those are written the way a person would, and the rule editor says which part it left out. The
 * severity is the level picked, not the spellings the list reads it as: a rule holds just one.
 */
export const logAlertClause = (query: LogsQuery, pinnedNamespace: string | null): string => {
	const filters = listFiltersOf(query, pinnedNamespace)
	const services = filters.serviceNames ?? []
	const severities = query.severities ?? []
	const clause = formatFiltersAsWhereClause({
		source: "logs",
		filters: {
			serviceName: services.length === 1 ? services[0] : undefined,
			severity: severities.length === 1 ? severities[0] : undefined,
			search: filters.search,
			excludedServiceNames: filters.excludedServiceNames,
			excludedSeverities: filters.excludedSeverities,
			attributeFilters: [
				...anyOf(EVENT_NAME_ATTRIBUTE, filters.eventNames),
				...(filters.attributeFilters ?? []),
			],
			resourceAttributeFilters: [
				...(services.length > 1 ? anyOf("service.name", services) : []),
				...anyOf(
					ENVIRONMENT,
					filters.environments,
					filters.deploymentEnvMatchMode === undefined ? "equals" : "contains",
				),
				...anyOf(
					NAMESPACE,
					filters.namespaces,
					filters.namespaceMatchMode === undefined ? "equals" : "contains",
				),
				...noneOf(ENVIRONMENT, filters.excludedEnvironments),
				...noneOf(NAMESPACE, filters.excludedNamespaces),
				...(filters.resourceAttributeFilters ?? []),
			],
		},
	})
	return Arr.join(
		Arr.filter(
			[
				clause,
				severities.length > 1
					? `(${Arr.join(
							Arr.map(severities, (severity) => `severity = "${severity}"`),
							" OR ",
						)})`
					: "",
				filters.minSeverity === undefined ? "" : `min_severity = ${filters.minSeverity}`,
			],
			(part) => part !== "",
		),
		" AND ",
	)
}

const titleOf = (query: LogsQuery): string => {
	const [service] = query.services ?? []
	const [severity] = query.severities ?? []
	const logs = severity !== undefined && query.severities?.length === 1 ? `${severity} logs` : "Logs"
	return service !== undefined && query.services?.length === 1
		? `${logs} from ${service}`
		: `${logs} matching a search`
}

/** `/alerts/new` counting the logs the page shows; none for an unfiltered stream or a single trace's logs. */
export const logAlertHref = (query: LogsQuery, pinnedNamespace: string | null): Option.Option<string> => {
	if (!hasActiveFilters(query) || query.traceId !== undefined) return Option.none()
	const draft: typeof LogsQueryDraftSchema.Type = {
		id: "logs",
		name: "A",
		dataSource: "logs",
		aggregation: "count",
		whereClause: logAlertClause(query, pinnedNamespace),
		groupBy: [],
	}
	return Option.map(
		Option.fromUndefinedOr(
			encodeChartParam("logs", {
				id: "logs",
				visualization: "chart",
				dataSource: { kind: "query", resultShape: "timeseries", queries: [draft] },
				display: { title: titleOf(query) },
			}),
		),
		(chart) => hrefOf(AppRoute.AlertsCreate({ search: { chart } })),
	)
}
