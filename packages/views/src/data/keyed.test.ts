import { Option, Result } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { describe, expect, test } from "vitest"
import * as Keyed from "./keyed"
import { requestKey } from "./request-key"

const morning = requestKey("org_a", "getServicesFacets", { data: { startTime: "06:00", endTime: "18:00" } })
const evening = requestKey("org_a", "getServicesFacets", { data: { startTime: "12:00", endTime: "24:00" } })
const otherOrg = requestKey("org_b", "getServicesFacets", { data: { startTime: "12:00", endTime: "24:00" } })

const requested = (slot: Keyed.Keyed<number, string>, key: string, mode: Keyed.RequestMode = "Load") =>
	Option.getOrThrow(Keyed.request(slot, key, mode))

const loaded = (key: string, data: number) =>
	Keyed.accept(requested(Keyed.idle(), key), key, Result.succeed(data))

describe("request keys", () => {
	test("the same input in any key order, with or without undefined fields, is the same request", () => {
		expect(requestKey("org_a", "q", { b: 1, a: { d: undefined, c: [2] } })).toBe(
			requestKey("org_a", "q", { a: { c: [2] }, b: 1 }),
		)
		expect(requestKey("org_a", "q", { a: 1 })).not.toBe(requestKey("org_b", "q", { a: 1 }))
	})
})

