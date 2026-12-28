import { assert, it } from "@effect/vitest"
import { MAX_RAW_SQL_ALERT_GROUPS, MAX_RAW_SQL_GROUP_KEY_LENGTH } from "@maple/domain/raw-sql"
import { ENGINE_UNGROUPED_GROUP_KEY } from "@maple/query-client"
import { OrgId } from "@maple/domain"
import { RawSqlValidationError } from "@maple/domain/http/query-engine"
import { Array as Arr, Effect, Result, String as Str } from "effect"
import { RAW_SQL_ROW_CAP_MESSAGE } from "./raw-sql"
import { computeRawSqlChecks, rawSqlRowsToObs } from "./raw-sql-alerts"

const start = "2026-01-01 00:00:00"

it.effect("replays fewer checks at once when many groups pass the row cap", () =>
	Effect.gen(function* () {
		const asked: Array<number> = []
		const observations = yield* computeRawSqlChecks(
			{
				rawSqlQuery: (_, sql) => {
					const checks = Arr.fromIterable(Str.matchAll(/SELECT (\d+) AS maple_check/g)(sql))
					asked.push(checks.length)
					return checks.length > 3
						? Effect.fail(
								new RawSqlValidationError({
									code: "ResourceLimit",
									message: RAW_SQL_ROW_CAP_MESSAGE,
								}),
							)
						: Effect.succeed(
								Arr.map(checks, ([, at]) => ({
									maple_check: Number(at),
									group: "a",
									value: 1,
								})),
							)
				},
				compiledQuery: () => Effect.die("unused"),
				compiledQueryWithCapabilities: () => Effect.die("unused"),
			},
			{ orgId: OrgId.make("org_abc") },
			{
				kind: "raw_sql",
				sql: "SELECT ServiceName AS group, count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp) GROUP BY group",
				windowMinutes: 5,
				intervalMinutes: 1,
			},
			{ startTime: start, endTime: "2026-01-01 00:09:00", reducer: "identity" },
			60_000,
		)
		assert.deepStrictEqual(asked, [10, 3, 3, 3, 1])
		assert.lengthOf(Arr.dedupe(Arr.map(observations, ({ bucket }) => bucket)), 10)
	}),
)

it("raw SQL alert rows", () => {
	{
		// distinguishes a window aggregate from a timed sample and normalizes both to UTC
		const observations = Result.getOrThrow(
			rawSqlRowsToObs(
				[
					{ value: "12", group: "" },
					{ value: 0, samples: "8", group: "api", bucket: "2026-01-01 00:05:00" },
				],
				start,
			),
		)
		assert.deepStrictEqual(observations, [
			{
				bucket: "2026-01-01T00:00:00.000Z",
				groupKey: ENGINE_UNGROUPED_GROUP_KEY,
				value: 12,
				sampleCount: 1,
				untimed: true,
			},
			{ bucket: "2026-01-01T00:05:00.000Z", groupKey: "api", value: 0, sampleCount: 8 },
		])
	}
	{
		// clears samples for null and nonfinite values
		const rows = Arr.map([null, "NaN", Infinity], (value) => ({ value, samples: 5 }))
		const obs = Result.getOrThrow(rawSqlRowsToObs(rows, start))
		assert.deepStrictEqual(
			Arr.map(obs, (row) => [row.value, row.sampleCount]),
			[
				[null, 0],
				[null, 0],
				[null, 0],
			],
		)
	}

	// rejects the entire result when a later row has invalid samples
	for (const samples of [-1, "NaN", Infinity]) {
		const result = rawSqlRowsToObs([{ value: 1 }, { value: 2, samples }], start)
		assert.ok(Result.isFailure(result))
		assert.deepStrictEqual(result.failure.details, [
			"Raw SQL alert samples must be finite and nonnegative.",
		])
	}
	{
		// counts unique groups, allowing a repeated group at capacity
		const rows = Arr.makeBy(MAX_RAW_SQL_ALERT_GROUPS, (i) => ({ group: String(i), value: 1 }))
		assert.ok(Result.isSuccess(rawSqlRowsToObs([...rows, { group: "0", value: 2 }], start)))
		const result = rawSqlRowsToObs([...rows, { group: "extra", value: 2 }], start)
		assert.ok(Result.isFailure(result))
		assert.deepStrictEqual(result.failure.details, [
			`Raw SQL alerts may return at most ${MAX_RAW_SQL_ALERT_GROUPS} groups.`,
		])
	}
	{
		// limits the length of each group key
		const group = Str.repeat(MAX_RAW_SQL_GROUP_KEY_LENGTH)("a")
		assert.ok(Result.isSuccess(rawSqlRowsToObs([{ group, value: 1 }], start)))
		assert.ok(Result.isFailure(rawSqlRowsToObs([{ group: group + "b", value: 1 }], start)))
	}
})
