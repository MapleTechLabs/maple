// TEST-SEAM: `executeQueryEngine` is this module's network boundary; the tests answer it in memory.
import { Cause, Effect, Exit, Option } from "effect"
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
import { getQueryBuilderBreakdown } from "./query-builder-breakdown"

const run = () =>
	Effect.runPromiseExit(
		mockedWarehouse(
			getQueryBuilderBreakdown({
				data: {
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 01:00:00",
					queries: [createQueryDraft(1)],
				},
			}),
		),
	)

beforeEach(() => {
	executeQueryEngineMock.mockReset()
	executeQueryEngineMock.mockImplementation(() =>
		Effect.succeed({ result: { kind: "breakdown", data: [] } }),
	)
})

/**
 * The timeseries adapter stopped failing on an empty window (an empty window is
 * a normal answer) but the breakdown adapter beside it was left raising
 * `WarehouseInvalidInputError`, which marked the span `Error` and billed an
 * exception event for a panel the user simply has no data for.
 */
describe("empty window", () => {
	it("still fails when a query itself failed", async () => {
		executeQueryEngineMock.mockImplementation(() =>
			Effect.fail(
				new WarehouseQueryError({ operation: "queryEngine.breakdownQuery", message: "boom" }),
			),
		)

		const exit = await run()
		expect(Exit.isFailure(exit)).toBe(true)
		const failure = Exit.isFailure(exit)
			? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
			: undefined
		expect(failure).toBeInstanceOf(WarehouseQueryError)
		expect(failure).not.toBeInstanceOf(WarehouseInvalidInputError)
	})

	it("preserves non-input HTTP failures instead of turning them into WarehouseInvalidInputError", async () => {
		const req = HttpClientRequest.post("https://api.maple.dev/internal/execute-batch")
		const rateLimited = new WarehouseQueryError({
			operation: "queryEngine.breakdownQuery",
			message: "rate limited",
			cause: new HttpClientError.HttpClientError({
				reason: new HttpClientError.StatusCodeError({
					request: req,
					response: HttpClientResponse.fromWeb(req, new Response("", { status: 429 })),
				}),
			}),
		})
		executeQueryEngineMock.mockImplementation(() => Effect.fail(rateLimited))

		const exit = await run()
		expect(Exit.isFailure(exit)).toBe(true)
		const failure = Exit.isFailure(exit)
			? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
			: undefined
		expect(failure).toBe(rateLimited)
	})
})