test("Keyed slots", () => {
	{
		// a superseded answer is dropped, the current one lands
		const first = requested(Keyed.idle<number, string>(), morning)
		const second = requested(first, evening)
		const afterLate = Keyed.accept(second, morning, Result.succeed(1))
		expect.soft(afterLate).toEqual(second)
		expect
			.soft(Keyed.accept(afterLate, evening, Result.succeed(2)).data)
			.toEqual(AsyncData.Success({ data: 2 }))
	}
	{
		// asking again for a pending or loaded key starts nothing; a refresh revalidates
		const pending = requested(Keyed.idle<number, string>(), morning)
		expect.soft(Keyed.request(pending, morning, "Load")).toEqual(Option.none())
		const done = Keyed.accept(pending, morning, Result.succeed(1))
		expect.soft(Keyed.request(done, morning, "Load")).toEqual(Option.none())
		expect.soft(requested(done, morning, "Refresh").data).toEqual(AsyncData.Refreshing({ data: 1 }))
	}
	{
		// a new window keeps the previous data on screen; a new org does not
		const done = loaded(morning, 1)
		expect.soft(requested(done, evening).data).toEqual(AsyncData.Refreshing({ data: 1 }))
		expect.soft(requested(done, otherOrg).data).toEqual(AsyncData.Loading())
	}
	{
		// a failed refresh keeps the last data beside the error
		const refreshing = requested(loaded(morning, 1), morning, "Refresh")
		expect
			.soft(Keyed.accept(refreshing, morning, Result.fail("timeout")).data)
			.toEqual(AsyncData.Stale({ data: 1, error: "timeout" }))
	}
	{
		// a new key's failure shows the error, not the previous key's rows
		const switched = requested(loaded(morning, 1), evening)
		expect
			.soft(Keyed.accept(switched, evening, Result.fail("timeout")).data)
			.toEqual(AsyncData.Failure({ error: "timeout" }))
		const settled = Keyed.accept(switched, evening, Result.succeed(2))
		const refreshed = requested(settled, evening, "Refresh")
		expect
			.soft(Keyed.accept(refreshed, evening, Result.fail("timeout")).data)
			.toEqual(AsyncData.Stale({ data: 2, error: "timeout" }))
	}
	{
		// a retry of a failed key keeps the failure on screen until the answer lands
		const failed = Keyed.accept(
			requested(Keyed.idle<number, string>(), morning),
			morning,
			Result.fail("timeout"),
		)
		const retrying = requested(failed, morning, "Refresh")
		expect.soft(retrying.data).toEqual(AsyncData.Failure({ error: "timeout" }))
		expect.soft(Keyed.request(retrying, morning, "Refresh")).toEqual(Option.none())
		expect.soft(Keyed.request(retrying, morning, "Load")).toEqual(Option.none())
		expect
			.soft(Keyed.accept(retrying, morning, Result.fail("still down")).data)
			.toEqual(AsyncData.Failure({ error: "still down" }))
		const recovered = Keyed.accept(retrying, morning, Result.succeed(3))
		expect.soft(recovered.data).toEqual(AsyncData.Success({ data: 3 }))
		expect
			.soft(requested(Keyed.accept(retrying, morning, Result.fail("again")), morning).data)
			.toEqual(AsyncData.Failure({ error: "again" }))
	}
	{
		// a new window after a failure loads fresh; a parked failure loads from scratch
		const failed = Keyed.accept(
			requested(Keyed.idle<number, string>(), morning),
			morning,
			Result.fail("timeout"),
		)
		expect.soft(requested(failed, evening).data).toEqual(AsyncData.Loading())
		expect.soft(requested(Keyed.forgetFailure(failed), morning).data).toEqual(AsyncData.Loading())
	}
	{
		// a post-write re-read supersedes the read in flight: the older answer is dropped
		const reloading = requested(loaded(morning, 1), morning, "Refresh")
		const superseded = Keyed.supersede(reloading, morning)
		expect.soft(superseded.key).not.toBe(morning)
		const afterOld = Keyed.accept(superseded, morning, Result.succeed(1))
		expect.soft(afterOld).toEqual(superseded)
		const key = superseded.key
		expect
			.soft(Keyed.accept(afterOld, key, Result.succeed(2)).data)
			.toEqual(AsyncData.Success({ data: 2 }))
		expect
			.soft(Keyed.request(Keyed.accept(afterOld, key, Result.succeed(2)), morning, "Load"))
			.toEqual(Option.none())
		expect.soft(Keyed.supersede(superseded, morning).key).not.toBe(key)
	}
	{
		// a later poll or retry keeps the superseding generation: the pre-write answer stays dropped
		const superseded = Keyed.supersede(requested(loaded(morning, 1), morning, "Refresh"), morning)
		const landed = Keyed.accept(superseded, superseded.key, Result.succeed(2))
		const polled = requested(landed, morning, "Refresh")
		expect.soft(polled.key).toBe(superseded.key)
		expect.soft(Keyed.accept(polled, morning, Result.succeed(1))).toEqual(polled)
		const failed = Keyed.accept(polled, polled.key, Result.fail("timeout"))
		const retried = requested(failed, morning, "Refresh")
		expect.soft(Keyed.accept(retried, morning, Result.succeed(1))).toEqual(retried)
		expect
			.soft(Keyed.accept(retried, retried.key, Result.succeed(3)).data)
			.toEqual(AsyncData.Success({ data: 3 }))
	}
	{
		// requestFor: `Supersede` always re-reads, the other modes defer to `request`
		const pending = requested(Keyed.idle<number, string>(), morning)
		expect.soft(Keyed.requestFor(pending, morning, "Load")).toEqual(Option.none())
		expect
			.soft(Keyed.requestFor(pending, morning, "Refresh"))
			.toEqual(Keyed.request(pending, morning, "Refresh"))
		const superseded = Option.getOrThrow(Keyed.requestFor(pending, morning, "Supersede"))
		expect.soft(Keyed.accept(superseded, morning, Result.succeed(1))).toEqual(superseded)
		expect
			.soft(Keyed.accept(superseded, superseded.key, Result.succeed(2)).data)
			.toEqual(AsyncData.Success({ data: 2 }))
	}
})

