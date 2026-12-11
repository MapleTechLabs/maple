// The filters the log tools share: their parameters, their engine shape, and how a result echoes them.
import { Effect, Option, Record as Rec, Result, Schema, Array as Arr } from "effect"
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
		"Only logs whose severity text is this level, in upper, lower or title case (WARN, warn, Warn; not WARNING). For a level and everything above it use min_severity; pass one or the other, not both",
	),
	min_severity: P.optionalOneOf(
		LOG_SEVERITIES,
		"Only logs at this level or above (WARN returns WARN, ERROR and FATAL). Compares the OTel severity number, so a log that carries only a severity text is never returned; if results look short, use severity. Not together with severity",
	),
}

/** `attribute_filters` and `event_name`, on the tools that read single log records. */
export const LOG_ATTRIBUTE_FIELDS = {
	attribute_filters: P.optionalJson(
		Schema.Array(AttributeFilterParam),
		`Attribute conditions, AND-ed: a JSON array of up to ${MAX_ATTRIBUTE_FILTERS} {key, value}, on the log record's own attributes or on the resource that emitted it (k8s.pod.name, host.name, service.version). ` +
			"`mode` is equals (the default), contains, exists (no value), gt, gte, lt, lte (a numeric value), or in (with `values`, an array of strings, in place of `value`); `negated: true` inverts it. " +
			"`scope` picks the map: span is the log record's own attributes (the value is shared with the trace tools), resource is the resource that emitted the log. When omitted, a key seen on any log record in the window is matched on the record and any other key on the resource; a note says when resource was picked. Set it when a key can be on both. " +
			'Example: [{"key":"k8s.pod.name","value":"api-7d9","scope":"resource"},{"key":"http.response.status_code","mode":"gte","value":"500"}]. ' +
			"Log record keys: explore_attributes source=logs. Resource keys are not listed there: read them off one entry with include_attributes, or use explore_attributes source=traces scope=resource",
	),
	event_name: P.optionalText(
		'Only log events with exactly this name: the OTLP EventName, stored as the `event.name` log attribute. Shorthand for attribute_filters [{"key":"event.name","value":"..."}]; names from explore_attributes source=logs key=event.name',
	),
}

