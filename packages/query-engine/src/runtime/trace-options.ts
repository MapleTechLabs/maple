import type {
	AttributeFilter,
	QuerySpec,
	TracesFilters,
	TracesNumericAggregation,
} from "@maple/domain/query-engine"
import { Array as Arr, Option } from "effect"
import type * as CH from "../ch"

const tracesMetricFieldMap = {
	count: "count",
	avg_duration: "avgDuration",
	p50_duration: "p50Duration",
	p95_duration: "p95Duration",
	p99_duration: "p99Duration",
	error_rate: "errorRate",
	apdex: "apdexScore",
} as const

export const tracesAggregateValueForMetric = (
	metric: Extract<QuerySpec, { source: "traces"; metric: string }>["metric"],
	row: {
		readonly count: number
		readonly avgDuration: number
		readonly p50Duration: number
		readonly p95Duration: number
		readonly p99Duration: number
		readonly errorRate: number
		readonly apdexScore: number
	},
): number => Number(row[tracesMetricFieldMap[metric]])

const normalizeTracesMatchModes = (matchModes: TracesFilters["matchModes"]) =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(matchModes), (matchModes) => ({
			...Option.match(Option.fromUndefinedOr(matchModes.serviceName), {
				onNone: () => undefined,
				onSome: (serviceName) => ({ serviceName }),
			}),
			...Option.match(Option.fromUndefinedOr(matchModes.spanName), {
				onNone: () => undefined,
				onSome: (spanName) => ({ spanName }),
			}),
			...Option.match(Option.fromUndefinedOr(matchModes.deploymentEnv), {
				onNone: () => undefined,
				onSome: (deploymentEnv) => ({ deploymentEnv }),
			}),
			...Option.match(Option.fromUndefinedOr(matchModes.serviceNamespace), {
				onNone: () => undefined,
				onSome: (serviceNamespace) => ({ serviceNamespace }),
			}),
		})),
	)

export function extractTracesOpts(filters: TracesFilters | undefined) {
	return {
		serviceName: filters?.serviceName,
		spanName: filters?.spanName,
		serviceNames: filters?.serviceNames,
		spanNames: filters?.spanNames,
		statusCode: filters?.statusCode,
		rootOnly: filters?.rootSpansOnly,
		errorsOnly: filters?.errorsOnly,
		environments: filters?.environments,
		namespaces: filters?.namespaces,
		commitShas: filters?.commitShas,
		minDurationMs: filters?.minDurationMs,
		maxDurationMs: filters?.maxDurationMs,
		matchModes: normalizeTracesMatchModes(filters?.matchModes),
		attributeFilters: filters?.attributeFilters,
		resourceAttributeFilters: filters?.resourceAttributeFilters,
		groupByAttributeKeys: filters?.groupByAttributeKeys,
		groupByResourceAttributeKey: filters?.groupByResourceAttributeKey,
		excludedServiceNames: filters?.excludedServiceNames,
		excludedSpanNames: filters?.excludedSpanNames,
		excludedEnvironments: filters?.excludedEnvironments,
		excludedNamespaces: filters?.excludedNamespaces,
		excludedCommitShas: filters?.excludedCommitShas,
		numericAggregation: filters?.numericAggregation,
	}
}

/** The row column a traces chart plots: the numeric-attribute value when one is set. */
export const tracesChartField = (
	metric: keyof typeof tracesMetricFieldMap,
	numericAggregation: TracesNumericAggregation | undefined,
) => (numericAggregation === undefined ? tracesMetricFieldMap[metric] : "value")

/**
 * Map TracesFilters to the flat opts format expected by tracesFacetsQuery / tracesDurationStatsQuery.
 * TracesFilters stores http filters as attributeFilters entries; facets opts want them as top-level fields.
 */
