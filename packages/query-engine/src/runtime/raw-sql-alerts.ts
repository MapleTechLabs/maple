import { ceil, floor } from "@maple/math"
import { QueryEngineValidationError, type RawSqlValidationError } from "@maple/domain/http/query-engine"
import type { WarehouseQueryPathError } from "@maple/domain/http/warehouse-errors"
import {
	MAX_RAW_SQL_ALERT_GROUPS,
	MAX_RAW_SQL_GROUP_KEY_LENGTH,
	MAX_RAW_SQL_RESULT_ROWS,
} from "@maple/domain/raw-sql"
import { ENGINE_UNGROUPED_GROUP_KEY } from "@maple/query-client"
import { Number as Num, Effect, Result, Schema } from "effect"
import { alertWindowBucketSeconds, parseWarehouseDateTime } from "../datetime"
import type { AlertBucketSource, BucketGroupObs, QueryEngineWarehouse, QueryTenant } from "./ports"
import { makeExecuteRawSql, RAW_SQL_ROW_CAP_MESSAGE } from "./raw-sql"
import { normalizeBucket } from "./timeseries"

/**
 * Column convention for a raw-SQL alert query: a numeric `value`, plus optional
 * `group` (splits results into per-group observations, default `"all"`),
 * `samples` (the sample count, else 1 per row) and `bucket` (a timestamp from
 * `$__timeGroup(col)`; absent means the whole window is one bucket).
 */
const RawSqlAlertRowSchema = Schema.Struct({
	value: Schema.Unknown,
	group: Schema.optional(Schema.Unknown),
	samples: Schema.optional(Schema.Unknown),
	bucket: Schema.optional(Schema.Unknown),
})

/**
 * Validate raw-SQL alert rows into bucket observations. Pure: the first invalid
 * row (or the group cap) fails the whole set.
 */
export const rawSqlRowsToObs = (
	rows: ReadonlyArray<typeof RawSqlAlertRowSchema.Type>,
	windowStart: string,
): Result.Result<ReadonlyArray<BucketGroupObs>, QueryEngineValidationError> => {
	const obs: BucketGroupObs[] = []
	const seenGroups = new Set<string>()
	for (const row of rows) {
		const rawGroup = row.group
		const groupKey =
			typeof rawGroup === "string" && rawGroup.length > 0 ? rawGroup : ENGINE_UNGROUPED_GROUP_KEY
		if (groupKey.length > MAX_RAW_SQL_GROUP_KEY_LENGTH) {
			return Result.fail(
				new QueryEngineValidationError({
					message: "Invalid raw SQL alert query",
					details: [
						`Raw SQL alert group keys may contain at most ${MAX_RAW_SQL_GROUP_KEY_LENGTH} characters.`,
					],
				}),
			)
		}
		const numValue = row.value == null ? null : Number(row.value)
		const value = numValue != null && Number.isFinite(numValue) ? numValue : null
		const rawSamples = row.samples == null ? 1 : Number(row.samples)
		if (!Number.isFinite(rawSamples) || rawSamples < 0) {
			return Result.fail(
				new QueryEngineValidationError({
					message: "Invalid raw SQL alert query",
					details: ["Raw SQL alert samples must be finite and nonnegative."],
				}),
			)
		}
		if (!seenGroups.has(groupKey)) {
			if (seenGroups.size >= MAX_RAW_SQL_ALERT_GROUPS) {
				return Result.fail(
					new QueryEngineValidationError({
						message: "Invalid raw SQL alert query",
						details: [`Raw SQL alerts may return at most ${MAX_RAW_SQL_ALERT_GROUPS} groups.`],
					}),
				)
			}
			seenGroups.add(groupKey)
		}
		const timed = typeof row.bucket === "string" || row.bucket instanceof Date
		obs.push({
			// A query without `$__timeGroup` has no bucket column: the whole window
			// collapses into one synthetic bucket at its start. Normalize either way
			// — `windowStart` is a Tinybird datetime, and consumers key buckets
			// by `Date.parse`, which would read that space-separated form as local
			// time rather than UTC.
			bucket: normalizeBucket(timed ? row.bucket : windowStart),
			groupKey,
			value,
			sampleCount: value == null ? 0 : rawSamples,
			...(timed ? undefined : { untimed: true as const }),
		})
	}
	return Result.succeed(obs)
}

/**
 * A raw alert returns one row per group per window, so the row cap is a series cap over the
 * range: name how many series fit, and what else frees room.
 */