/** The filter parameters of a log tool; each tool takes the ones it declares. */
export interface LogToolFilters {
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

/** `onSome(value)` for a value that is present; `undefined`, which spreads as nothing, for one that is not. */
const whenPresent = <A, B>(value: A, onSome: (value: NonNullable<A>) => B): B | undefined =>
	Option.getOrUndefined(Option.map(Option.fromNullishOr(value), onSome))

interface ScopedFilter {
	readonly scope: AttributeScope
	readonly filter: EngineAttributeFilter
}

/** `attribute_filters`, each on the map it reads, and the entries whose map had to be picked. */
const scopedAttributeFilters = Effect.fnUntraced(function* (
	params: LogToolFilters,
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
	const picked = (scope: AttributeScope) =>
		Arr.filter(
			filters,
			(entry, index) => entry.scope === scope && requested.success[index]?.scope === undefined,
		)
	return { filters, pickedResource: picked("resource"), pickedRecord: picked("span") }
})

/**
 * A log tool's filters: `input` for the engine, `filters` to echo in the result, `decisions` for
 * each scope it picked, and `emptyHints` for an empty result. A malformed filter is a caller error.
 */
export const resolveLogFilters = Effect.fn("McpTool.resolveLogFilters")(function* (
	params: LogToolFilters,
	window: { readonly startTime: string; readonly endTime: string },
) {
	if (params.severity !== undefined && params.min_severity !== undefined) {
		return yield* new McpInvalidInputError({
			message:
				"Pass `severity` (exactly that level) or `min_severity` (that level and above), not both: together they match only where the two overlap.",
			parameter: "min_severity",
		})
	}
	const { filters: scoped, pickedResource, pickedRecord } = yield* scopedAttributeFilters(params, window)
	const on = (scope: AttributeScope) =>
		Arr.map(
			Arr.filter(scoped, (entry) => entry.scope === scope),
			(entry) => entry.filter,
		)
	const event = Option.toArray(
		Option.map(Option.fromNullishOr(params.event_name), (value): EngineAttributeFilter => ({
			key: "event.name",
			mode: "equals",
			value,
		})),
	)
	const record = [...event, ...on("span")]
	const resource = on("resource")
	// The fields the engine and the echo spell the same way.
	const shared = {
		...whenPresent(params.service, (service) => ({ service })),
		...whenPresent(params.environment, (environment) => ({ environment })),
		...whenPresent(params.severity, (severity) => ({ severity })),
		...whenPresent(params.search, (search) => ({ search })),
		...whenPresent(params.trace_id, (traceId) => ({ traceId })),
		...whenPresent(params.span_id, (spanId) => ({ spanId })),
	}
	const input: LogFilterInput = {
		...shared,
		...whenPresent(params.min_severity, (level) => ({ minSeverity: SEVERITY_FLOOR[level] })),
		...(record.length > 0 ? { attributeFilters: record } : undefined),
		...(resource.length > 0 ? { resourceAttributeFilters: resource } : undefined),
	}
	const filters: Filters = {
		...shared,
		...whenPresent(params.min_severity, (minSeverity) => ({ minSeverity })),
		...whenPresent(params.event_name, (eventName) => ({ eventName })),
		...(scoped.length > 0
			? { attributeFilters: Arr.map(scoped, (entry) => ({ ...entry.filter, scope: entry.scope })) }
			: undefined),
	}
	const names = (entries: ReadonlyArray<ScopedFilter>) =>
		Arr.join(
			Arr.map(entries, (entry) => `"${entry.filter.key}"`),
			", ",
		)
	const decisions =
		pickedResource.length === 0
			? []
			: [
					`attribute_filters: ${names(pickedResource)} matched on resource attributes: not among the log record keys read for the window (set \`scope\` to "span" to match the log record)`,
				]
	// The key catalogue is org-wide: a key some other service logs may be this one's resource key.
	const emptyHints =
		pickedRecord.length === 0
			? []
			: [
					`attribute_filters: ${names(pickedRecord)} matched on log record attributes; add "scope":"resource" to match the resource that emitted the log instead.`,
				]
	return { input, filters, decisions, emptyHints }
})

const MODE_OPERATORS: Rec.ReadonlyRecord<string, string> = {
	equals: "=",
	gt: ">",
	gte: ">=",
	lt: "<",
	lte: "<=",
}

/** `event.name = cart.checkout`, `resource k8s.pod.name = api-7d9`, `NOT user.id exists`. */
const conditionText = (filter: typeof LogAttributeFilter.Type): string => {
	const key = filter.scope === "resource" ? `resource ${filter.key}` : filter.key
	const body =
		filter.mode === "exists"
			? `${key} exists`
			: filter.mode === "in"
				? `${key} in (${Arr.join(filter.values ?? [], ", ")})`
				: `${key} ${Option.getOrElse(Rec.get(MODE_OPERATORS, filter.mode), () => filter.mode)} ${filter.value ?? ""}`
	return filter.negated === true ? `NOT ${body}` : body
}

/** The filters as scope lines: each one only when it applied. */
export const logFilterScope = (
	filters: Filters | undefined,
): ReadonlyArray<readonly [string, string | undefined]> => [
	["Service", filters?.service],
	["Environment", filters?.environment],
	["Severity", filters?.severity],
	["Min severity", whenPresent(filters?.minSeverity, (level) => `${level} and above`)],
	["Search", whenPresent(filters?.search, (search) => `"${search}"`)],
	["Trace", filters?.traceId],
	["Span", filters?.spanId],
	["Event", filters?.eventName],
	[
		"Attributes",
		whenPresent(filters?.attributeFilters, (conditions) =>
			Arr.join(Arr.map(conditions, conditionText), " AND "),
		),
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
	event_name: filters?.eventName,
	attribute_filters: whenPresent(filters?.attributeFilters, stringifyJson),
})
