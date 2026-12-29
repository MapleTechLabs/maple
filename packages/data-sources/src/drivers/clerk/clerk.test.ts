import { expect, it } from "@effect/vitest"
import type { ResourceMeasure } from "@maple/domain/data-sources"
import { DateTime, Array as Arr, Effect, String as Str } from "effect"
import { DAY_MS, END_MS, START_MS, SECRET, budget, prepare, request, run } from "./clerk.test-support"
import { makeFakeClerk, seedClerkUsers } from "./testing"

// Keep the immutable rows across runs, but give each request its own call history.
// The small set includes 300 users before the window and 10 signups per day inside it.
const users = seedClerkUsers(600, START_MS - 30 * DAY_MS, END_MS)
const seeded = () => makeFakeClerk({ secretKey: SECRET, users })
// 400 signups per day exceed the scan limit. Avoid filtering another 12,000
// out-of-window users on each of the 31 count calls.
const busyWindow = seedClerkUsers(12_000, START_MS, END_MS)
const crowded = () => makeFakeClerk({ secretKey: SECRET, users: busyWindow })
const HOURLY = request({ window: { startMs: START_MS, endMs: END_MS, granularitySeconds: 3600 } })
const SIGNUPS_PER_DAY = {
	_tag: "resource",
	resource: "users",
	measure: { fn: "count" },
	groupBy: { time: "created_at" },
} as const

it.effect("Clerk count plans", () =>
	Effect.gen(function* () {
		{
			// charts signups per day by reading a small total once instead of counting each day
			const fake = seeded()
			const { summary, table } = yield* run(fake, SIGNUPS_PER_DAY)
			expect(summary).toMatchObject({ strategy: "count", calls: 31 })
			expect(Arr.map(fake.calls, (c) => c.path)).toEqual(["/users/count", "/users"])
			expect(table.columns).toEqual([
				{ name: "bucket", type: "timestamp" },
				{ name: "count", type: "number" },
			])
			expect(table.rows).toHaveLength(30)
			expect(table.rows[0]).toEqual({
				bucket: DateTime.formatIso(DateTime.makeUnsafe(START_MS)),
				count: 10,
			})
			expect(Arr.every(table.rows, (row) => row.count === 10)).toBe(true)
		}
		{
			// counts each day with one total call per day when too many users match to read
			const fake = crowded()
			const { table } = yield* run(fake, SIGNUPS_PER_DAY)
			expect(Arr.map(fake.calls, (c) => c.path)).toEqual(Arr.replicate("/users/count", 31))
			expect(table.rows).toHaveLength(30)
			expect(Arr.every(table.rows, (row) => row.count === 400)).toBe(true)
		}
		{
			// answers an hourly chart over 30 days by reading the few matching users
			const fake = seeded()
			const { table } = yield* run(fake, SIGNUPS_PER_DAY, HOURLY)
			expect(fake.calls).toHaveLength(2)
			expect(table.rows).toHaveLength(720)
			expect(Arr.reduce(table.rows, 0, (sum, row) => sum + Number(row.count))).toBe(300)
		}
		{
			// refuses an hourly chart after one call when neither plan fits, and says how to fix it
			const fake = crowded()
			const error = yield* Effect.flip(run(fake, SIGNUPS_PER_DAY, HOURLY))
			expect(fake.calls).toHaveLength(1)
			expect(error._tag).toBe("@maple/data-sources/Limit")
			expect(error.message).toContain("720 API calls")
			expect(error.message).toContain("group by day instead of hour")
		}
		{
			// counts all users with one call
			const fake = seeded()
			const { table } = yield* run(fake, {
				_tag: "resource",
				resource: "users",
				measure: { fn: "count" },
				filters: [{ field: "created_at", op: "gte", value: 0 }],
			})
			expect(table.rows).toEqual([{ count: 600 }])
			expect(fake.calls).toHaveLength(1)
		}
		{
			// a filter on the grouped timestamp narrows the window, for every measure and plan
			const days = (measure: ResourceMeasure, value: number) =>
				Effect.map(
					run(seeded(), {
						_tag: "resource",
						resource: "users",
						measure,
						groupBy: { time: "created_at" },
						filters: [{ field: "created_at", op: "gte", value }],
					}),
					({ table }) =>
						Arr.map(table.rows, (row) => [row.bucket, row.count ?? row.count_distinct_id]),
				)
			const lastDay = END_MS - DAY_MS
			const counted = yield* days({ fn: "count" }, 0)
			expect(counted).toHaveLength(30)
			expect(yield* days({ fn: "count_distinct", field: "id" }, 0)).toEqual(counted)
			const narrowed = yield* days({ fn: "count" }, lastDay)
			expect(Arr.filter(narrowed, ([, users]) => users !== 0)).toEqual(Arr.takeRight(counted, 1))
			expect(yield* days({ fn: "count_distinct", field: "id" }, lastDay)).toEqual(narrowed)
		}
		{
			// refuses a per-day history of last_active_at and says what is answerable
			const error = yield* Effect.flip(
				prepare({
					_tag: "resource",
					resource: "users",
					measure: { fn: "count" },
					groupBy: { time: "last_active_at" },
				}),
			)
			expect(error._tag).toBe("@maple/data-sources/Validation")
			expect(error.message).toContain("most recent value")
			expect(error.message).toContain("within_window")
		}
	}),
)

it.effect("Clerk budgets and failures", () =>
	Effect.gen(function* () {
		{
			// stops calling once Maple's share of the rate limit is spent
			const fake = crowded()
			const { state, context } = budget(12)
			const error = yield* Effect.flip(run(fake, SIGNUPS_PER_DAY, request(), context))
			expect(error._tag).toBe("@maple/data-sources/RateLimited")
			expect(fake.calls.length).toBe(state.spent)
			expect(fake.calls.length).toBeLessThanOrEqual(12)
		}
		{
			// maps Clerk's 429 to RateLimited with Retry-After
			const fake = makeFakeClerk({ secretKey: SECRET, users: [], throttleAfter: 0 })
			const error = yield* Effect.flip(run(fake, SIGNUPS_PER_DAY))
			expect(error).toMatchObject({
				_tag: "@maple/data-sources/RateLimited",
				retryAfterSeconds: 7,
				limitedBy: "source",
			})
		}
		{
			// reports a rejected key as an auth failure without echoing the key
			const fake = makeFakeClerk({ secretKey: "sk_test_SomeOtherKey", users: [] })
			const error = yield* Effect.flip(run(fake, SIGNUPS_PER_DAY))
			expect(error).toMatchObject({ _tag: "@maple/data-sources/Connection", reason: "auth" })
			expect(JSON.stringify(error)).not.toContain(SECRET)
			expect(error.message).not.toContain(SECRET)
			// The key travels only as the bearer token, never in a URL parameter.
			expect(fake.authHeaders.length).toBeGreaterThan(0)
			expect(Arr.every(fake.authHeaders, (header) => header === `Bearer ${SECRET}`)).toBe(true)
			expect(
				Arr.flatMap(fake.calls, (call) =>
					Arr.filter(call.params, ([, value]) => Str.includes("sk_")(value)),
				),
			).toEqual([])
		}
	}),
)