describe("Keyed slots that track their data's age", () => {
	const cached = { data: 9, updatedAtMs: 50, isStandIn: true }

	test("a success records its fetch time; a failed refresh keeps the shown data's", () => {
		{
			const done = Keyed.accept(
				requested(Keyed.idle<number, string>(), morning),
				morning,
				Result.succeed(1),
				100,
			)
			expect.soft(done.updatedAtMs).toBe(100)
			const failed = Keyed.accept(
				requested(done, morning, "Refresh"),
				morning,
				Result.fail("timeout"),
				200,
			)
			expect
				.soft([failed.data, failed.updatedAtMs])
				.toEqual([AsyncData.Stale({ data: 1, error: "timeout" }), 100])
		}
		{
			// a cached answer for another key, or after a fetch filled the slot, is ignored
			const pending = requested(Keyed.idle<number, string>(), morning)
			expect.soft(Keyed.acceptCached(pending, evening, cached, false)).toEqual(pending)
			const done = Keyed.accept(pending, morning, Result.succeed(1), 100)
			expect.soft(Keyed.acceptCached(done, morning, cached, false)).toEqual(done)
			const shown = Keyed.acceptCached(pending, morning, cached, false)
			expect
				.soft([shown.data, shown.isStandIn, shown.updatedAtMs])
				.toEqual([AsyncData.Refreshing({ data: 9 }), true, 50])
			expect
				.soft(Keyed.acceptCached(pending, morning, cached, true).data)
				.toEqual(AsyncData.Success({ data: 9 }))
		}
		{
			// a stand-in stays one through its own refetch and its failure, and ends with its key's answer
			const shown = Keyed.acceptCached(
				requested(Keyed.idle<number, string>(), morning),
				morning,
				cached,
				false,
			)
			expect.soft(Keyed.accept(shown, morning, Result.fail("timeout")).isStandIn).toBe(true)
			expect.soft(Keyed.accept(shown, morning, Result.succeed(2), 300)).toEqual({
				key: morning,
				data: AsyncData.Success({ data: 2 }),
				updatedAtMs: 300,
			})
			expect.soft(requested(shown, evening).isStandIn).toBeUndefined()
		}
		{
			// a cached answer replaces another key's retained data, which cannot be extended
			const switched = requested(
				Keyed.accept(requested(Keyed.idle<number, string>(), morning), morning, Result.succeed(1)),
				evening,
			)
			expect.soft(Keyed.canExtend(switched)).toBe(false)
			const shown = Keyed.acceptCached(switched, evening, { ...cached, isStandIn: false }, true)
			expect.soft([shown.retained, Keyed.canExtend(shown)]).toEqual([undefined, true])
		}
	})
})

test("requestKeepingFailure", () => {
	{
		// a load under a failed key asks nothing; a refresh retries with the failure on screen
		const failed = Keyed.accept(
			requested(Keyed.idle<number, string>(), morning),
			morning,
			Result.fail("timeout"),
		)
		expect.soft(Keyed.requestKeepingFailure(failed, morning, "Load")).toEqual(Option.none())
		expect
			.soft(Option.getOrThrow(Keyed.requestKeepingFailure(failed, morning, "Refresh")).data)
			.toEqual(AsyncData.Failure({ error: "timeout" }))
		expect
			.soft(Option.getOrThrow(Keyed.requestKeepingFailure(failed, evening, "Load")).data)
			.toEqual(AsyncData.Loading())
	}
	{
		// pending, failed, retrying and in-flight slots read as such
		const pending = requested(Keyed.idle<number, string>(), morning)
		expect.soft([Keyed.isAwaitingFirstData(pending), Keyed.isInFlight(pending)]).toEqual([true, true])
		const failed = Keyed.accept(pending, morning, Result.fail("timeout"))
		expect
			.soft([Keyed.isAwaitingFirstData(failed), Keyed.failureWithoutData(failed)])
			.toEqual([false, Option.some("timeout")])
		const retrying = requested(failed, morning, "Refresh")
		expect.soft([Keyed.isInFlight(failed), Keyed.isInFlight(retrying)]).toEqual([false, true])
		const stale = Keyed.accept(
			requested(loaded(morning, 1), morning, "Refresh"),
			morning,
			Result.fail("timeout"),
		)
		expect.soft(Keyed.failureWithoutData(stale)).toEqual(Option.none())
	}
})

describe("Keyed.at", () => {
	test("an Object.prototype key name is an idle slot, not an inherited member", () => {
		expect(Keyed.at<number, string>({}, "constructor")).toEqual(Keyed.idle())
	})
})
