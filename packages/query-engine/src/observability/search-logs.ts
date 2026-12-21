import { Number as Num, Effect, Array as Arr, Option, Record as Rec, String as Str } from "effect"
import type { ListLogsRow } from "../ch/pipe-rows"
import { LOGS_BODY_SEARCH_SETTINGS } from "../profiles"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type { LogFilterInput, SearchLogsInput } from "./types"
import { toLogEntry } from "./row-mappers"
import { parseProjectedAttributes } from "@maple/query-client"

/** Attribute keys that usually carry a log's real cause when the body is generic. */
export const isKeyLogAttribute = (key: string): boolean =>
	key === "log.error" ||
	key === "error" ||
	Str.endsWith(".error")(key) ||
	Str.startsWith("error.")(key) ||
	Str.startsWith("exception.")(key)

/** A log row's cause-bearing attributes (see `isKeyLogAttribute`); `{}` when it has none. */
export const keyLogAttributes = (row: Pick<ListLogsRow, "logAttributes">): Record<string, string> =>
	Rec.filter(parseProjectedAttributes(row.logAttributes), (_, key) => isKeyLogAttribute(key))

/**
 * `{ eventName }` for a record that is an event, else nothing. Read from the `event.name`
 * attribute, which the gateway writes the OTLP EventName to: every warehouse and every row has it.
 */
export const logEventName = (attributes: Readonly<Record<string, string>>): { readonly eventName?: string } =>
	Option.match(Rec.get(attributes, "event.name"), {
		onNone: () => ({}),
		onSome: (eventName) => ({ eventName }),
	})

/** `{ keyAttributes }` when the row has any, else nothing: spread into a log entry. */
export const withKeyLogAttributes = (
	row: Pick<ListLogsRow, "logAttributes">,
): { readonly keyAttributes?: Record<string, string> } => {
	const keyAttributes = keyLogAttributes(row)
	return Rec.isEmptyRecord(keyAttributes) ? {} : { keyAttributes }
}

/** A log read's filters as the params `list_logs`, `list_log_pattern_samples` and `logs_count` take. */
export const logFilterParams = (input: LogFilterInput): Record<string, unknown> => ({
	...(input.service && { service: input.service }),
	...(input.severity && { severity: input.severity }),
	...Option.match(Option.fromUndefinedOr(input.minSeverity), {
		onNone: () => undefined,
		onSome: (minSeverity) => ({ min_severity: minSeverity }),
	}),
	...(input.search && { search: input.search }),
	...(input.traceId && { trace_id: input.traceId }),
	...(input.spanId && { span_id: input.spanId }),
	...(input.environment && { deployment_env: input.environment }),
	...(input.attributeFilters !== undefined &&
		input.attributeFilters.length > 0 && { attribute_filters: input.attributeFilters }),
	...(input.resourceAttributeFilters !== undefined &&
		input.resourceAttributeFilters.length > 0 && {
			resource_attribute_filters: input.resourceAttributeFilters,
		}),
})

export const searchLogs = Effect.fn("Observability.searchLogs")(function* (input: SearchLogsInput) {
	const executor = yield* WarehouseExecutor
	const limit = input.limit ?? 30
	const offset = input.offset ?? 0

	const optionalParams = logFilterParams(input)

	const params = {
		start_time: input.timeRange.startTime,
		end_time: input.timeRange.endTime,
		limit,
		offset,
		...optionalParams,
	}

	// A Body search forces both queries to read the wide Body column for the
	// ILIKE filter — cap the read block size so peak memory stays granule-,
	// not block-, bound (see WarehouseQuerySettings.maxBlockSize).
	const searchSettings = input.search ? LOGS_BODY_SEARCH_SETTINGS : undefined

	const logsQuery = executor.query("list_logs", params, {
		profile: "list",
		settings: searchSettings,
	})
	// The exact count scans every match while the page stops at `limit`, so on a body search
	// it was the half that timed out. Losing it must not lose the page.
	const countQuery = executor
		.query(
			"logs_count",
			{
				start_time: input.timeRange.startTime,
				end_time: input.timeRange.endTime,
				...optionalParams,
			},
			{ profile: "discovery", settings: searchSettings },
		)
		.pipe(
			Effect.map((result) => Number(result.data[0]?.total ?? 0)),
			Effect.catchTags({
				"@maple/http/errors/WarehouseQuotaExceededError": (error) =>
					Effect.as(Effect.annotateCurrentSpan("maple.logs.count_error", error._tag), undefined),
				// The executor's own client timeout; a real SQL error fails the page read too.
				"@maple/http/errors/WarehouseQueryError": (error) =>
					Effect.as(Effect.annotateCurrentSpan("maple.logs.count_error", error._tag), undefined),
			}),
		)
	const [logsResult, countResult] = yield* Effect.all([logsQuery, countQuery], { concurrency: "unbounded" })

	const logs = Arr.map(logsResult.data, (row) => {
		const attributes = parseProjectedAttributes(row.logAttributes)
		return {
			...toLogEntry(row),
			...logEventName(attributes),
			keyAttributes: Rec.filter(attributes, (_, key) => isKeyLogAttribute(key)),
			...(input.includeAttributes === true && {
				attributes,
				resourceAttributes: parseProjectedAttributes(row.resourceAttributes),
			}),
		}
	})
	// Without a fresh count (timeout or ingest lag behind list_logs), clamp to what this page proves exists.
	const pageFloor = logs.length === 0 ? 0 : Num.sum(offset, logs.length)
	const countIsStale = countResult !== undefined && countResult < pageFloor
	const total = countResult === undefined ? pageFloor : Num.ReducerMax.combine(countResult, pageFloor)
	const totalIsLowerBound = countResult === undefined || countIsStale

	return {
		timeRange: input.timeRange,
		total,
		...(totalIsLowerBound ? { totalIsLowerBound: true } : undefined),
		logs,
		pagination: {
			offset,
			limit,
			// A full final page needs no follow-up unless the count timed out or lagged behind the page.
			hasMore: logs.length === limit && (totalIsLowerBound || pageFloor < total),
		},
	}
})
