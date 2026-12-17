import { Array as Arr, Effect, Order, pipe, Option } from "effect"
import * as CH from "../ch"
import { WarehouseExecutor, type WarehouseExecutorApi } from "./WarehouseExecutor"
import type { ExploreAttributesInput, AttributeKeyResult, AttributeValueResult } from "./types"

const byCountDesc = Order.mapInput(Order.flip(Order.Number), (r: AttributeKeyResult) => r.count)

/**
 * Pipe params that scope metrics discovery to one metric, so keys come from that
 * metric's own data points (any metric type) instead of the org-wide sum rollup.
 * A missing metric type is looked up in the metric catalog (scoped to the
 * service); `undefined` means the named metric was not found, so callers
 * return nothing rather than the unscoped rollup.
 */
const metricScopeParams = Effect.fnUntraced(function* (input: ExploreAttributesInput) {
	if (input.source !== "metrics" || input.metricName === undefined) return {}
	let metricType = input.metricType
	if (metricType === undefined) {
		const executor = yield* WarehouseExecutor
		const catalog = yield* executor.query(
			"list_metrics",
			{
				start_time: input.timeRange.startTime,
				end_time: input.timeRange.endTime,
				search: input.metricName,
				...(input.service && { service: input.service }),
				limit: 500,
			},
			{ profile: "discovery" },
		)
		metricType = Option.getOrUndefined(
			Option.map(
				Arr.findFirst(catalog.data, (row) => row.metricName === input.metricName),
				(row) => row.metricType,
			),
		)
	}
	return metricType === undefined ? undefined : { metric_name: input.metricName, metric_type: metricType }
})

/**
 * The signal whose own resource scope answers: a log's, or a metric's when neither a metric nor a
 * service is named. The rollup holds no service, so a metrics read that names one keeps its pipe,
 * which filters on it; a named metric reads its raw table. Trace resources keep their pipe too.
 */
const signalResourceScope = (input: ExploreAttributesInput): "logs" | "metrics" | undefined => {
	if (input.scope !== "resource") return undefined
	if (input.source === "logs") return "logs"
	if (input.source !== "metrics") return undefined
	return input.metricName === undefined && input.service === undefined ? "metrics" : undefined
}

/** The window as compile params for the hourly attribute rollups, which hold no service. */
const rollupParams = (executor: WarehouseExecutorApi, input: ExploreAttributesInput) => ({
	orgId: executor.orgId,
	startTime: input.timeRange.startTime,
	endTime: input.timeRange.endTime,
})

