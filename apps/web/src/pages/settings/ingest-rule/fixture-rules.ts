/** The ingest rule editor's fixtures: saved rules, their counts, recent logs and the 24 hour count. */
import {
	V2IngestRule,
	V2IngestRulePreview,
	type V2IngestRulePreviewParams,
	V2IngestRuleStats,
} from "@maple/domain/http/v2"
import { Number as Num, DateTime, Array as Arr, Record as Rec, Schema } from "effect"
import type { LogSample, PreviewSignal, Samples } from "./preview"

const END_MS = Date.UTC(2026, 10, 23, 12)
const HOUR = 3_600_000
const decodeRule = Schema.decodeSync(V2IngestRule)

const rule = (
	id: string,
	name: string,
	position: number,
	signals: ReadonlyArray<"logs" | "traces" | "metrics">,
	action: V2IngestRule["action"],
	conditions: V2IngestRule["conditions"],
	enabled = true,
): V2IngestRule =>
	decodeRule({
		id,
		object: "ingest_rule",
		name,
		enabled,
		position,
		signals: [...signals],
		conditions: [...conditions],
		action,
		created_at: "2026-11-01T12:00:00.000Z",
		updated_at: "2026-11-01T12:00:00.000Z",
	})

export const DROP_DEBUG = rule(
	"irule_YofPTrK9782DWwcnXhpcCw",
	"Drop debug logs",
	0,
	["logs"],
	{ type: "drop", keep_percent: 0 },
	[{ field: "severity", op: "lt", value: "info" }],
)
export const SAMPLE_HEALTH = rule(
	"irule_ZofPTrK9782DWwcnXhpcCw",
	"Sample health checks",
	1,
	["traces", "logs"],
	{ type: "drop", keep_percent: 10 },
	[{ field: "attribute", key: "http.route", op: "in", values: ["/healthz", "/readyz"] }],
)
export const REDACT_EMAILS = rule(
	"irule_aofPTrK9782DWwcnXhpcCw",
	"Redact emails",
	2,
	["logs", "traces"],
	{
		type: "redact",
		keys: [],
		detectors: ["email"],
		patterns: [],
		scopes: ["attributes", "body"],
		method: "mask",
	},
	[],
)
export const DROP_LEGACY = rule(
	"irule_bofPTrK9782DWwcnXhpcCw",
	"Drop legacy cron spans",
	3,
	["traces"],
	{ type: "drop", keep_percent: 0 },
	[{ field: "service_name", op: "eq", value: "legacy-cron" }],
)

/** A day shape: quiet nights, a busy afternoon, deterministic per rule. */
const dayLoad = (hour: number, seed: number) =>
	Num.sum(
		Num.sum(
			0.35,
			Num.multiply(
				0.65,
				Num.ReducerMax.combine(
					0,
					Math.sin(
						Num.multiply(
							Num.multiply(
								Num.divideUnsafe(Num.subtract(Num.remainder(hour, 24), 6), 24),
								Math.PI,
							),
							2,
						),
					),
				),
			),
		),
		Num.divideUnsafe(Num.remainder(Num.multiply(hour, seed), 7), 40),
	)

type Cell = {
	matched: number
	dropped: number
	dropped_bytes: number
	redacted_values: number
	parse_failed: number
}
const scale = (cell: Cell, by: number): Cell => ({
	matched: Num.round(Num.multiply(cell.matched, by), 0),
	dropped: Num.round(Num.multiply(cell.dropped, by), 0),
	dropped_bytes: Num.round(Num.multiply(cell.dropped_bytes, by), 0),
	redacted_values: Num.round(Num.multiply(cell.redacted_values, by), 0),
	parse_failed: Num.round(Num.multiply(cell.parse_failed, by), 0),
})

/** Per hour at the peak, per signal. */
const PEAKS: ReadonlyArray<{ id: string; seed: number; signals: Record<string, Cell> }> = [
	{
		id: DROP_DEBUG.id,
		seed: 3,
		signals: {
			logs: {
				matched: 52_000,
				dropped: 52_000,
				dropped_bytes: 15_600_000,
				redacted_values: 0,
				parse_failed: 0,
			},
		},
	},
	{
		id: SAMPLE_HEALTH.id,
		seed: 5,
		signals: {
			traces: {
				matched: 9_000,
				dropped: 8_100,
				dropped_bytes: 3_900_000,
				redacted_values: 0,
				parse_failed: 0,
			},
			logs: {
				matched: 2_400,
				dropped: 2_160,
				dropped_bytes: 520_000,
				redacted_values: 0,
				parse_failed: 0,
			},
		},
	},
	{
		id: REDACT_EMAILS.id,
		seed: 2,
		signals: {
			logs: { matched: 1_800, dropped: 0, dropped_bytes: 0, redacted_values: 2_100, parse_failed: 0 },
			traces: { matched: 300, dropped: 0, dropped_bytes: 0, redacted_values: 310, parse_failed: 0 },
		},
	},
]

