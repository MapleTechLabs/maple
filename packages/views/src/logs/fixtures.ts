/**
 * Log views on fixture data, for parity baselines, tests and lab entries in both apps: rows,
 * facets, volume, the Columns picker's keys, patterns and a trace's spans, all inside `WINDOW`.
 */
import { SpanId, TraceId } from "@maple/domain"
import { Number as Num, Array as Arr, Schema, String as Str } from "effect"
import type { LogRecord } from "../kit/logs/log-row-view"
import type { LogAttributeKey, LogFacets, LogPatterns, LogVolumeBucket, TraceSpans } from "./log-source"

/** The window every fixture read is for: twelve hours to noon UTC. */
export const FIXTURE_WINDOW = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" }
/** The clock the fixtures were read at. */
export const FIXTURE_NOW_MS = Date.UTC(2026, 9, 1, 12)

export const FIXTURE_TRACE_ID = Schema.decodeSync(TraceId)("4bf92f3577b34da6a3ce929d0e0e4736")
export const FIXTURE_SPAN_ID = Schema.decodeSync(SpanId)("00f067aa0ba902b7")

const SEVERITIES = [
	{ text: "INFO", number: 9 },
	{ text: "WARN", number: 13 },
	{ text: "INFO", number: 9 },
	{ text: "DEBUG", number: 5 },
	{ text: "INFO", number: 9 },
] as const

/** A plain request log at `index` seconds before 11:59:59, by severity in a fixed rotation. */
export const fixtureLog = (index: number): LogRecord => {
	const second = Str.padStart(2, "0")(String(Num.subtract(59, Num.remainder(index, 60))))
	const minute = Str.padStart(2, "0")(String(Num.subtract(59, Math.floor(Num.divideUnsafe(index, 60)))))
	const severity = Arr.getUnsafe(SEVERITIES, Num.remainder(index, SEVERITIES.length))
	return {
		timestamp: `2026-10-01T11:${minute}:${second}.000Z`,
		exactTimestamp: `2026-10-01 11:${minute}:${second}.000000000`,
		severityText: severity.text,
		severityNumber: severity.number,
		serviceName: Num.remainder(index, 3) === 0 ? "checkout" : "storefront",
		body: `GET /cart/${index} 200`,
		traceId: undefined,
		spanId: undefined,
		logAttributes: { "http.route": "/cart/:id" },
		resourceAttributes: { "deployment.environment.name": "production" },
	}
}

/** An error inside a trace, on a host: every tab of the sheet has something to show. */
export const FIXTURE_ERROR_LOG: LogRecord = {
	timestamp: "2026-10-01T11:58:30.023Z",
	exactTimestamp: "2026-10-01 11:58:30.023412000",
	severityText: "ERROR",
	severityNumber: 17,
	serviceName: "checkout",
	body: "PaymentError: card declined\n    at charge (payments.ts:42)\n    at checkout (cart.ts:118)",
	traceId: FIXTURE_TRACE_ID,
	spanId: FIXTURE_SPAN_ID,
	scopeName: "checkout.payments",
	scopeVersion: "2.3.1",
	logAttributes: {
		"exception.type": "PaymentError",
		"exception.message": "card declined",
		"http.route": "/api/checkout",
		"http.status_code": "402",
	},
	resourceAttributes: {
		"host.name": "web-1",
		"k8s.pod.name": "checkout-7d9f8-x2k4l",
		"deployment.environment.name": "production",
		"service.namespace": "shop",
	},
}

/**
 * An OTel event as its detail read returns it: named, first seen 4.2 s after it happened, and cut
 * at its SDK's attribute limit.
 */
export const FIXTURE_EVENT_LOG: LogRecord = {
	timestamp: "2026-10-01T11:57:12.250Z",
	exactTimestamp: "2026-10-01 11:57:12.250000000",
	severityText: "INFO",
	severityNumber: 9,
	serviceName: "checkout",
	body: "Order ord_1042 placed",
	traceId: undefined,
	spanId: undefined,
	scopeName: "checkout.orders",
	scopeVersion: "1.4.0",
	logAttributes: {
		"event.name": "checkout.order.placed",
		"order.id": "ord_1042",
		"order.total": "129.90",
	},
	resourceAttributes: {
		"host.name": "web-1",
		"deployment.environment.name": "production",
		"service.namespace": "shop",
	},
	eventName: "checkout.order.placed",
	observedTimestamp: "2026-10-01 11:57:16.450000000",
	droppedAttributesCount: 3,
}

