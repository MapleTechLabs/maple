// The filters the log tools share: their parameters, their engine shape, and how a result echoes them.
import { Effect, Result, Schema, Array as Arr } from "effect"
import type { LogAttributeFilter, LogSearchFilters } from "@maple/domain/mcp-outputs"
import type { LogFilterInput } from "@maple/query-engine/observability"
import { McpInvalidInputError } from "../tools/types"
import {
	AttributeFilterParam,
	MAX_ATTRIBUTE_FILTERS,
	engineAttributeFilters,
	type AttributeScope,
	type EngineAttributeFilter,
} from "./attribute-filters"
import { knownAttributeKeys, pickAttributeScope } from "./attribute-scope"
import { stringifyJson } from "./json"
import * as P from "./params"

/** Severity levels a log filter takes. Matched across SDK spellings (`ERROR`, `Error`, `error`). */
export const LOG_SEVERITIES = ["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"] as const
type LogSeverity = (typeof LOG_SEVERITIES)[number]

/** The lowest OTel severity number of each level: `min_severity` matches it and every number above. */
export const SEVERITY_FLOOR = {
	TRACE: 1,
	DEBUG: 5,
	INFO: 9,
	WARN: 13,
	ERROR: 17,
	FATAL: 21,
} satisfies Record<LogSeverity, number>

/** `severity` and `min_severity`, on every log tool. */
export const LOG_LEVEL_FIELDS = {
	severity: P.optionalOneOf(
		LOG_SEVERITIES,
		"Only logs at exactly this severity level (matches every SDK spelling of it). For a level and everything above it, use min_severity",
	),
	min_severity: P.optionalOneOf(
		LOG_SEVERITIES,
		"Only logs at this level or above: WARN also returns ERROR and FATAL. Read from the OTel severity number, so logs sent with a severity text but no number are left out",
	),
}

/** `attribute_filters` and `event_name`, on the tools that read single log records. */
export const LOG_ATTRIBUTE_FIELDS = {
	attribute_filters: P.optionalJson(
		Schema.Array(AttributeFilterParam),
		`Attribute conditions, AND-ed: a JSON array of up to ${MAX_ATTRIBUTE_FILTERS} {key, value}, on the log record's own attributes or on the resource that emitted it (k8s.pod.name, host.name, service.version). ` +
			"`mode` is equals (the default), contains, exists (no value), gt, gte, lt, lte (a numeric value), or in (with `values`, an array of strings, in place of `value`); `negated: true` inverts it. " +
			"`scope` is span (the log record's attributes) or resource; when omitted, a key that no log record carries in the window is matched on the resource. " +
			'Example: [{"key":"k8s.pod.name","value":"api-7d9"},{"key":"http.response.status_code","mode":"gte","value":"500"}]. Keys from explore_attributes source=logs',
	),
	event_name: P.optionalText(
		"Only log events with exactly this name: the OTLP EventName, stored as the `event.name` log attribute",
	),
}

/** The filter parameters of a log tool; each tool takes the ones it declares. */
export interface LogFilterParams {
	readonly service?: string | undefined
	readonly environment?: string | undefined
	readonly severity?: LogSeverity | undefined
	readonly min_severity?: LogSeverity | undefined
	readonly search?: string | undefined
	readonly trace_id?: string | undefined
	readonly span_id?: string | undefined
	readonly attribute_filters?: ReadonlyArray<AttributeFilterParam> | undefined
	readonly event_name?: string | undefined
}

type Filters = typeof LogSearchFilters.Type

interface ScopedFilter {
	readonly scope: AttributeScope
	readonly filter: EngineAttributeFilter
}

/** `attribute_filters` and `event_name`, each on the map it reads; `inferred` lists the resource guesses. */
const scopedAttributeFilters = Effect.fn("McpTool.logAttributeFilters")(function* (
	params: LogFilterParams,
	window: { readonly startTime: string; readonly endTime: string },
) {
	const requested = engineAttributeFilters(params.attribute_filters ?? [])
	if (Result.isFailure(requested)) {
		return yield* new McpInvalidInputError({
			message: requested.failure,
			parameter: "attribute_filters",
			example: 'attribute_filters=[{"key":"k8s.pod.name","value":"api-7d9"}]',
		})
	}
	// The window's keys are read only when an entry left its scope open.
	const keys = Arr.some(requested.success, (entry) => entry.scope === undefined)
		? yield* knownAttributeKeys({ source: "logs" }, window)
		: undefined
	const filters = Arr.map(requested.success, (entry): ScopedFilter => ({
		scope:
			entry.scope ??
			(keys === undefined ? "span" : pickAttributeScope(entry.filter.key, keys.primary, keys.resource)),
		filter: entry.filter,
	}))
	const inferred = Arr.filter(
		filters,
		(entry, index) => entry.scope === "resource" && requested.success[index]?.scope === undefined,
	)
	const event: ReadonlyArray<ScopedFilter> =
		params.event_name === undefined
			? []
			: [{ scope: "span", filter: { key: "event.name", mode: "equals", value: params.event_name } }]
	return { filters: [...event, ...filters], inferred }
})

