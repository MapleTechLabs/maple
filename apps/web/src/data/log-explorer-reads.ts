import type { LogsFilterInput } from "@maple/views/logs/log-source"
import type { CustomChartTimeSeriesInput } from "@maple/web-data/warehouse/custom-charts"
import type { GetLogsFacetsInput, ListLogsInput } from "@maple/web-data/warehouse/logs"

// The logs explorer's filters as the API's requests spell them. The facets endpoint takes fewer
// fields than the list: what it cannot express is left out, as the page always did.

export const listLogsInput = (filters: LogsFilterInput): ListLogsInput => ({
	service: filters.serviceName,
	severity: filters.severity,
	services: filters.serviceNames,
	severities: filters.severities,
	deploymentEnvs: filters.environments,
	deploymentEnvMatchMode: filters.deploymentEnvMatchMode,
	namespaces: filters.namespaces,
	namespaceMatchMode: filters.namespaceMatchMode,
	excludedServices: filters.excludedServiceNames,
	excludedSeverities: filters.excludedSeverities,
	excludedDeploymentEnvs: filters.excludedEnvironments,
	excludedNamespaces: filters.excludedNamespaces,
	minSeverity: filters.minSeverity,
	search: filters.search,
	eventNames: filters.eventNames,
	traceId: filters.traceId,
	spanId: filters.spanId,
	attributeFilters: filters.attributeFilters,
	resourceAttributeFilters: filters.resourceAttributeFilters,
})

export const logsFacetsInput = (filters: LogsFilterInput): GetLogsFacetsInput => ({
	service: filters.serviceName,
	severity: filters.severity,
	namespaces: filters.namespaces,
	namespaceMatchMode: filters.namespaceMatchMode,
	deploymentEnvMatchMode: filters.deploymentEnvMatchMode,
	attributeFilters: filters.attributeFilters,
	resourceAttributeFilters: filters.resourceAttributeFilters,
})

/** The histogram's filters: every one the explorer sets, so its bars count what the stream lists. */
export const logVolumeFilters = (filters: LogsFilterInput): CustomChartTimeSeriesInput["filters"] => ({
	serviceNames: filters.serviceNames,
	severities: filters.severities,
	minSeverity: filters.minSeverity,
	search: filters.search,
	eventNames: filters.eventNames,
	environments: filters.environments,
	deploymentEnvMatchMode: filters.deploymentEnvMatchMode,
	namespaces: filters.namespaces,
	namespaceMatchMode: filters.namespaceMatchMode,
	excludedServiceNames: filters.excludedServiceNames,
	excludedSeverities: filters.excludedSeverities,
	excludedEnvironments: filters.excludedEnvironments,
	excludedNamespaces: filters.excludedNamespaces,
	traceId: filters.traceId,
	attributeFilters: filters.attributeFilters,
	resourceAttributeFilters: filters.resourceAttributeFilters,
})
