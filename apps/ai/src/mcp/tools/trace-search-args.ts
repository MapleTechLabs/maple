import type { McpToolOutputs } from "@maple/domain/mcp-outputs"

type TraceSearch = (typeof McpToolOutputs)["search_traces"]["Type"]

export const MAX_TRACE_SEARCH_OFFSET = 10_000
export const TRACE_PAGE_LIMIT_NOTICE = "Paging limit reached. Narrow the time range to see more results."

export function traceEnvironmentArgs(environments: readonly string[] = []) {
	if (environments.length > 1) return { environments }
	return { environment: environments[0] }
}

const filterListArg = (filters: ReadonlyArray<unknown> | undefined) =>
	filters === undefined || filters.length === 0 ? undefined : JSON.stringify(filters)

// Shared by the text renderer and the embedded browser view. Replay the resolved
// window and filters, including the match mode chosen after an exact name miss.
export function traceSearchArgs(output: TraceSearch, offset: number, end = output.timeRange.end) {
	const { filters } = output
	return {
		start_time: output.timeRange.start,
		end_time: end,
		service: filters.service,
		environment: filters.environment,
		environments: filters.environments,
		has_error: filters.hasError,
		min_duration_ms: filters.minDurationMs,
		max_duration_ms: filters.maxDurationMs,
		http_method: filters.httpMethod,
		span_name: filters.spanName,
		span_name_match: filters.spanNameMatch,
		trace_id: filters.traceId,
		attribute_key: filters.attributeKey,
		attribute_value: filters.attributeValue,
		span_kind: filters.spanKind?.toLowerCase(),
		status_code: filters.statusCode?.toLowerCase(),
		status_message: filters.statusMessage,
		attribute_filters: filterListArg(filters.attributeFilters),
		any_span_filters: filterListArg(filters.anySpanFilters),
		span_level: output.spanLevel && filters.spanName === undefined ? true : undefined,
		root_only: filters.rootOnly ? true : undefined,
		min_span_count: filters.minSpanCount,
		max_span_count: filters.maxSpanCount,
		root: filters.root,
		sort: filters.sort,
		limit: output.pagination?.limit,
		offset,
	}
}