export function extractTracesFacetsOpts(filters: TracesFilters | undefined): CH.TracesFacetsOpts {
	// Facet opts take single equals or contains filters; an `(a OR b)` group or a `has` has no such
	// shape, so facet counts ignore it rather than read it as a filter it is not.
	const facetCanExpress = (f: AttributeFilter) =>
		(f.or === undefined || f.or.length === 0) && f.mode !== "has"
	const attrFilters = Arr.filter(filters?.attributeFilters ?? [], facetCanExpress)
	const resFilters = Arr.filter(filters?.resourceAttributeFilters ?? [], facetCanExpress)

	// Positive http filters arrive either as a single `equals` or, when the user
	// ticks several facet values, as one `in` carrying the whole set. Negated
	// entries are exclusions and must not be read as inclusions here.
	const isPositiveHttp = (f: (typeof attrFilters)[number], key: string) => f.key === key && !f.negated
	const httpMethodFilter = Option.getOrUndefined(
		Arr.findFirst(attrFilters, (f) => isPositiveHttp(f, "http.method")),
	)
	const httpStatusFilter = Option.getOrUndefined(
		Arr.findFirst(attrFilters, (f) => isPositiveHttp(f, "http.status_code")),
	)
	// The single custom slot is one positive equals or contains. A set or an exclusion read
	// through it became `= ''` or its own opposite, so the counts leave those out instead.
	const fitsCustomSlot = (f: AttributeFilter) =>
		f.negated !== true && (f.mode === "equals" || f.mode === "contains")
	const customAttr = Option.getOrUndefined(
		Arr.findFirst(
			attrFilters,
			(f) => f.key !== "http.method" && f.key !== "http.status_code" && fitsCustomSlot(f),
		),
	)
	const customRes = Option.getOrUndefined(Arr.findFirst(resFilters, fitsCustomSlot))

	return {
		serviceName: filters?.serviceName,
		spanName: filters?.spanName,
		serviceNames: filters?.serviceNames,
		spanNames: filters?.spanNames,
		hasError: filters?.errorsOnly,
		minDurationMs: filters?.minDurationMs,
		maxDurationMs: filters?.maxDurationMs,
		httpMethod: httpMethodFilter?.mode === "in" ? undefined : httpMethodFilter?.value,
		httpStatusCode: httpStatusFilter?.mode === "in" ? undefined : httpStatusFilter?.value,
		httpMethods: httpMethodFilter?.mode === "in" ? httpMethodFilter.values : undefined,
		httpStatusCodes: httpStatusFilter?.mode === "in" ? httpStatusFilter.values : undefined,
		deploymentEnvs: filters?.environments,
		namespaces: filters?.namespaces,
		matchModes: filters?.matchModes,
		attributeFilterKey: customAttr?.key,
		attributeFilterValue: customAttr?.value,
		attributeFilterValueMatchMode: customAttr?.mode === "contains" ? "contains" : undefined,
		resourceFilterKey: customRes?.key,
		resourceFilterValue: customRes?.value,
		resourceFilterValueMatchMode: customRes?.mode === "contains" ? "contains" : undefined,
	}
}

export function extractTracesDurationStatsOpts(
	filters: TracesFilters | undefined,
): CH.TracesDurationStatsOpts {
	const facetsOpts = extractTracesFacetsOpts(filters)
	return {
		serviceName: facetsOpts.serviceName,
		spanName: facetsOpts.spanName,
		serviceNames: facetsOpts.serviceNames,
		spanNames: facetsOpts.spanNames,
		hasError: facetsOpts.hasError,
		minDurationMs: facetsOpts.minDurationMs,
		maxDurationMs: facetsOpts.maxDurationMs,
		httpMethod: facetsOpts.httpMethod,
		httpStatusCode: facetsOpts.httpStatusCode,
		httpMethods: facetsOpts.httpMethods,
		httpStatusCodes: facetsOpts.httpStatusCodes,
		deploymentEnvs: facetsOpts.deploymentEnvs,
		namespaces: facetsOpts.namespaces,
		matchModes: facetsOpts.matchModes,
	}
}
