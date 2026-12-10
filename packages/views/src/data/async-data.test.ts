import { Array as Arr, Option, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import * as AsyncData from "./async-data"

type Notes = AsyncData.AsyncData<ReadonlyArray<string>, string>

const idle: Notes = AsyncData.Idle()
const loading: Notes = AsyncData.Loading()
const refreshing: Notes = AsyncData.Refreshing({ data: ["a"] })
const failure: Notes = AsyncData.Failure({ error: "down" })
const stale: Notes = AsyncData.Stale({ error: "down", data: ["a"] })
const success: Notes = AsyncData.Success({ data: ["a", "b"] })

describe("AsyncData", () => {
	it("reads data from the three data-bearing states and errors from the two error-bearing ones", () => {
		expect(Arr.map([idle, loading, refreshing, failure, stale, success], AsyncData.getData)).toEqual([
			Option.none(),
			Option.none(),
			Option.some(["a"]),
			Option.none(),
			Option.some(["a"]),
			Option.some(["a", "b"]),
		])
		expect(Arr.map([failure, stale, success], AsyncData.getError)).toEqual([
			Option.some("down"),
			Option.some("down"),
			Option.none(),
		])
		expect(AsyncData.getOrElse(loading, () => [])).toEqual([])
		expect(Arr.map([loading, refreshing, stale], AsyncData.isPending)).toEqual([true, true, false])
	})

	it("matchData shows stale data and keeps idle and loading together", () => {
		const show = AsyncData.matchData({
			onEmpty: () => "empty",
			onFailure: (error: string) => `failed: ${error}`,
			onData: (data: ReadonlyArray<string>) => Arr.join(data, ","),
		})
		expect(Arr.map([idle, loading, failure, stale, success], show)).toEqual([
			"empty",
			"empty",
			"failed: down",
			"a",
			"a,b",
		])
		expect(
			AsyncData.match(stale, {
				onIdle: () => "",
				onLoading: () => "",
				onRefreshing: () => "",
				onFailure: () => "",
				onStale: ({ error, data }) => `${error}:${data.length}`,
				onSuccess: () => "",
			}),
		).toBe("down:1")
	})

	it("map keeps the tag and a stale error", () => {
		expect(AsyncData.map(stale, (data) => data.length)).toEqual({ _tag: "Stale", error: "down", data: 1 })
		expect(AsyncData.map(refreshing, (data) => data.length)).toEqual({ _tag: "Refreshing", data: 1 })
		expect(AsyncData.map(failure, (data) => data.length)).toBe(failure)
	})

	it("settle keeps the last good data on a failed refresh", () => {
		expect(AsyncData.settle(refreshing, Result.fail("timeout"))).toEqual({
			_tag: "Stale",
			error: "timeout",
			data: ["a"],
		})
		expect(AsyncData.settle(loading, Result.fail("timeout"))).toEqual({
			_tag: "Failure",
			error: "timeout",
		})
		expect(AsyncData.settle(stale, Result.succeed(["c"]))).toEqual({ _tag: "Success", data: ["c"] })
	})

	it("revalidateOrLoad does not restart a request in flight", () => {
		expect(AsyncData.revalidateOrLoad(success)).toEqual(
			Option.some({ _tag: "Refreshing", data: ["a", "b"] }),
		)
		expect(AsyncData.revalidateOrLoad(failure)).toEqual(Option.some({ _tag: "Loading" }))
		expect(AsyncData.revalidateOrLoad(refreshing)).toEqual(Option.none())
		expect(AsyncData.revalidate(idle)).toEqual(Option.none())
		expect(AsyncData.loadIfMissing(success)).toEqual(Option.none())
	})

	it("all combines a record under the lattice: a failure wins, then loading, then stale", () => {
		expect(AsyncData.all({ a: success, b: refreshing })).toEqual({
			_tag: "Refreshing",
			data: { a: ["a", "b"], b: ["a"] },
		})
		expect(AsyncData.all([success, stale])).toEqual({
			_tag: "Stale",
			error: "down",
			data: [["a", "b"], ["a"]],
		})
		expect(AsyncData.all([loading, failure])).toBe(failure)
		expect(AsyncData.all([success, loading])).toEqual({ _tag: "Loading" })
		expect(
			AsyncData.zipWith(success, idle, (a, b: ReadonlyArray<string>) => a.length + b.length),
		).toEqual({ _tag: "Idle" })
	})

	it("its Schema round-trips every state", () => {
		const Notes = AsyncData.Schema(Schema.Array(Schema.String), Schema.String)
		const decode = Schema.decodeUnknownSync(Notes.schema)
		for (const state of [idle, loading, refreshing, failure, stale, success]) {
			expect(decode(Schema.encodeSync(Notes.schema)(state))).toEqual(state)
		}
		expect(() => decode({ _tag: "Success" })).toThrow()
		expect(AsyncData.isAsyncData({ _tag: "Stale" })).toBe(true)
		expect(AsyncData.isAsyncData({ _tag: "Other" })).toBe(false)
	})
})