export const rawAlertRowCapDetail = (
	range: { readonly startTime: string; readonly endTime: string; readonly wholeRange?: boolean },
	granularitySeconds: number,
): string => {
	const spanMs = Num.subtract(
		parseWarehouseDateTime(range.endTime),
		parseWarehouseDateTime(range.startTime),
	)
	// A whole-range read keys every row at the start; otherwise the inclusive end can open one more bucket.
	const windows =
		range.wholeRange === true
			? 1
			: Num.increment(
					Num.ReducerMax.combine(
						1,
						ceil(Num.divideUnsafe(spanMs, Num.multiply(granularitySeconds, 1000))),
					),
				)
	const minutes = Num.divideUnsafe(granularitySeconds, 60)
	if (windows > MAX_RAW_SQL_RESULT_ROWS) {
		return `The query returned more than ${MAX_RAW_SQL_RESULT_ROWS} rows: even one series has up to ${windows} ${minutes}-minute windows over this range, so grouping cannot fit it. Use a shorter time range or a longer window_minutes.`
	}
	const series = Num.ReducerMin.combine(
		MAX_RAW_SQL_ALERT_GROUPS,
		floor(Num.divideUnsafe(MAX_RAW_SQL_RESULT_ROWS, windows)),
	)
	return `The query returned more than ${MAX_RAW_SQL_RESULT_ROWS} rows. With one row per group per ${minutes}-minute window (up to ${windows} windows here), at most ${series} series fit: fewer \`group\` values, or none. A query that returns several rows per group and window needs fewer still. A shorter time range or a longer window_minutes also fits more series.`
}

/**
 * The `raw_sql` arm of {@link computeAlertBuckets}, split out only because it
 * needs its own `makeExecuteRawSql` closure.
 *
 * `bucket` is optional: a query using `$__timeGroup(col)` returns one row per
 * bucket and previews as a real series, while one that doesn't returns a single
 * window aggregate and lands in one synthetic bucket. Reduction collapses across
 * buckets either way, so the scheduler sees the same scalar for both.
 *
 * `sampleCount` is forced to 0 whenever `value` is null so that
 * `hasData === sampleCount > 0` holds for raw rows exactly as it does for the
 * spec sources — downstream reduction derives `hasData` from the sample count alone,
 * so a `{value: null, samples: 1}` row would otherwise decode as "has data but
 * no scalar" rather than the no-data case the alert engine expects.
 */
export const computeRawSqlBuckets = Effect.fnUntraced(function* <T extends QueryTenant>(
	warehouse: QueryEngineWarehouse<T>,
	tenant: T,
	source: Extract<AlertBucketSource, { kind: "raw_sql" }>,
	range: { readonly startTime: string; readonly endTime: string; readonly wholeRange?: boolean },
) {
	const executeRawSql = makeExecuteRawSql<T, WarehouseQueryPathError | RawSqlValidationError>(warehouse)
	// The same rule `prepareAlertEvaluation` applies to a spec source, and it has
	// to stay the same rule: a raw-SQL rule whose `$__timeGroup` width disagreed
	// with its evaluation bucket would reduce over a different window than the one
	// it was saved with.
	const granularitySeconds = alertWindowBucketSeconds(source.windowMinutes)

	const { rows: rawRows } = yield* executeRawSql(tenant, {
		sql: source.sql,
		orgId: tenant.orgId,
		startTime: range.startTime,
		endTime: range.endTime,
		granularitySeconds,
		workload: "alert",
		context: "alertRawQuery",
		alertIntervalMinutes: source.intervalMinutes,
		wholeRange: range.wholeRange,
	}).pipe(
		Effect.catchTag("@maple/http/errors/RawSqlValidationError", (error) =>
			Effect.fail(
				new QueryEngineValidationError({
					message: "Invalid raw SQL alert query",
					details: [
						error.message === RAW_SQL_ROW_CAP_MESSAGE
							? rawAlertRowCapDetail(range, granularitySeconds)
							: error.message,
					],
				}),
			),
		),
	)

	const rows = yield* Schema.decodeUnknownEffect(Schema.Array(RawSqlAlertRowSchema))(rawRows).pipe(
		Effect.mapError(
			() =>
				new QueryEngineValidationError({
					message: "Invalid raw SQL alert query",
					details: ["Raw SQL alert queries must return a column named value."],
				}),
		),
	)

	return yield* Effect.fromResult(rawSqlRowsToObs(rows, range.startTime))
})
