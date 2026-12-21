// TEST-SEAM: `executeQueryEngine` is this module's network boundary; the tests answer it in memory.
import { Array as Arr, Cause, Effect, Exit, Option } from "effect"
import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createQueryDraft } from "@maple/query-client/query-builder"
import { mockedWarehouse } from "./testing"

const executeQueryEngineMock = vi.fn()

vi.mock("./effect-utils", async (importOriginal) => ({
	...(await importOriginal<typeof import("./effect-utils")>()),
	executeQueryEngine: (...args: ReadonlyArray<unknown>) => executeQueryEngineMock(...args),
}))

import { WarehouseInvalidInputError, WarehouseQueryError } from "./effect-utils"
import { getQueryBuilderTimeseries, type QueryBuilderTimeseriesInput } from "./query-builder-timeseries"

const START = "2026-01-01 00:00:00"
const END = "2026-01-01 01:00:00"

const run = (data: Omit<QueryBuilderTimeseriesInput, "startTime" | "endTime" | "queries">) =>
	Effect.runPromiseExit(
		mockedWarehouse(
			getQueryBuilderTimeseries({
				data: { startTime: START, endTime: END, queries: [createQueryDraft(1)], ...data },
			}),
		),
	)

/** The windows the warehouse was asked for, as `start|end`. */
const requestedWindows = () =>
	new Set(
		Arr.map(executeQueryEngineMock.mock.calls, (call) => {
			const payload: { startTime: string; endTime: string } = call[1]
			return `${payload.startTime}|${payload.endTime}`
		}),
	)

beforeEach(() => {
	executeQueryEngineMock.mockReset()
	executeQueryEngineMock.mockImplementation(() =>
		Effect.succeed({ result: { kind: "timeseries", data: [] } }),
	)
})

/**
 * An empty window used to fail with `WarehouseInvalidInputError`, which marked
 * the span `Error` and billed an exception event per tile per refresh (24 in 20
 * minutes from one user paging a quiet dashboard). It is an answer now, and
 * every caller already renders zero rows as its own empty state.
 */
describe("empty window", () => {
	it("still fails when a query itself failed", async () => {
		executeQueryEngineMock.mockImplementation(() =>
			Effect.fail(
				new WarehouseQueryError({ operation: "queryEngine.timeseriesQuery", message: "boom" }),
			),
		)

		const exit = await run({ strategy: { enableEmptyRangeFallback: false } })

		expect(Exit.isFailure(exit)).toBe(true)
		const failure = Exit.isFailure(exit)
			? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
			: undefined
		expect(failure).toBeInstanceOf(WarehouseQueryError)
		expect(failure).not.toBeInstanceOf(WarehouseInvalidInputError)
	})

	it("turns genuine 400 invalid-query failures into WarehouseInvalidInputError", async () => {
		const req = HttpClientRequest.post("https://api.maple.dev/internal/execute-batch")
		executeQueryEngineMock.mockImplementation(() =>
			Effect.fail(
				new WarehouseQueryError({
					operation: "queryEngine.timeseriesQuery",
					message: "bad query",
					cause: new HttpClientError.HttpClientError({
						reason: new HttpClientError.StatusCodeError({
							request: req,
							response: HttpClientResponse.fromWeb(req, new Response("", { status: 400 })),
						}),
					}),
				}),
			),
		)

		const exit = await run({ strategy: { enableEmptyRangeFallback: false } })
		expect(Exit.isFailure(exit)).toBe(true)
		const failure = Exit.isFailure(exit)
			? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
			: undefined
		expect(failure).toBeInstanceOf(WarehouseInvalidInputError)
	})
})

describe("empty-range fallback (wire strategy)", () => {
	/**
	 * `use-widget-data` sends `enableEmptyRangeFallback: false` on every dashboard
	 * tile. If that stopped disabling the ladder, an empty tile would silently
	 * start charting data from outside its own time range.
	 */
	it("never widens the window for the dashboard tile's explicit opt-out", async () => {
		await run({ strategy: { enableEmptyRangeFallback: false } })

		expect(requestedWindows()).toEqual(new Set([`${START}|${END}`]))
	})

	it("widens an empty window by the caller's own ladder, never narrower or past its ceiling", async () => {
		await run({
			strategy: {
				enableEmptyRangeFallback: true,
				fallbackWindowSeconds: [7200, 60, 172_800],
				maxFallbackRangeSeconds: 86_400,
			},
		})

		expect(requestedWindows()).toEqual(new Set([`${START}|${END}`, `2025-12-31 23:00:00|${END}`]))
	})
})