export const statsFor = (hours: number): V2IngestRuleStats => {
	// The window end is exclusive, so the last bucket is the hour before it.
	const lastHour = Num.decrement(Math.floor(Num.divideUnsafe(END_MS, HOUR)))
	const hourly = Arr.flatMap(PEAKS, (peak) =>
		Arr.makeBy(hours, (index) => {
			const hour = Num.sum(Num.increment(Num.subtract(lastHour, hours)), index)
			const by = dayLoad(hour, peak.seed)
			const cells = Arr.map(Rec.values(peak.signals), (cell) => scale(cell, by))
			return { id: peak.id, hour, cell: sum(cells) }
		}),
	)
	const rules = Arr.map(PEAKS, (peak) => {
		const signals = Arr.map(Rec.toEntries(peak.signals), ([signal, cell]) => ({
			signal,
			...scale(
				cell,
				Arr.reduce(
					Arr.makeBy(hours, (index) => dayLoad(Num.subtract(lastHour, index), peak.seed)),
					0,
					(a, b) => Num.sum(a, b),
				),
			),
		}))
		return { id: peak.id, ...sum(signals), signals }
	})
	return Schema.decodeUnknownSync(V2IngestRuleStats)({
		object: "ingest_rule_stats",
		start_time: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(END_MS, Num.multiply(hours, HOUR)))),
		end_time: DateTime.formatIso(DateTime.makeUnsafe(END_MS)),
		rules,
		signals: [],
		hourly: Arr.map(hourly, ({ id, hour, cell }) => ({
			id,
			bucket: DateTime.formatIso(DateTime.makeUnsafe(Num.multiply(hour, HOUR))),
			...cell,
		})),
	})
}

const sum = (cells: ReadonlyArray<Cell>): Cell =>
	Arr.reduce(
		cells,
		{ matched: 0, dropped: 0, dropped_bytes: 0, redacted_values: 0, parse_failed: 0 },
		(a, b) => ({
			matched: Num.sum(a.matched, b.matched),
			dropped: Num.sum(a.dropped, b.dropped),
			dropped_bytes: Num.sum(a.dropped_bytes, b.dropped_bytes),
			redacted_values: Num.sum(a.redacted_values, b.redacted_values),
			parse_failed: Num.sum(a.parse_failed, b.parse_failed),
		}),
	)

const log = (serviceName: string, severityText: string, severityNumber: number, body: string): LogSample => ({
	serviceName,
	body,
	severityNumber,
	severityText,
	traceId: "",
	logAttributes: {},
	resourceAttributes: {},
})
export const LOG_SAMPLES = [
	log("checkout", "DEBUG", 5, "cache warm for cart 81f2"),
	log("checkout", "DEBUG", 5, "retrying inventory lookup (attempt 2)"),
	log("checkout", "INFO", 9, "order placed by ana@example.com"),
	log("payments", "DEBUG", 5, "stripe webhook signature verified"),
	log("payments", "ERROR", 17, "payment failed: card declined"),
	log("api", "INFO", 9, "GET /v1/orders 200 in 42ms"),
	log("api", "DEBUG", 5, "pool size 12, idle 9"),
]

/** What the API would count for a draft over the last 24 hours. */
export const ESTIMATE = (keepPercent: number) => {
	const stored = 8_412_000
	const matched = 1_236_000
	const dropped = Num.round(Num.multiply(matched, Num.subtract(1, Num.divideUnsafe(keepPercent, 100))), 0)
	return Schema.decodeSync(V2IngestRulePreview)({
		object: "ingest_rule_preview",
		start_time: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(END_MS, Num.multiply(24, HOUR)))),
		end_time: DateTime.formatIso(DateTime.makeUnsafe(END_MS)),
		signals: [
			{
				signal: "logs",
				scanned_minutes: 1440,
				stored,
				matched,
				estimated_dropped: dropped,
				estimated_dropped_bytes: Num.multiply(dropped, 290),
				services: [
					{ service_name: "checkout", stored: 4_100_000, matched: 802_000 },
					{ service_name: "payments", stored: 2_300_000, matched: 301_000 },
					{ service_name: "api", stored: 2_012_000, matched: 133_000 },
				],
			},
		],
	})
}

/** The count for a draft: a drop rule keeps its share, every other rule drops nothing. */
export const estimateFor = (payload: V2IngestRulePreviewParams): V2IngestRulePreview =>
	ESTIMATE(payload.action.type === "drop" ? payload.action.keep_percent : 0)

export const RULE_LOGS: Samples = { _tag: "logs", rows: LOG_SAMPLES }

const parseLog = (serviceName: string, body: string): LogSample => ({
	serviceName,
	body,
	severityNumber: 0,
	severityText: "",
	traceId: "",
	logAttributes: {},
	resourceAttributes: {},
})

export const JSON_LOGS = [
	parseLog(
		"checkout",
		'{"level":"error","msg":"payment declined","order":{"id":"ord_8812","total":42.5},"ts":"2026-11-23T09:14:02.381Z"}',
	),
	parseLog(
		"checkout",
		'{"level":"info","msg":"order placed","order":{"id":"ord_8813","total":19},"ts":"2026-11-23T09:14:03.002Z"}',
	),
	parseLog("checkout", "{truncated: payload was cut off"),
	parseLog(
		"checkout",
		'{"level":"warn","msg":"retrying card network","attempt":2,"ts":"2026-11-23T09:14:04.517Z"}',
	),
]

export const ACCESS_LOGS = [
	parseLog(
		"edge",
		'203.0.113.9 - - [23/Nov/2026:09:14:02 +0000] "GET /api/orders?page=2 HTTP/1.1" 200 5123 "-" "curl/8.4.0"',
	),
	parseLog(
		"edge",
		'198.51.100.24 - ana [23/Nov/2026:09:14:03 +0000] "POST /api/checkout HTTP/2.0" 502 0 "https://shop.example.com/cart" "Mozilla/5.0"',
	),
	parseLog("edge", "upstream connect error or disconnect/reset before headers"),
	parseLog(
		"edge",
		'192.0.2.77 - - [23/Nov/2026:09:14:05 +0000] "GET /healthz HTTP/1.1" 200 2 "-" "kube-probe/1.31"',
	),
]

/** The parse labs' recent data: their logs, and no spans. */
export const parseSamples = (logs: ReadonlyArray<LogSample>, signal: PreviewSignal): Samples =>
	signal === "traces" ? { _tag: "traces", rows: [] } : { _tag: "logs", rows: logs }
