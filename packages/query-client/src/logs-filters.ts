import type { LogsFilters } from "@maple/domain/query-engine"

/** A logs filter as the `CH.logs*Query` options take it: the one mapping the API and Maple Local share. */
export const logsQueryOptions = (filters: LogsFilters | undefined) => {
	const deploymentEnv = filters?.deploymentEnvMatchMode
	const serviceNamespace = filters?.namespaceMatchMode
	const matchModes =
		deploymentEnv === undefined && serviceNamespace === undefined
			? undefined
			: { deploymentEnv, serviceNamespace }

	return {
		serviceName: filters?.serviceName,
		severity: filters?.severity,
		serviceNames: filters?.serviceNames,
		severities: filters?.severities,
		minSeverity: filters?.minSeverity,
		traceId: filters?.traceId,
		spanId: filters?.spanId,
		search: filters?.search,
		eventNames: filters?.eventNames,
		environments: filters?.environments,
		namespaces: filters?.namespaces,
		matchModes,
		attributeFilters: filters?.attributeFilters,
		resourceAttributeFilters: filters?.resourceAttributeFilters,
		excludedServiceNames: filters?.excludedServiceNames,
		excludedSeverities: filters?.excludedSeverities,
		excludedEnvironments: filters?.excludedEnvironments,
		excludedNamespaces: filters?.excludedNamespaces,
	}
}
