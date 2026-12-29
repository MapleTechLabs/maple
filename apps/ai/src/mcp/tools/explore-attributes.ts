import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { queryWarehouse, withTenantExecutor } from "../lib/query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { MCP_DISCOVERY_MAX_HOURS } from "../lib/time"
import { formatNumber } from "../lib/format"
import * as P from "../lib/params"
import { doc, type DocBlock, type NextCall, type ToolDoc } from "../lib/tool-doc"
import { Number as Num, Effect, Schema, Array as Arr, Option } from "effect"
import { ExploreAttributesOutput } from "@maple/mcp-outputs"
import {
	exploreAttributeKeys,
	exploreAttributeValues,
	productEventAttributeKeys,
	productEventAttributeValues,
	personPropertyKeys,
	personPropertyValues,
	type ExploreAttributesInput,
} from "@maple/query-engine/observability"
import { stringifyJson } from "../lib/json"
import { MetricType } from "@maple/domain/query-engine"
import { provideWarehouseExecutorFromTenant } from "@maple/backend-core/warehouse/WarehouseQueryService"

const WINDOW = P.timeWindow({ defaultHours: 6, maxHours: MCP_DISCOVERY_MAX_HOURS })
/** Product events are sparse next to spans: a week is what finds a rarely fired event's props. */
const EVENTS_WINDOW = P.timeWindow({ defaultHours: Num.multiply(7, 24), maxHours: MCP_DISCOVERY_MAX_HOURS })

type Output = typeof ExploreAttributesOutput.Type

interface ServicesFacetRow {
	readonly facetType: string
	readonly name: string
	readonly count?: number | string
}

/** User and account properties are read at their current value, whatever window the call names. */
const isCurrentValue = (output: Output): boolean =>
	output.source === "user_properties" || output.source === "group_properties"

const timeScope = (output: Output): NonNullable<ToolDoc["scope"]> => [
	[
		"Time range",
		isCurrentValue(output) ? undefined : `${output.timeRange.start} to ${output.timeRange.end}`,
	],
	["Service", output.service],
]

const PROPERTY_SERVICE_NOTE =
	"`service` was not applied: user and account properties belong to the whole organization, not to the service that sent them."

/** A log record listing leaves the resource out: it has its own scope. */
const LOG_RESOURCE_NOTE =
	"Log resource attributes (k8s.pod.name, host.name, service.version) are listed by scope=resource. " +
	'Filter logs on one with search_logs attribute_filters=[{"key":"...","value":"...","scope":"resource"}].'

/** The rollup falls back to the trace-fed scope for a window with no log resource rows. */
const LOG_RESOURCE_SCOPE_NOTE =
	"Listed from the resources of log records. A window that holds none yet (hours from before log resources were catalogued, or no logs) lists the resources of spans instead."

/** The log resource value rollup leaves out the keys that name one instance. */
const LOG_RESOURCE_VALUES_HINT =
	"Values of per-instance keys (k8s.pod.name, k8s.pod.uid, container.name, process.pid, ip and mac addresses) are not catalogued. search_logs include_attributes=true shows them on real entries."

/** The value rollup leaves some keys out, so an empty listing does not mean the key is unused. */
const LOG_VALUES_HINT =
	"Values of id-like keys, header keys and long numbers are not catalogued. search_logs with attribute_filters on the key (mode exists) and include_attributes shows real values."

/** The metric label rollup covers every metric type; hours from before that hold sum labels only. */
const METRIC_ROLLUP_NOTE =
	"Keys from an org-wide rollup of the data-point labels of every metric type (sums, gauges, histograms; span-metrics labels included). " +
	"Hours recorded before the rollup covered gauges and histograms hold sum labels only. Pass metric_name for one metric's own labels."

const LOG_SERVICE_NOTE =
	"`service` was not applied: log attribute keys and values come from an org-wide hourly rollup that holds no service."