const EVENT_NAMES = ["checkout.order.placed", "cart.item.added", "feature_flag.evaluation"] as const

/** `count` OTel events as the list read returns them: the name rides in the attributes. */
export const fixtureEventLogs = (count: number): ReadonlyArray<LogRecord> =>
	Arr.map(Arr.range(0, Num.decrement(count)), (index) => {
		const name = Arr.getUnsafe(EVENT_NAMES, Num.remainder(index, EVENT_NAMES.length))
		return {
			...fixtureLog(index),
			severityText: "INFO",
			severityNumber: 9,
			serviceName: "checkout",
			body: name === "feature_flag.evaluation" ? "" : `${name} ord_${Num.sum(1000, index)}`,
			logAttributes: { "event.name": name, "order.id": `ord_${Num.sum(1000, index)}` },
		}
	})

/** `count` rows newest first, the error log third when `withError`. */
export const fixtureLogs = (count: number, withError = true): ReadonlyArray<LogRecord> => {
	const rows = Arr.map(Arr.range(0, Num.decrement(count)), fixtureLog)
	return withError && count > 3 ? [...Arr.take(rows, 2), FIXTURE_ERROR_LOG, ...Arr.drop(rows, 2)] : rows
}

export const FIXTURE_FACETS: LogFacets = {
	services: [
		{ name: "storefront", count: 812 },
		{ name: "checkout", count: 403 },
	],
	severities: [
		{ name: "INFO", count: 1_020 },
		{ name: "WARN", count: 141 },
		{ name: "ERROR", count: 37 },
		{ name: "DEBUG", count: 17 },
	],
	deploymentEnvs: [{ name: "production", count: 1_215 }],
	namespaces: [{ name: "shop", count: 1_215 }],
	eventNames: [
		{ name: "checkout.order.placed", count: 96 },
		{ name: "cart.item.added", count: 58 },
		{ name: "feature_flag.evaluation", count: 12 },
	],
}

export const FIXTURE_ATTRIBUTE_KEYS: ReadonlyArray<LogAttributeKey> = [
	{ name: "http.route", count: 1_100 },
	{ name: "http.status_code", count: 980 },
	{ name: "exception.type", count: 37 },
]

/** Three hours of buckets an hour apart, before the window's end. */
export const FIXTURE_VOLUME: ReadonlyArray<LogVolumeBucket> = [
	{ bucket: "2026-10-01 09:00:00", counts: { INFO: 310, WARN: 40, ERROR: 9 } },
	{ bucket: "2026-10-01 10:00:00", counts: { INFO: 352, WARN: 51, ERROR: 12, DEBUG: 17 } },
	{ bucket: "2026-10-01 11:00:00", counts: { INFO: 358, WARN: 50, ERROR: 16 } },
]

export const FIXTURE_PATTERNS: LogPatterns = {
	patterns: [
		{
			template: "GET /cart/<*> 200",
			count: 812,
			sample: "GET /cart/41 200",
			severityCounts: { INFO: 812 },
			serviceCounts: { storefront: 812 },
		},
		{
			template: "PaymentError: card declined",
			count: 37,
			sample: "PaymentError: card declined",
			severityCounts: { ERROR: 37 },
			serviceCounts: { checkout: 37 },
		},
	],
	totalSampled: 849,
	isTruncated: false,
}

/** The fixture trace: the error log's span and its parent. */
export const FIXTURE_TRACE_SPANS: TraceSpans = {
	traceStartTime: "2026-10-01 11:58:29.900000000",
	spanNames: [
		{ spanId: "a1b2c3d4e5f60718", spanName: "POST /api/checkout" },
		{ spanId: FIXTURE_SPAN_ID, spanName: "payments.charge" },
	],
}

/** The trace's logs, oldest first, the error log among them. */
export const FIXTURE_TRACE_LOGS: ReadonlyArray<LogRecord> = [
	{
		...fixtureLog(90),
		timestamp: "2026-10-01T11:58:29.950Z",
		exactTimestamp: "2026-10-01 11:58:29.950000000",
		serviceName: "checkout",
		body: "charging card",
		traceId: FIXTURE_TRACE_ID,
		spanId: FIXTURE_SPAN_ID,
	},
	FIXTURE_ERROR_LOG,
]
