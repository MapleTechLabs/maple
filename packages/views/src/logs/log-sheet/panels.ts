import { formatWarehouseDateTime, formatWarehouseDateTimeMs } from "@maple/query-client"
import { snapTimestamp } from "@maple/web-data/lib/time-range"
import { computeTraceTimeWindow } from "@maple/web-data/lib/trace-time-window"
import { TraceId } from "@maple/domain"
import { Number as Num, DateTime, Option, Schema, Array as Arr, String as Str } from "effect"
import { LogRecord } from "@maple/views/kit/logs/log-row-view"
import { LogsRequest } from "../log-source"

// The reads behind the trace timeline and the context panel, sent while their panel is on show,
// through `LogSource`.

const CONTEXT_SIZE = 25
const CONTEXT_WINDOW_MS = Num.multiply(Num.multiply(60, 60), 1000)
export const TRACE_LOG_LIMIT = 200
const INSTANCE_KEYS = ["k8s.pod.name", "service.instance.id"] as const
const WAREHOUSE_DATETIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,9})?$/

const InstanceAttribute = Schema.Struct({ key: Schema.String, value: Schema.String })
export type InstanceAttribute = typeof InstanceAttribute.Type

export const Side = Schema.Literals(["before", "after"])
export type Side = typeof Side.Type

/** `instanceAttribute`: the most specific resource attribute that names one running instance. */
export const instanceAttribute = (log: LogRecord): InstanceAttribute | undefined => {
	return Option.getOrUndefined(
		Option.map(
			Arr.findFirst(INSTANCE_KEYS, (candidate) => (log.resourceAttributes[candidate] ?? "") !== ""),
			(key) => ({ key, value: log.resourceAttributes[key] ?? "" }),
		),
	)
}

/** `contextKey`: the record hash when the row has one, else timestamp, span and body. */
export const contextKey = (log: LogRecord): string =>
	log.recordIdentity ?? `${log.exactTimestamp}|${log.spanId ?? ""}|${log.body}`

export const timestampMs = (timestamp: string): number =>
	Option.getOrUndefined(
		DateTime.make(Str.includes("T")(timestamp) ? timestamp : `${Str.replace(" ", "T")(timestamp)}Z`),
	)?.epochMilliseconds ?? Number.NaN

/** `applyGlobalNamespace(data, "top")`: the pin is the only namespace filter. */
const pinned = (pinnedNamespace: string | null): Pick<LogsRequest, "namespaces"> =>
	pinnedNamespace === null ? {} : { namespaces: [pinnedNamespace] }

/** 25 logs each side within an hour; both sides include this instant. */
export const contextInput = (
	log: LogRecord,
	instance: InstanceAttribute | undefined,
	side: Side,
	pinnedNamespace: string | null,
): LogsRequest | undefined => {
	const ms = timestampMs(log.timestamp)
	if (Number.isNaN(ms)) return undefined
	const at = WAREHOUSE_DATETIME.test(log.exactTimestamp)
		? log.exactTimestamp
		: formatWarehouseDateTimeMs(ms)
	const service: LogsRequest = {
		services: [log.serviceName],
		limit: Num.increment(CONTEXT_SIZE),
		...pinned(pinnedNamespace),
	}
	const shared: LogsRequest =
		instance === undefined
			? service
			: {
					...service,
					resourceAttributeFilters: [{ key: instance.key, value: instance.value, mode: "equals" }],
				}
	return side === "before"
		? {
				...shared,
				startTime: snapTimestamp(formatWarehouseDateTime(Num.subtract(ms, CONTEXT_WINDOW_MS))),
				endTime: at,
			}
		: {
				...shared,
				startTime: at,
				endTime: snapTimestamp(formatWarehouseDateTime(Num.sum(ms, CONTEXT_WINDOW_MS))),
				order: "asc" as const,
			}
}

/** `mergeLogContext`: the selected log between its neighbours, oldest first, deduped by identity. */
export const mergeLogContext = (
	selected: LogRecord,
	beforeDesc: ReadonlyArray<LogRecord>,
	afterAsc: ReadonlyArray<LogRecord>,
): ReadonlyArray<LogRecord> => {
	const seen = new Set([contextKey(selected)])
	const unique = (rows: ReadonlyArray<LogRecord>) =>
		Arr.filter(rows, (row) => {
			const key = contextKey(row)
			if (seen.has(key)) return false
			seen.add(key)
			return true
		})
	const before = Arr.reverse(unique(beforeDesc).slice(0, CONTEXT_SIZE))
	const after = unique(afterAsc).slice(0, CONTEXT_SIZE)
	return [...before, selected, ...after]
}

/** The trace's window as the request sends it: whole-second bounds snapped to 15 s. */
export const traceWindow = (timestamp: string) => {
	const window = computeTraceTimeWindow(timestamp)
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(window), (window) => ({
			startTime: snapTimestamp(window.startTime),
			endTime: snapTimestamp(window.endTime),
		})),
	)
}

export const traceLogsInput = (
	traceId: TraceId,
	timestamp: string,
	pinnedNamespace: string | null,
): LogsRequest => ({
	traceId,
	limit: TRACE_LOG_LIMIT,
	...traceWindow(timestamp),
	...pinned(pinnedNamespace),
})