const logSourceLabel = (output: Output): string =>
	output.scope === "resource" ? "logs (resource attributes)" : "logs (log record attributes)"

const sourceLabelOf = (output: Output): string =>
	output.source === "logs" ? logSourceLabel(output) : otherSourceLabel(output)

// Metric labels are their own scope; span/resource scoping only applies to traces.
const otherSourceLabel = (output: Output): string =>
	output.source === "metrics"
		? output.metricName === undefined
			? output.scope === "resource"
				? "metrics (resource attributes)"
				: "metrics (all metrics)"
			: `metrics (${output.metricName})`
		: output.source === "product_events"
			? output.eventName === undefined
				? "product events (every event)"
				: `product events (${output.eventName})`
			: output.source === "user_properties" || output.source === "group_properties"
				? output.source === "user_properties"
					? "user properties (current values, by users holding them)"
					: "account properties (current values, by accounts holding them)"
				: `${output.source} (${output.scope ?? "span"})`

const MAX_LISTED = 500

/** A listing as long as the limit is most likely cut at it, busiest first. */
const withLimitNote = (output: Output, limit: number): Output => {
	const listed = output.key === undefined ? output.keys : output.values
	return output.source === "services" || listed === undefined || listed.length < limit
		? output
		: {
				...output,
				notes: [
					...(output.notes ?? []),
					`Showing the ${limit} most frequent ${output.key === undefined ? "keys" : "values"}; there may be more.${limit < MAX_LISTED ? ` Raise limit (up to ${MAX_LISTED}) to see them.` : ""}`,
				],
			}
}

/** What narrows a product-event read: its event, the service that sent it, and the window. */
const eventScope = (output: Output) => ({
	...Option.match(Option.fromUndefinedOr(output.eventName), {
		onNone: () => undefined,
		onSome: (eventName) => ({ event_name: [eventName] }),
	}),
	...Option.match(Option.fromUndefinedOr(output.service), {
		onNone: () => undefined,
		onSome: (service) => ({ service }),
	}),
	start_time: output.timeRange.start,
	end_time: output.timeRange.end,
})

/** The logs that carry a key, on the record or on its resource, at its most common value when one was found. */
const logValueNext = (output: Output, key: string): NextCall => {
	const top = output.values?.[0]
	return doc.next(
		"search_logs",
		{
			attribute_filters: stringifyJson([
				{
					key,
					...Option.match(Option.fromUndefinedOr(top), {
						onNone: () => undefined,
						onSome: (top) => ({ value: top.value }),
					}),
					scope: output.scope === "resource" ? "resource" : "span",
				},
			]),
			start_time: output.timeRange.start,
			end_time: output.timeRange.end,
		},
		"read the logs that carry this attribute",
	)
}