export const exploreAttributeKeys = Effect.fn("Observability.exploreAttributeKeys")(function* (
	input: ExploreAttributesInput,
) {
	const executor = yield* WarehouseExecutor

	const resourceOf = signalResourceScope(input)
	if (resourceOf !== undefined) {
		yield* Effect.annotateCurrentSpan({
			"query.source": resourceOf,
			"maple.query.attribute_scope": "resource",
		})
		const rows = yield* executor.compiledQuery(
			CH.compile(
				CH.resourceAttributeKeysQuery({ signal: resourceOf, limit: input.limit ?? 50 }),
				rollupParams(executor, input),
			),
			{ profile: "discovery" },
		)
		return Arr.map(rows, (d): AttributeKeyResult => ({ key: d.attributeKey, count: d.usageCount }))
	}

	if (input.source === "logs") {
		yield* Effect.annotateCurrentSpan({ "query.source": "logs", "maple.query.attribute_scope": "log" })
		const rows = yield* executor.compiledQuery(
			CH.compile(
				CH.attributeKeysQuery({ scope: "log", limit: input.limit ?? 50 }),
				rollupParams(executor, input),
			),
			{ profile: "discovery" },
		)
		return Arr.map(rows, (d): AttributeKeyResult => ({ key: d.attributeKey, count: d.usageCount }))
	}

	const pipeName =
		input.source === "traces"
			? input.scope === "resource"
				? ("resource_attribute_keys" as const)
				: ("span_attribute_keys" as const)
			: input.source === "metrics"
				? ("metric_attribute_keys" as const)
				: ("services_facets" as const)

	yield* Effect.annotateCurrentSpan({
		"query.source": input.source,
		"maple.query.attribute_scope": input.scope ?? "span",
		"maple.query.service": input.service ?? "all",
		"query.pipe": pipeName,
	})

	if (pipeName === "services_facets") {
		// One row per (facetType, name) across environments, namespaces, commit
		// SHAs and services, each capped by the pipe rather than by `limit`. The
		// facet type prefixes the key (as the MCP tool spells it) so a bare
		// "development" cannot pass for a service.
		const result = yield* executor.query(
			pipeName,
			{
				start_time: input.timeRange.startTime,
				end_time: input.timeRange.endTime,
			},
			{ profile: "discovery" },
		)
		return pipe(
			result.data,
			Arr.map((d): AttributeKeyResult => ({
				key: `${d.facetType}:${d.name}`,
				count: d.count,
				facetType: d.facetType,
			})),
			Arr.sort(byCountDesc),
			Arr.take(input.limit ?? 50),
		)
	}

	const metricScope = yield* metricScopeParams(input)
	if (metricScope === undefined) return []
	const result = yield* executor.query(
		pipeName,
		{
			start_time: input.timeRange.startTime,
			end_time: input.timeRange.endTime,
			...(input.service && { service_name: input.service }),
			...metricScope,
			limit: input.limit ?? 50,
		},
		{ profile: "discovery" },
	)

	return pipe(
		result.data,
		Arr.map((d): AttributeKeyResult => ({ key: d.attributeKey, count: d.usageCount })),
	)
})

export const exploreAttributeValues = Effect.fn("Observability.exploreAttributeValues")(function* (
	input: ExploreAttributesInput & { key: string },
) {
	const executor = yield* WarehouseExecutor

	const resourceOf = signalResourceScope(input)
	if (resourceOf !== undefined || input.source === "logs") {
		const values = { attributeKey: input.key, limit: input.limit ?? 50 }
		yield* Effect.annotateCurrentSpan({
			"query.source": input.source,
			"maple.query.attribute_scope": resourceOf === undefined ? "log" : "resource",
			"maple.query.attribute_key": input.key,
		})
		const rows = yield* executor.compiledQuery(
			CH.compile(
				resourceOf === undefined
					? CH.logAttributeValuesQuery(values)
					: CH.resourceAttributeValuesQuery({ ...values, signal: resourceOf }),
				rollupParams(executor, input),
			),
			{ profile: "discovery" },
		)
		return Arr.map(rows, (d): AttributeValueResult => ({ value: d.attributeValue, count: d.usageCount }))
	}

	const pipeName =
		input.source === "metrics"
			? ("metric_attribute_values" as const)
			: input.scope === "resource"
				? ("resource_attribute_values" as const)
				: ("span_attribute_values" as const)

	yield* Effect.annotateCurrentSpan({
		"query.source": input.source,
		"maple.query.attribute_scope": input.scope ?? "span",
		"maple.query.attribute_key": input.key,
		"maple.query.service": input.service ?? "all",
		"query.pipe": pipeName,
	})

	const metricScope = yield* metricScopeParams(input)
	if (metricScope === undefined) return []
	const result = yield* executor.query(
		pipeName,
		{
			attribute_key: input.key,
			start_time: input.timeRange.startTime,
			end_time: input.timeRange.endTime,
			...(input.service && { service_name: input.service }),
			...metricScope,
			limit: input.limit ?? 50,
		},
		{ profile: "discovery" },
	)

	yield* Effect.annotateCurrentSpan("result.rowCount", result.data.length)

	return pipe(
		result.data,
		Arr.map((d): AttributeValueResult => ({ value: d.attributeValue, count: d.usageCount })),
	)
})
