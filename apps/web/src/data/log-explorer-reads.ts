import type { LogsFilterInput } from "@maple/views/logs/log-source"
import type { CustomChartTimeSeriesInput } from "@maple/web-data/warehouse/custom-charts"
import type { GetLogsFacetsInput, ListLogsInput } from "@maple/web-data/warehouse/logs"

// The logs explorer's filters as the API's requests spell them. The facets and volume endpoints
// take fewer fields than the list: what they cannot express is left out, as the page always did.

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

/** The chart filters carry no body search: the histogram counts the facet-filtered set. */
export const logVolumeFilters = (filters: LogsFilterInput): CustomChartTimeSeriesInput["filters"] => ({
	serviceNames: filters.serviceNames,
	severities: filters.severities,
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