const renderValues = (output: Output, key: string): ToolDoc => {
	const values = output.values ?? []
	const sourceLabel = sourceLabelOf(output)
	const next: NextCall =
		output.source === "user_properties" || output.source === "group_properties"
			? doc.next(
					"query_data",
					{
						source: "product_events",
						kind: "breakdown",
						metric: output.source === "user_properties" ? "users" : "groups",
						group_by: output.source === "user_properties" ? "user_property" : "group_property",
						property_key: key,
					},
					"count active users or accounts per value of this property",
				)
			: output.source === "product_events"
				? doc.next(
						"query_data",
						{
							source: "product_events",
							kind: "breakdown",
							group_by: "attribute",
							attribute_key: key,
							...eventScope(output),
						},
						"count events per value of this property",
					)
				: output.source === "metrics"
					? doc.next(
							"query_data",
							{
								source: "metrics",
								kind: "breakdown",
								group_by: "attribute",
								attribute_key: key,
								metric_name: output.metricName,
								metric_type: output.metricType,
								service: output.service,
								start_time: output.timeRange.start,
								end_time: output.timeRange.end,
							},
							output.metricName === undefined
								? "break a metric down by this label (add metric_name and metric_type)"
								: "break this metric down by this label",
						)
					: doc.next(
							"query_data",
							{
								source: "traces",
								kind: "timeseries",
								attribute_key: key,
								...Option.match(Option.fromUndefinedOr(values[0]), {
									onNone: () => undefined,
									onSome: (value) => ({ attribute_value: value.value }),
								}),
								service: output.service,
								start_time: output.timeRange.start,
								end_time: output.timeRange.end,
							},
							"chart traces filtered by this attribute",
						)
	return {
		title: `Attribute Values: ${key}`,
		scope: [["Source", sourceLabel], ...(timeScope(output) ?? [])],
		notices: output.notes ?? [],
		...(values.length === 0
			? {
					empty: {
						message: "No values found for this key.",
						...(output.source === "logs"
							? {
									hints: [
										output.scope === "resource"
											? LOG_RESOURCE_VALUES_HINT
											: LOG_VALUES_HINT,
									],
								}
							: undefined),
					},
				}
			: undefined),
		blocks:
			values.length === 0
				? []
				: [
						doc.table(
							["Value", "Count"],
							Arr.map(values, (v) => [v.value, formatNumber(v.count)]),
						),
					],
		next: [output.source === "logs" ? logValueNext(output, key) : next],
	}
}

const renderServices = (output: Output): ToolDoc => {
	const environments = output.environments ?? []
	const commitShas = output.commitShas ?? []
	const blocks: Array<DocBlock> = []
	if (environments.length > 0) {
		blocks.push(
			doc.heading("Environments"),
			doc.table(
				["Environment", "Span Count"],
				Arr.map(environments, (r) => [r.name, formatNumber(r.count)]),
			),
		)
	}
	if (commitShas.length > 0) {
		blocks.push(
			doc.heading("Commit SHAs"),
			doc.table(
				["Commit SHA", "Span Count"],
				Arr.map(commitShas, (r) => [r.name, formatNumber(r.count)]),
			),
		)
	}
	return {
		title: "Available Environments & Deployments",
		scope: timeScope(output),
		...(blocks.length === 0
			? { empty: { message: "No environments or commit SHAs found in this window." } }
			: undefined),
		blocks,
		next: [
			...Arr.map(environments.slice(0, 1), (env) =>
				doc.next(
					"list_services",
					{
						environment: env.name,
						start_time: output.timeRange.start,
						end_time: output.timeRange.end,
					},
					"see services in this environment",
				),
			),
			...(commitShas.length > 1
				? [
						doc.next(
							"service_deployments",
							{ start_time: output.timeRange.start, end_time: output.timeRange.end },
							"when each commit was first seen, to compare around it",
						),
					]
				: []),
		],
	}
}

