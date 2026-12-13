import {
	QueryEngineExecuteResponse,
	type AttributeKeysQuery,
	type AttributeValuesQuery,
} from "@maple/domain/query-engine"
import { Array as Arr, Effect, Match } from "effect"
import * as CH from "../ch"
import type { QueryContext, QueryTenant } from "./ports"
import { executeCHQuery } from "./warehouse"

/** Map query engine source/scope to the MV's AttributeScope value. */
function resolveAttributeScope(
	source: "traces" | "logs" | "metrics" | "product_events",
	// `user` / `group` are product_events scopes, answered before this is reached.
	scope?: "span" | "resource" | "user" | "group",
): string {
	if (source === "metrics") return "metric"
	if (source === "product_events") return "event"
	if (source === "logs") return scope === "resource" ? "resource" : "log"
	return scope === "resource" ? "resource" : "span"
}

export const executeAttributeKeys = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request }: QueryContext<T>,
	query: AttributeKeysQuery,
) {
	if (query.source === "product_events" && (query.scope === "user" || query.scope === "group")) {
		const rows = yield* executeCHQuery(
			warehouse,
			tenant,
			CH.personPropertyKeysQuery({ kind: query.scope, limit: query.limit }),
			{ orgId: tenant.orgId },
			`attributeKeys:${query.scope}`,
			"discovery",
		)
		return new QueryEngineExecuteResponse({
			result: {
				kind: "attributeKeys",
				source: "product_events",
				data: Arr.map(rows, (row) => ({ key: row.key, count: row.ids })),
			},
		})
	}

	if (query.source === "product_events") {
		const rows = yield* executeCHQuery(
			warehouse,
			tenant,
			CH.productEventAttributeKeysQuery({ limit: query.limit }),
			{ orgId: tenant.orgId, startTime: request.startTime, endTime: request.endTime },
			"attributeKeys:event",
			"discovery",
		)
		return new QueryEngineExecuteResponse({
			result: {
				kind: "attributeKeys",
				source: "product_events",
				data: Arr.map(rows, (row) => ({ key: row.attributeKey, count: row.usageCount })),
			},
		})
	}

	const scope = resolveAttributeScope(query.source, query.scope)
	// Per-metric scoping reads the raw metric table (the hourly rollup has no
	// MetricName column). Requires both metricName and metricType; otherwise
	// fall back to the org-wide rollup.
	const metricScoped =
		query.source === "metrics" && query.metricName && query.metricType
			? { metricName: query.metricName, metricType: query.metricType }
			: undefined
	const rows = yield* executeCHQuery(
		warehouse,
		tenant,
		metricScoped
			? CH.metricScopedAttributeKeysQuery({
					metricType: metricScoped.metricType,
					scope: query.scope === "resource" ? "resource" : "metric",
					limit: query.limit,
				})
			: CH.attributeKeysQuery({
					scope,
					limit: query.limit,
				}),
		{
			orgId: tenant.orgId,
			startTime: request.startTime,
			endTime: request.endTime,
			...(metricScoped ? { metricName: metricScoped.metricName } : undefined),
		},
		metricScoped ? "attributeKeys:metric" : "attributeKeys",
		"discovery",
	)

	return new QueryEngineExecuteResponse({
		result: {
			kind: "attributeKeys",
			source: query.source,
			data: Arr.map(rows, (row) => ({
				key: row.attributeKey,
				count: row.usageCount,
			})),
		},
	})
})

export const executeAttributeValues = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request }: QueryContext<T>,
	query: AttributeValuesQuery,
) {
	if (query.source === "product_events" && (query.scope === "user" || query.scope === "group")) {
		const rows = yield* executeCHQuery(
			warehouse,
			tenant,
			CH.personPropertyValuesQuery({
				kind: query.scope,
				key: query.attributeKey,
				limit: query.limit,
			}),
			{ orgId: tenant.orgId },
			`attributeValues:${query.scope}`,
			"discovery",
		)
		return new QueryEngineExecuteResponse({
			result: {
				kind: "attributeValues",
				source: "product_events",
				data: Arr.map(rows, (row) => ({ value: row.value, count: row.ids })),
			},
		})
	}

	if (query.source === "product_events") {
		const rows = yield* executeCHQuery(
			warehouse,
			tenant,
			CH.productEventAttributeValuesQuery({
				attributeKey: query.attributeKey,
				limit: query.limit,
			}),
			{ orgId: tenant.orgId, startTime: request.startTime, endTime: request.endTime },
			"attributeValues:event",
			"discovery",
		)
		return new QueryEngineExecuteResponse({
			result: {
				kind: "attributeValues",
				source: "product_events",
				data: Arr.map(rows, (row) => ({ value: row.attributeValue, count: row.usageCount })),
			},
		})
	}

	// Per-metric scoping reads the raw metric table (see attributeKeys above).
	const { metricName, metricNames, metricType } = query
	const metricScoped =
		query.source === "metrics" && (metricName || metricNames) && metricType
			? { metricName, metricNames, metricType }
			: undefined
	const queryFn = Match.value(query.scope).pipe(
		Match.when("resource", () => CH.resourceAttributeValuesQuery),
		Match.when("log", () => CH.logAttributeValuesQuery),
		Match.when("metric", () => CH.metricAttributeValuesQuery),
		Match.orElse(() => CH.spanAttributeValuesQuery),
	)
	const rows = yield* executeCHQuery(
		warehouse,
		tenant,
		metricScoped
			? CH.metricScopedAttributeValuesQuery({
					metricType: metricScoped.metricType,
					metricNames: metricScoped.metricNames,
					scope: query.scope === "resource" ? "resource" : "metric",
					attributeKey: query.attributeKey,
					limit: query.limit,
				})
			: queryFn({ attributeKey: query.attributeKey, limit: query.limit }),
		{
			orgId: tenant.orgId,
			startTime: request.startTime,
			endTime: request.endTime,
			...(metricScoped?.metricName && !metricScoped.metricNames
				? { metricName: metricScoped.metricName }
				: undefined),
		},
		metricScoped ? "attributeValues:metric-scoped" : `attributeValues:${query.scope}`,
		"discovery",
	)
	return new QueryEngineExecuteResponse({
		result: {
			kind: "attributeValues",
			source: query.source,
			data: Arr.map(rows, (row) => ({ value: row.attributeValue, count: row.usageCount })),
		},
	})
})