/**
 * A log tool's filters: `input` for the engine, `filters` to echo in the result, and `decisions`
 * for each scope it had to pick. A malformed `attribute_filters` is a caller error.
 */
export const resolveLogFilters = Effect.fn("McpTool.resolveLogFilters")(function* (
	params: LogFilterParams,
	window: { readonly startTime: string; readonly endTime: string },
) {
	const { filters: scoped, inferred } = yield* scopedAttributeFilters(params, window)
	const on = (scope: AttributeScope) =>
		Arr.map(
			Arr.filter(scoped, (entry) => entry.scope === scope),
			(entry) => entry.filter,
		)
	const record = on("span")
	const resource = on("resource")
	const input: LogFilterInput = {
		...(params.service === undefined ? undefined : { service: params.service }),
		...(params.environment === undefined ? undefined : { environment: params.environment }),
		...(params.severity === undefined ? undefined : { severity: params.severity }),
		...(params.min_severity === undefined
			? undefined
			: { minSeverity: SEVERITY_FLOOR[params.min_severity] }),
		...(params.search === undefined ? undefined : { search: params.search }),
		...(params.trace_id === undefined ? undefined : { traceId: params.trace_id }),
		...(params.span_id === undefined ? undefined : { spanId: params.span_id }),
		...(record.length > 0 ? { attributeFilters: record } : undefined),
		...(resource.length > 0 ? { resourceAttributeFilters: resource } : undefined),
	}
	const filters: Filters = {
		...(params.service === undefined ? undefined : { service: params.service }),
		...(params.environment === undefined ? undefined : { environment: params.environment }),
		...(params.severity === undefined ? undefined : { severity: params.severity }),
		...(params.min_severity === undefined ? undefined : { minSeverity: params.min_severity }),
		...(params.search === undefined ? undefined : { search: params.search }),
		...(params.trace_id === undefined ? undefined : { traceId: params.trace_id }),
		...(params.span_id === undefined ? undefined : { spanId: params.span_id }),
		...(scoped.length > 0
			? { attributeFilters: Arr.map(scoped, (entry) => ({ ...entry.filter, scope: entry.scope })) }
			: undefined),
	}
	const decisions =
		inferred.length === 0
			? []
			: [
					`attribute_filters: ${Arr.join(
						Arr.map(inferred, (entry) => `"${entry.filter.key}"`),
						", ",
					)} matched on resource attributes, as no log record in the window carries that key (\`scope\` overrides)`,
				]
	return { input, filters, decisions }
})

const MODE_OPERATORS: ReadonlyMap<string, string> = new Map([
	["equals", "="],
	["gt", ">"],
	["gte", ">="],
	["lt", "<"],
	["lte", "<="],
])

/** `event.name = cart.checkout`, `resource k8s.pod.name = api-7d9`, `NOT user.id exists`. */
const conditionText = (filter: typeof LogAttributeFilter.Type): string => {
	const key = filter.scope === "resource" ? `resource ${filter.key}` : filter.key
	const body =
		filter.mode === "exists"
			? `${key} exists`
			: filter.mode === "in"
				? `${key} in (${Arr.join(filter.values ?? [], ", ")})`
				: `${key} ${MODE_OPERATORS.get(filter.mode) ?? filter.mode} ${filter.value ?? ""}`
	return filter.negated === true ? `NOT ${body}` : body
}

/** The filters as scope lines: each one only when it applied. */
export const logFilterScope = (
	filters: Filters | undefined,
): ReadonlyArray<readonly [string, string | undefined]> => [
	["Service", filters?.service],
	["Environment", filters?.environment],
	["Severity", filters?.severity],
	["Min severity", filters?.minSeverity === undefined ? undefined : `${filters.minSeverity} and above`],
	["Search", filters?.search === undefined ? undefined : `"${filters.search}"`],
	["Trace", filters?.traceId],
	["Span", filters?.spanId],
	[
		"Attributes",
		filters?.attributeFilters === undefined
			? undefined
			: Arr.join(Arr.map(filters.attributeFilters, conditionText), " AND "),
	],
]

/** The filters as tool arguments, scopes pinned, so a follow-up call reads the same logs. */
export const logFilterArgs = (filters: Filters | undefined) => ({
	service: filters?.service,
	environment: filters?.environment,
	severity: filters?.severity,
	min_severity: filters?.minSeverity,
	search: filters?.search,
	trace_id: filters?.traceId,
	span_id: filters?.spanId,
	attribute_filters:
		filters?.attributeFilters === undefined ? undefined : stringifyJson(filters.attributeFilters),
})