const renderKeys = (output: Output): ToolDoc => {
	const keys = output.keys ?? []
	const source =
		output.source === "logs" ||
		output.source === "metrics" ||
		output.source === "product_events" ||
		output.source === "user_properties" ||
		output.source === "group_properties"
			? output.source
			: "traces"
	const unscopedMetrics =
		output.source === "metrics" && output.metricName === undefined && output.scope !== "resource"
	const rollupNote = unscopedMetrics ? [doc.text(METRIC_ROLLUP_NOTE)] : []
	return {
		title: "Attribute Keys",
		scope: [["Source", sourceLabelOf(output)], ...(timeScope(output) ?? [])],
		notices: output.notes ?? [],
		...(keys.length === 0
			? {
					empty: {
						message:
							output.metricName === undefined
								? "No attribute keys found."
								: `No attribute keys found for ${output.metricName}. Check the name and type with list_metrics.`,
					},
				}
			: undefined),
		blocks: [
			...rollupNote,
			...(keys.length === 0
				? []
				: [
						doc.table(
							["Key", "Count"],
							Arr.map(keys, (k) => [k.key, formatNumber(k.count)]),
						),
						...(output.service !== undefined && output.source === "traces"
							? [doc.text("Counts are from a sample of up to 20,000 of this service's spans.")]
							: []),
					]),
		],
		next: Arr.map(keys.slice(0, 3), (k) =>
			doc.next(
				"explore_attributes",
				{
					source,
					key: k.key,
					...Option.match(Option.fromUndefinedOr(output.scope), {
						onNone: () => undefined,
						onSome: (scope) => ({ scope }),
					}),
					...Option.match(Option.fromUndefinedOr(output.metricName), {
						onNone: () => undefined,
						onSome: (metricName) => ({ metric_name: metricName }),
					}),
					...Option.match(Option.fromUndefinedOr(output.metricType), {
						onNone: () => undefined,
						onSome: (metricType) => ({ metric_type: metricType }),
					}),
					...Option.match(Option.fromUndefinedOr(output.service), {
						onNone: () => undefined,
						onSome: (service) => ({ service }),
					}),
					...Option.match(Option.fromUndefinedOr(output.eventName), {
						onNone: () => undefined,
						onSome: (eventName) => ({ event_name: eventName }),
					}),
					// Values come from the window the keys were listed in, or a past one finds none.
					...(isCurrentValue(output)
						? undefined
						: { start_time: output.timeRange.start, end_time: output.timeRange.end }),
				},
				"see values for this key",
			),
		),
	}
}

