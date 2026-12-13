// Local service-map rollup. Seals completed hours of `service_map_edges_hourly`
// from raw spans, as `ServiceMapRollupService` does in cloud; nothing else
// fills that table, so without it every complete hour drops off the map.

import { floor } from "@maple/math"
import * as CH from "@maple/query-engine/ch"
import {
	Number as Num,
	DateTime,
	Clock,
	Duration,
	Effect,
	Option,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import type { Chdb } from "./chdb"
import { decodeJsonEachRow } from "./chdb-rows"
import { LOCAL_ORG_ID } from "@maple/query-engine/local"

const HOUR_MS = CH.SERVICE_MAP_ROLLUP_HOUR_MS

/** Lets exporters flush spans buffered while the server was down before hours seal. */
export const ROLLUP_INITIAL_DELAY = Duration.seconds(60)
/** An hour seals only this long after it ends, so late export batches land in it first. */
export const ROLLUP_SETTLE_MS = Num.multiply(2, 60_000)
export const ROLLUP_INTERVAL = Duration.minutes(5)
/** Faster cadence while startup catch-up still has hours left. */
export const ROLLUP_CATCH_UP_INTERVAL = Duration.seconds(30)
/** chDB blocks the JS thread, so one tick joins at most this many hours. */
export const MAX_HOURS_PER_TICK = 12
/** Startup catch-up never reaches further back than this. */
export const CATCH_UP_MAX_HOURS = Num.multiply(7, 24)

export class LocalServiceMapRollupError extends Schema.TaggedError<LocalServiceMapRollupError>()(
	"@maple/cli/LocalServiceMapRollupError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

/** The server's admission gate; `null` means maintenance or shutdown holds it. */
export interface RollupAdmission {
	readonly enter: () => (() => void) | null
}

export interface LocalServiceMapRollupDeps {
	readonly db: Pick<Chdb, "query" | "exec">
	readonly gate: RollupAdmission
	readonly isRetiredDay: (rangeDate: string) => boolean
}

/** Catch-up progress for one server lifetime; hours below the cursor are pending. */
export interface LocalServiceMapRollupState {
	catchUp: { cursorMs: number; floorMs: number } | undefined
}

export interface LocalServiceMapRollupTick {
	readonly hoursRolledUp: number
	readonly catchUpPending: boolean
	readonly admitted: boolean
}

const EDGE_COLUMNS = Arr.join(
	[
		"OrgId",
		"Hour",
		"SourceService",
		"TargetService",
		"DeploymentEnv",
		"CallCount",
		"ErrorCount",
		"DurationSumMs",
		"MaxDurationMs",
		"SampledSpanCount",
		"UnsampledSpanCount",
		"SampleRateSum",
	],
	", ",
)

const RESOLUTION_COLUMNS = Arr.join(
	["OrgId", "Hour", "SourceService", "ParentServerAddress", "ResolvedTargetService", "DeploymentEnv"],
	", ",
)

const describe = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

const fail = (message: string) => (cause: unknown) =>
	new LocalServiceMapRollupError({ message: `${message}: ${describe(cause)}`, cause })

/** The compiled SELECT without its trailing `FORMAT`, ready to nest or re-format. */
const selectBody = <A, E>(
	compiled: Effect.Effect<{ readonly sql: string } & A, E>,
	label: string,
): Effect.Effect<string, LocalServiceMapRollupError> =>
	compiled.pipe(
		Effect.mapBoth({
			onFailure: fail(`compile ${label}`),
			onSuccess: (query) => Str.replace(/\s+FORMAT\s+\w+\s*$/, "")(query.sql),
		}),
	)

const runQuery = (db: LocalServiceMapRollupDeps["db"], sql: string, label: string) =>
	Effect.try({ try: () => db.query(`${sql}\nFORMAT JSONEachRow`), catch: fail(label) })

const runExec = (db: LocalServiceMapRollupDeps["db"], sql: string, label: string) =>
	Effect.try({ try: () => db.exec(sql), catch: fail(label) })

const decodeHourRows = decodeJsonEachRow(Schema.Struct({ hourTs: CH.CHNumber }))
const decodePresenceRows = decodeJsonEachRow(
	Schema.Struct({ signal: Schema.String, firstSeen: Schema.String }),
)

const decodeRows = <A>(decode: (text: string) => A, text: string, label: string) =>
	Effect.try({ try: () => decode(text), catch: fail(`decode ${label}`) })

const hourFloor = (ms: number): number => Num.multiply(floor(Num.divideUnsafe(ms, HOUR_MS)), HOUR_MS)

const utcDate = (hourMs: number): string => Str.slice(0, 10)(DateTime.formatIso(DateTime.makeUnsafe(hourMs)))

/** Start of the first hour with traces since `sinceMs`, read from the hourly usage rollup. */
const firstTraceHourMs = (db: LocalServiceMapRollupDeps["db"], sinceMs: number, nowMs: number) =>
	Effect.gen(function* () {
		const sql = yield* selectBody(
			CH.compileUnion(
				CH.signalPresenceQuery(),
				CH.serviceMapRollupWindowParams(LOCAL_ORG_ID, sinceMs, nowMs),
			),
			"signal presence",
		)
		const presenceText = yield* runQuery(db, sql, "signal presence")
		const rows = yield* decodeRows(decodePresenceRows, presenceText, "presence")
		const parsed = Option.match(
			Arr.findFirst(rows, (row) => row.signal === "traces"),
			{
				onNone: () => Number.NaN,
				onSome: (row) => Date.parse(`${Str.replace(" ", "T")(row.firstSeen)}Z`),
			},
		)
		return Number.isFinite(parsed) && parsed >= sinceMs ? hourFloor(parsed) : undefined
	})

/** Hour starts (Unix seconds) already sealed in `service_map_edges_hourly`. */
const sealedHours = (db: LocalServiceMapRollupDeps["db"], oldestHourMs: number, currentHourMs: number) =>
	Effect.gen(function* () {
		const sql = yield* selectBody(
			CH.serviceMapEdgesExistingHoursSQL(
				CH.serviceMapRollupWindowParams(LOCAL_ORG_ID, oldestHourMs, currentHourMs),
			),
			"existing hours",
		)
		const text = yield* runQuery(db, sql, "existing hours")
		const hourRows = yield* decodeRows(decodeHourRows, text, "existing hours")
		return CH.serviceMapHourSet(hourRows)
	})

/** The INSERTs that seal one hour from raw spans: resolutions, then edges (the seal). */
export const serviceMapRollupInserts = (hourMs: number) =>
	Effect.gen(function* () {
		const params = CH.serviceMapRollupHourParams(LOCAL_ORG_ID, hourMs)
		const resolutions = yield* selectBody(CH.serviceMapResolutionsRollupSQL(params), "resolutions")
		const edges = yield* selectBody(CH.serviceMapEdgesRollupSQL(params), "edges")
		return [
			`INSERT INTO service_address_resolutions_hourly (${RESOLUTION_COLUMNS}) SELECT ${RESOLUTION_COLUMNS} FROM (${resolutions})`,
			`INSERT INTO service_map_edges_hourly_ingest (${EDGE_COLUMNS}) SELECT ${EDGE_COLUMNS} FROM (${edges})`,
		] as const
	})

/**
 * Roll up one hour inside the admission gate. Resolutions are written first and
 * the edges (the seal) last, so a failure leaves the hour unsealed and the next
 * tick redoes both; the resolutions table is a ReplacingMergeTree.
 */
const rollupHour = (
	deps: LocalServiceMapRollupDeps,
	hourMs: number,
): Effect.Effect<boolean, LocalServiceMapRollupError> =>
	Effect.acquireUseRelease(
		Effect.sync(() => deps.gate.enter()),
		(leave) =>
			leave === null
				? Effect.succeed(false)
				: Effect.gen(function* () {
						const [resolutions, edges] = yield* serviceMapRollupInserts(hourMs)
						yield* runExec(deps.db, resolutions, "insert address resolutions")
						yield* runExec(deps.db, edges, "insert service map edges")
						return true
					}),
		(leave) => Effect.sync(() => leave?.()),
	)

interface RollupProgress {
	readonly hoursRolledUp: number
	readonly admitted: boolean
	readonly cursorMs: number
}

/**
 * One tick: every unsealed completed hour of the trailing lookback window, then
 * startup catch-up hours below it, newest first, at most `MAX_HOURS_PER_TICK`.
 * Sealed hours and retired UTC days are skipped, so a rerun is a no-op.
 */
export const runLocalServiceMapRollupTick = (
	deps: LocalServiceMapRollupDeps,
	state: LocalServiceMapRollupState,
	nowMs: number,
): Effect.Effect<LocalServiceMapRollupTick, LocalServiceMapRollupError> =>
	Effect.gen(function* () {
		const currentHourMs = hourFloor(Num.subtract(nowMs, ROLLUP_SETTLE_MS))
		const steadyOldest = Num.subtract(
			currentHourMs,
			Num.multiply(CH.SERVICE_MAP_ROLLUP_LOOKBACK_HOURS, HOUR_MS),
		)
		if (state.catchUp === undefined) {
			const limit = Num.subtract(currentHourMs, Num.multiply(CATCH_UP_MAX_HOURS, HOUR_MS))
			const first = yield* firstTraceHourMs(deps.db, limit, nowMs)
			state.catchUp = {
				cursorMs: steadyOldest,
				floorMs: Num.ReducerMin.combine(steadyOldest, first ?? steadyOldest),
			}
		}
		const catchUp = state.catchUp
		const chunkStart = Num.ReducerMax.combine(
			catchUp.floorMs,
			Num.subtract(catchUp.cursorMs, Num.multiply(MAX_HOURS_PER_TICK, HOUR_MS)),
		)
		const oldest = Num.ReducerMin.combine(steadyOldest, chunkStart)
		const sealed = yield* sealedHours(deps.db, oldest, currentHourMs)
		const missing = Arr.filter(
			CH.serviceMapRollupMissingHours(CH.serviceMapRollupCandidateHours(oldest, currentHourMs), sealed),
			(hourMs) => !deps.isRetiredDay(utcDate(hourMs)),
		)
		const steady = Arr.filter(missing, (hourMs) => hourMs >= steadyOldest).reverse()
		const pending = Arr.filter(
			missing,
			(hourMs) => hourMs >= chunkStart && hourMs < catchUp.cursorMs,
		).reverse()
		const work = [...steady, ...pending].slice(0, MAX_HOURS_PER_TICK)

		// Once an hour is refused admission, the remaining hours are skipped.
		const progress = yield* Effect.reduce(
			work,
			(): RollupProgress => ({ hoursRolledUp: 0, admitted: true, cursorMs: catchUp.cursorMs }),
			(acc, hourMs): Effect.Effect<RollupProgress, LocalServiceMapRollupError> =>
				acc.admitted
					? rollupHour(deps, hourMs).pipe(
							Effect.flatMap((rolled): Effect.Effect<RollupProgress> =>
								rolled
									? // Let queued ingest and queries run between hours.
										Effect.as(Effect.sleep(Duration.millis(1)), {
											hoursRolledUp: Num.increment(acc.hoursRolledUp),
											admitted: true,
											cursorMs: hourMs < catchUp.cursorMs ? hourMs : acc.cursorMs,
										})
									: Effect.succeed({ ...acc, admitted: false }),
							),
						)
					: Effect.succeed(acc),
		)
		const { hoursRolledUp, admitted } = progress
		// The whole chunk was handled (rolled up, sealed, or retired): move past it.
		const cursorMs =
			admitted && work.length === Num.sum(steady.length, pending.length)
				? chunkStart
				: progress.cursorMs
		state.catchUp = { ...catchUp, cursorMs }
		return { hoursRolledUp, admitted, catchUpPending: cursorMs > catchUp.floorMs }
	})

/** Runs shortly after start, then every `ROLLUP_INTERVAL` (faster while catching up). */
export const localServiceMapRollupLoop = (deps: LocalServiceMapRollupDeps): Effect.Effect<never> =>
	Effect.gen(function* () {
		const state: LocalServiceMapRollupState = { catchUp: undefined }
		yield* Effect.sleep(ROLLUP_INITIAL_DELAY)
		return yield* Clock.currentTimeMillis.pipe(
			Effect.flatMap((nowMs) => runLocalServiceMapRollupTick(deps, state, nowMs)),
			Effect.tap((result) =>
				result.hoursRolledUp > 0
					? Effect.logDebug(`service map rollup sealed ${result.hoursRolledUp} hour(s)`)
					: Effect.void,
			),
			Effect.catchTag("@maple/cli/LocalServiceMapRollupError", (error) =>
				Effect.as(Effect.logWarning(`service map rollup failed: ${error.message}`), undefined),
			),
			Effect.flatMap((tick) =>
				Effect.sleep(tick?.catchUpPending ? ROLLUP_CATCH_UP_INTERVAL : ROLLUP_INTERVAL),
			),
			Effect.forever,
		)
	})
