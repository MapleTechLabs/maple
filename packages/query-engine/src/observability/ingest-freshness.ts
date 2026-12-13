import { Array as Arr, Effect, Number as Num, Option, Schema } from "effect"
import * as CH from "../ch"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "../datetime"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type { TimeRange } from "./types"

/** Trailing slice read for exact timestamps; older activity comes from the hourly usage rollup. */
const PROBE_MS = 3_600_000
/** Widest window the read is offered over. The hosted tool and the CLI share it, so neither narrows. */
export const INGEST_FRESHNESS_MAX_HOURS = Num.multiply(30, 24)
/** A newest event older than this, but inside the probe, reads as delayed. */
const RECEIVING_MAX_LAG_SECONDS = 600

export const INGEST_FRESHNESS_SIGNALS = ["traces", "logs", "metrics"] as const
export type IngestFreshnessSignal = (typeof INGEST_FRESHNESS_SIGNALS)[number]

export interface IngestFreshnessRow {
	readonly signal: IngestFreshnessSignal
	readonly status: "receiving" | "delayed" | "stalled" | "none"
	/** Exact newest timestamp within the probe window, when there was one. */
	readonly lastSeen?: string
	/** Seconds between `lastSeen` and the end of the window. */
	readonly lagSeconds?: number
	/** Start of the newest hour with data in the whole window, from the hourly usage rollup. */
	readonly lastHourWithData?: string
	/** Events (spans, log records, datapoints) received in the whole window. */
	readonly windowCount: number
}

export interface IngestFreshnessOutput {
	readonly timeRange: TimeRange
	/** The trailing slice of the window read for exact timestamps. */
	readonly probeWindow: TimeRange
	readonly signals: ReadonlyArray<IngestFreshnessRow>
}

const presenceRowSchema = Schema.Struct({
	signal: Schema.String,
	count: CH.CHNumber,
	firstSeen: Schema.String,
	lastSeen: Schema.String,
})

/** One signal's count and newest timestamp from a read; `None` when the read had no row for it. */
type Reading = Option.Option<{ readonly count: number; readonly lastSeen: string }>

export const freshnessRow = (
	signal: IngestFreshnessSignal,
	endMs: number,
	probe: Reading,
	history: Reading,
): IngestFreshnessRow => {
	const windowCount = Option.match(history, { onNone: () => 0, onSome: (row) => row.count })
	const lastHourWithData = Option.map(
		Option.filter(history, (row) => row.count > 0),
		(row) => row.lastSeen,
	)
	const hourField = Option.match(lastHourWithData, {
		onNone: () => undefined,
		onSome: (hour) => ({ lastHourWithData: hour }),
	})
	const probed = Option.filter(
		Option.map(
			Option.filter(probe, (row) => row.count > 0),
			(row) => ({ lastSeen: row.lastSeen, ms: parseWarehouseDateTime(row.lastSeen) }),
		),
		(row) => Number.isFinite(row.ms),
	)
	return Option.match(probed, {
		onSome: ({ lastSeen, ms }): IngestFreshnessRow => {
			const lagSeconds = Num.ReducerMax.combine(
				0,
				Num.round(Num.divideUnsafe(Num.subtract(endMs, ms), 1000), 0),
			)
			return {
				signal,
				status: lagSeconds <= RECEIVING_MAX_LAG_SECONDS ? "receiving" : "delayed",
				lastSeen,
				lagSeconds,
				...hourField,
				windowCount,
			}
		},
		onNone: (): IngestFreshnessRow => ({
			signal,
			status: Option.isSome(lastHourWithData) ? "stalled" : "none",
			...hourField,
			windowCount,
		}),
	})
}

/**
 * Newest received timestamp per signal for the executor's org. Exact in the last hour of
 * the window (minute-grained for traces), hour-grained before it.
 */
export const ingestFreshness = Effect.fn("Observability.ingestFreshness")(function* (input: {
	readonly timeRange: TimeRange
}) {
	const executor = yield* WarehouseExecutor
	yield* Effect.annotateCurrentSpan({ orgId: executor.orgId })
	const { startTime, endTime } = input.timeRange
	const endMs = parseWarehouseDateTime(endTime)
	const probeStart = formatWarehouseDateTime(
		Num.ReducerMax.combine(parseWarehouseDateTime(startTime), Num.subtract(endMs, PROBE_MS)),
	)
	const probeParams = { orgId: executor.orgId, startTime: probeStart, endTime }

	const [rollupProbe, logsProbe, history] = yield* Effect.all(
		[
			executor.compiledQuery(
				CH.compileUnion(CH.ingestFreshnessQuery(), probeParams, {
					rowSchema: CH.ingestFreshnessRowSchema,
				}),
				{ profile: "list", context: "ingestFreshness" },
			),
			executor.compiledQuery(
				CH.compile(CH.logsFreshnessQuery(), probeParams, { rowSchema: CH.ingestFreshnessRowSchema }),
				{ profile: "list", context: "logsFreshness" },
			),
			executor.compiledQuery(
				CH.compileUnion(
					CH.signalPresenceQuery(),
					{ orgId: executor.orgId, startTime, endTime },
					{ rowSchema: presenceRowSchema },
				),
				{ profile: "list", context: "ingestFreshnessSignalHistory" },
			),
		],
		{ concurrency: 3 },
	)
	const probe = [...rollupProbe, ...logsProbe]

	return {
		timeRange: { startTime, endTime },
		probeWindow: { startTime: probeStart, endTime },
		signals: Arr.map(INGEST_FRESHNESS_SIGNALS, (signal) =>
			freshnessRow(
				signal,
				endMs,
				Arr.findFirst(probe, (row) => row.signal === signal),
				Arr.findFirst(history, (row) => row.signal === signal),
			),
		),
	} satisfies IngestFreshnessOutput
})