export function registerExploreAttributesTool(server: McpToolRegistrar) {
	server.define({
		name: "explore_attributes",
		title: "Explore Attributes",
		description:
			"Discover attribute keys and their values, for filtering in query_data, search_traces and search_logs. " +
			"source=logs lists the attributes log records carry (for search_logs attribute_filters), and with scope=resource the resource attributes of logs (k8s.pod.name, host.name). " +
			"source=product_events lists the properties `track()` and server events carry (narrow to one event with event_name). " +
			"source=user_properties and group_properties list the properties users and accounts carry (identify() traits, set/set_once writes), at their current value, for user_property_filters and group_by=user_property. " +
			"source=services instead lists the environments and commit SHAs seen in the window.",
		parameters: Schema.Struct({
			source: P.oneOf(
				[
					"traces",
					"logs",
					"metrics",
					"product_events",
					"user_properties",
					"group_properties",
					"services",
				],
				"'traces' for span or resource attributes, 'logs' for log record or log resource attributes, 'metrics' for metric labels, 'product_events' for event properties, 'user_properties' / 'group_properties' for user and account properties, 'services' for environments and commit SHAs",
			),
			scope: P.optionalOneOf(
				["span", "resource"],
				"'span' (default) for the attributes of spans or log records, 'resource' for the resource attributes of the source's own rows (traces and logs; for metrics without metric_name or service)",
			),
			metric_name: P.optionalText(
				"source=metrics: list this metric's own data-point labels (any metric type). Without it, keys come " +
					"from an org-wide rollup of every metric type's labels",
			),
			metric_type: P.optionalOneOf(
				MetricType.literals,
				"Type of metric_name, as list_metrics reports it (looked up when omitted)",
			),
			event_name: P.optionalText(
				"source=product_events: only properties of this event (exact name, from list_product_events)",
			),
			key: P.optionalText("Return this key's values instead of the key list"),
			service: P.service(
				"Only this service (exact `service.name`). For product_events, the service that sent a server-side event. Not applied for source=services, logs, user_properties or group_properties",
			),
			...WINDOW.fields,
			start_time: WINDOW.fields.start_time.annotate({
				description:
					"Window start, UTC (YYYY-MM-DD HH:mm:ss). Default: 6 hours before end_time, or 7 days for product_events. Covers at most 30 days.",
			}),
			limit: P.limit({
				default: 50,
				max: MAX_LISTED,
				noun: "keys or values (not applied for source=services)",
			}),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Exploring attributes", "Looking up attribute values"],
		handler: Effect.fn("McpTool.exploreAttributes")(
			function* (params) {
				const { st, et } = yield* (
					params.source === "product_events" ? EVENTS_WINDOW : WINDOW
				).resolve(params, "explore_attributes")
				const scope = params.scope ?? "span"
				const tenant = yield* CurrentMcpTenant
				const provideExecutor = provideWarehouseExecutorFromTenant(tenant)
				const warehouseErrors = warehouseToMcpHandlers("explore_attributes")
				const timeRange = { start: st, end: et }
				const serviceField = Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(params.service), (service) => ({ service })),
				)

				if (params.source !== "product_events" && params.event_name !== undefined) {
					return yield* new McpInvalidInputError({
						message:
							params.source === "logs"
								? '`event_name` applies to source=product_events only; for log event names use source=logs key="event.name".'
								: `\`event_name\` applies to source=product_events only; source=${params.source} has no events to narrow to.`,
						parameter: "event_name",
					})
				}
				if (params.source === "user_properties" || params.source === "group_properties") {
					const kind = params.source === "user_properties" ? "user" : "group"
					const notes =
						params.service === undefined ? undefined : { notes: [PROPERTY_SERVICE_NOTE] }
					if (params.key !== undefined) {
						const rows = yield* withTenantExecutor(
							personPropertyValues({ kind, key: params.key, limit: params.limit }),
						).pipe(Effect.catchTags(warehouseErrors))
						return {
							source: params.source,
							key: params.key,
							timeRange,
							values: Arr.map(rows, (row) => ({ value: row.value, count: row.ids })),
							...notes,
						}
					}
					const rows = yield* withTenantExecutor(
						personPropertyKeys({ kind, limit: params.limit }),
					).pipe(Effect.catchTags(warehouseErrors))
					return {
						source: params.source,
						timeRange,
						keys: Arr.map(rows, (row) => ({ key: row.key, count: row.ids })),
						...notes,
					}
				}
				if (params.source === "product_events") {
					const events = {
						startTime: st,
						endTime: et,
						limit: params.limit,
						...Option.match(Option.fromUndefinedOr(params.event_name), {
							onNone: () => undefined,
							onSome: (event_name) => ({ eventName: event_name }),
						}),
						...Option.match(Option.fromUndefinedOr(params.service), {
							onNone: () => undefined,
							onSome: (service) => ({ service }),
						}),
					}
					const eventField = {
						...Option.match(Option.fromUndefinedOr(params.event_name), {
							onNone: () => undefined,
							onSome: (event_name) => ({ eventName: event_name }),
						}),
						...serviceField,
					}
					if (params.key !== undefined) {
						const rows = yield* withTenantExecutor(
							productEventAttributeValues({ ...events, key: params.key }),
						).pipe(Effect.catchTags(warehouseErrors))
						return {
							source: params.source,
							key: params.key,
							timeRange,
							values: Arr.map(rows, (row) => ({
								value: row.attributeValue,
								count: row.usageCount,
							})),
							...eventField,
						}
					}
					const rows = yield* withTenantExecutor(productEventAttributeKeys(events)).pipe(
						Effect.catchTags(warehouseErrors),
					)
					return {
						source: params.source,
						timeRange,
						keys: Arr.map(rows, (row) => ({ key: row.attributeKey, count: row.usageCount })),
						...eventField,
					}
				}

				if (params.source === "logs") {
					// The log's own scopes: `log` for the record, `log_resource` for its resource.
					const isResource = scope === "resource"
					const logs = {
						source: "logs",
						...(isResource ? { scope } : undefined),
						timeRange: { startTime: st, endTime: et },
						limit: params.limit,
					} satisfies ExploreAttributesInput
					const scopeOf = isResource ? { scope } : undefined
					const serviceNote = params.service === undefined ? [] : [LOG_SERVICE_NOTE]
					const scopeNotes = isResource ? [LOG_RESOURCE_SCOPE_NOTE] : []
					if (params.key !== undefined) {
						const values = yield* exploreAttributeValues({ ...logs, key: params.key }).pipe(
							provideExecutor,
							Effect.catchTags(warehouseErrors),
						)
						const notes = [...scopeNotes, ...serviceNote]
						return {
							source: "logs",
							...scopeOf,
							key: params.key,
							timeRange,
							values: Arr.map(values, (v) => ({ value: v.value, count: v.count })),
							...(notes.length > 0 ? { notes } : undefined),
						}
					}
					const keys = yield* exploreAttributeKeys(logs).pipe(
						provideExecutor,
						Effect.catchTags(warehouseErrors),
					)
					return {
						source: "logs",
						...scopeOf,
						timeRange,
						keys: Arr.map(keys, (k) => ({ key: k.key, count: k.count })),
						notes: [...(isResource ? scopeNotes : [LOG_RESOURCE_NOTE]), ...serviceNote],
					}
				}

				const isMetrics = params.source === "metrics"
				const metricField =
					isMetrics && params.metric_name !== undefined
						? {
								metricName: params.metric_name,
								...Option.match(Option.fromUndefinedOr(params.metric_type), {
									onNone: () => undefined,
									onSome: (metric_type) => ({ metricType: metric_type }),
								}),
							}
						: undefined
				// Metric labels are one scope; a metrics output names `resource` only when the resource
				// rollup answered, which a metric name or a service rules out (`signalResourceScope`).
				const isMetricResources =
					isMetrics &&
					scope === "resource" &&
					params.metric_name === undefined &&
					params.service === undefined
				const scopeField = params.source === "traces" || isMetricResources ? { scope } : undefined
				const baseInput = {
					source: params.source,
					scope,
					...Option.match(Option.fromUndefinedOr(params.service), {
						onNone: () => undefined,
						onSome: (service) => ({ service }),
					}),
					timeRange: { startTime: st, endTime: et },
					limit: params.limit,
					...metricField,
				}

				if (params.key !== undefined && params.source !== "services") {
					const values = yield* exploreAttributeValues({ ...baseInput, key: params.key }).pipe(
						provideExecutor,
						Effect.catchTags(warehouseErrors),
					)
					return {
						source: params.source,
						...scopeField,
						key: params.key,
						timeRange,
						values: Arr.map(values, (v) => ({ value: v.value, count: v.count })),
						...serviceField,
						...metricField,
					}
				}

				if (params.source === "services") {
					const result = yield* queryWarehouse<ServicesFacetRow>("services_facets", {
						start_time: st,
						end_time: et,
					})
					const facet = (type: string) =>
						Arr.map(
							Arr.filter(result.data, (r) => r.facetType === type),
							(r) => ({ name: r.name, count: Number(r.count ?? 0) }),
						)
					const environments = facet("environment")
					const commitShas = facet("commit_sha")
					return {
						source: "services",
						timeRange,
						keys: [
							...Arr.map(environments, (r) => ({
								key: `environment:${r.name}`,
								count: r.count,
							})),
							...Arr.map(commitShas, (r) => ({ key: `commit_sha:${r.name}`, count: r.count })),
						],
						environments,
						commitShas,
					}
				}

				const keys = yield* exploreAttributeKeys(baseInput).pipe(
					provideExecutor,
					Effect.catchTags(warehouseErrors),
				)
				return {
					source: params.source,
					...scopeField,
					timeRange,
					keys: Arr.map(keys, (k) => ({ key: k.key, count: k.count })),
					...serviceField,
					...metricField,
				}
			},
			(effect, params) => Effect.map(effect, (output) => withLimitNote(output, params.limit)),
		),
		render: (output) =>
			output.key !== undefined
				? renderValues(output, output.key)
				: output.source === "services"
					? renderServices(output)
					: renderKeys(output),
	})
}
