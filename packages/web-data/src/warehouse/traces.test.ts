// TEST-SEAM: This focused test replaces process-global modules that have no instance-level injection seam.
import { describe, it } from "@effect/vitest"
import { Deferred, Effect, Array as Arr, String as Str } from "effect"
import { beforeEach, expect, vi } from "vitest"
import { MAX_TRACES_LIST_OFFSET } from "@maple/domain/query-engine"
import { mockedWarehouse } from "./testing"

const executeQueryEngineMock = vi.fn()

vi.mock("./effect-utils", async () => {
	const actual = await vi.importActual<typeof import("./effect-utils")>("./effect-utils")
	return {
		...actual,
		executeQueryEngine: (...args: unknown[]) => executeQueryEngineMock(...args),
	}
})

import { isWarehouseApiError } from "./effect-utils"
import {
	earliestStartTime,
	getResourceAttributeKeys,
	getResourceAttributeValues,
	getTracesFacets,
	listTraces,
} from "./traces"

const WINDOW = { startTime: "2026-02-01 00:00:00", endTime: "2026-02-01 01:00:00" }

describe("tinybird traces attribute filter params", () => {
	beforeEach(() => {
		executeQueryEngineMock.mockReset()
		executeQueryEngineMock.mockImplementation((operation: string) => {
			if (Str.includes("Facets")(operation)) {
				return Effect.succeed({ result: { kind: "facets", source: "traces", data: [] } })
			}
			if (Str.includes("DurationStats")(operation) || Str.includes("Stats")(operation)) {
				return Effect.succeed({
					result: {
						kind: "stats",
						source: "traces",
						data: { minDurationMs: 0, maxDurationMs: 0, p50DurationMs: 0, p95DurationMs: 0 },
					},
				})
			}
			return Effect.succeed({ result: { kind: "list", source: "traces", data: [] } })
		})
	})

	it.effect("forwards exists and comparison attribute filters with their mode, not as equality", () =>
		Effect.gen(function* () {
			yield* listTraces({
				data: {
					startTime: "2026-02-01 00:00:00",
					endTime: "2026-02-01 01:00:00",
					attributeFilters: [
						{ key: "user.id", value: "", matchMode: "exists" },
						{ key: "retry.count", value: "3", matchMode: "gt" },
					],
					resourceAttributeFilters: [
						{ key: "k8s.pod.name", value: "", matchMode: "exists", negated: true },
					],
				},
			})

			expect(executeQueryEngineMock).toHaveBeenCalledWith(
				"queryEngine.listTraces",
				expect.objectContaining({
					query: expect.objectContaining({
						filters: expect.objectContaining({
							attributeFilters: [
								{ key: "user.id", mode: "exists", negated: undefined },
								{ key: "retry.count", value: "3", mode: "gt", negated: undefined },
							],
							resourceAttributeFilters: [
								{ key: "k8s.pod.name", mode: "exists", negated: true },
							],
						}),
					}),
				}),
			)
		}).pipe(mockedWarehouse),
	)

	it.effect("fetches duration stats alongside the facets", () =>
		Effect.gen(function* () {
			yield* getTracesFacets({
				data: {
					startTime: "2026-02-01 00:00:00",
					endTime: "2026-02-01 01:00:00",
				},
			})

			expect(Arr.map(executeQueryEngineMock.mock.calls, ([operation]) => operation).sort()).toEqual([
				"queryEngine.getTracesDurationStats",
				"queryEngine.getTracesFacets",
			])
		}).pipe(mockedWarehouse),
	)

	it.effect("runs the facets and duration stats queries concurrently", () =>
		Effect.gen(function* () {
			const statsStarted = yield* Deferred.make<void>()
			const facets = { result: { kind: "facets", source: "traces", data: [] } }
			const stats = {
				result: {
					kind: "stats",
					source: "traces",
					data: { minDurationMs: 1, maxDurationMs: 9, p50DurationMs: 4, p95DurationMs: 8 },
				},
			}
			// The facets query only finishes once the stats query has started.
			executeQueryEngineMock.mockImplementation((operation: string) =>
				operation === "queryEngine.getTracesFacets"
					? Effect.as(Deferred.await(statsStarted), facets)
					: Effect.as(Deferred.succeed(statsStarted, undefined), stats),
			)

			const response = yield* getTracesFacets({
				data: { startTime: "2026-02-01 00:00:00", endTime: "2026-02-01 01:00:00" },
			})

			expect(response.data.durationStats.p95DurationMs).toBe(8)
		}).pipe(mockedWarehouse),
	)

	it.effect("builds a curated rootSpan summary for overview rows", () =>
		Effect.gen(function* () {
			executeQueryEngineMock.mockReturnValueOnce(
				Effect.succeed({
					result: {
						kind: "list",
						source: "traces",
						// Grouped (one-row-per-trace) shape — the default list mode.
						data: [
							{
								traceId: "trace-1",
								startTime: "2026-02-01 00:00:00",
								endTime: "2026-02-01 00:00:02",
								durationMs: 2000,
								spanCount: 12,
								services: ["gateway", "checkout", "payments"],
								rootSpanName: "GET",
								rootSpanKind: "Server",
								rootSpanStatusCode: "Ok",
								rootSpanAttributes: {
									"http.method": "GET",
									"http.route": "/checkout",
									"http.status_code": "200",
								},
								hasError: false,
							},
						],
					},
				}),
			)

			const response = yield* listTraces({
				data: {
					startTime: "2026-02-01 00:00:00",
					endTime: "2026-02-01 01:00:00",
				},
			})

			expect(response.data[0]).toMatchObject({
				services: ["gateway", "checkout", "payments"],
				spanCount: 12,
				rootSpanName: "GET",
				rootSpan: {
					name: "GET",
					kind: "Server",
					statusCode: "Ok",
					attributes: {
						"http.method": "GET",
						"http.route": "/checkout",
						"http.status_code": "200",
					},
					http: {
						method: "GET",
						route: "/checkout",
						statusCode: 200,
						isError: false,
					},
				},
			})
		}).pipe(mockedWarehouse),
	)

	it.effect("decodes per-span rows, accepting a numeric duration string and a numeric error flag", () =>
		Effect.gen(function* () {
			executeQueryEngineMock.mockReturnValueOnce(
				Effect.succeed({
					result: {
						kind: "list",
						source: "traces",
						data: [
							{
								traceId: "trace-2",
								timestamp: "2026-02-01T00:00:00.000Z",
								spanId: "span-2",
								parentSpanId: "span-1",
								serviceName: "checkout",
								spanName: "GET /cart",
								durationMs: "12.5",
								statusCode: "Error",
								spanKind: "Server",
								hasError: 1,
								services: ["checkout", "", "checkout"],
								spanAttributes: { "http.method": "GET", "db.system": "postgres" },
							},
						],
					},
				}),
			)

			const response = yield* listTraces({
				data: { startTime: "2026-02-01 00:00:00", endTime: "2026-02-01 01:00:00", rootOnly: false },
			})

			expect(response.data[0]).toMatchObject({
				spanId: "span-2",
				isRootSpan: false,
				durationMs: 12.5,
				services: ["checkout"],
				hasError: true,
				rootSpan: { name: "GET /cart", attributes: { "http.method": "GET" } },
			})
		}).pipe(mockedWarehouse),
	)

	it.effect("sends the span count bounds, the root state and the span count sort to the warehouse", () =>
		Effect.gen(function* () {
			yield* listTraces({
				data: {
					...WINDOW,
					minSpanCount: 20,
					maxSpanCount: 500,
					root: "any",
					sortBy: "spanCount",
					sortDir: "asc",
				},
			})

			expect(executeQueryEngineMock).toHaveBeenCalledWith(
				"queryEngine.listTraces",
				expect.objectContaining({
					query: expect.objectContaining({
						groupByTrace: true,
						minSpanCount: 20,
						maxSpanCount: 500,
						root: "any",
						sortBy: "spanCount",
						sortDir: "asc",
					}),
				}),
			)
		}).pipe(mockedWarehouse),
	)

	it.effect("leaves the trace index options out of the per-span list, which has no trace to count", () =>
		Effect.gen(function* () {
			yield* listTraces({
				data: { ...WINDOW, rootOnly: false, minSpanCount: 20, root: "missing", sortBy: "spanCount" },
			})

			const [, request] = executeQueryEngineMock.mock.calls[0] ?? []
			expect(request.query.groupByTrace).toBe(false)
			expect(request.query.sortBy).toBeUndefined()
			expect(request.query).not.toHaveProperty("minSpanCount")
			expect(request.query).not.toHaveProperty("root")
		}).pipe(mockedWarehouse),
	)

	it.effect("marks a trace with no stored root, and keeps its single orphan span out of the noise", () =>
		Effect.gen(function* () {
			const orphan = {
				traceId: "trace-orphan",
				startTime: "2026-02-01T00:00:00.000Z",
				endTime: "2026-02-01T00:00:00.050Z",
				durationMs: 50,
				spanCount: 1,
				services: ["worker"],
				rootSpanName: "poll",
				rootSpanKind: "Client",
				rootSpanStatusCode: "Ok",
				rootSpanAttributes: {},
				hasError: false,
				rootless: true,
			}
			const rooted = { ...orphan, traceId: "trace-rooted", rootSpanKind: "Server", rootless: false }
			const page = Effect.succeed({
				result: { kind: "list", source: "traces", data: [orphan, rooted] },
			})
			executeQueryEngineMock.mockReturnValueOnce(page).mockReturnValueOnce(page)

			const missing = yield* listTraces({ data: { ...WINDOW, root: "missing" } })
			expect(Arr.map(missing.data, (trace) => [trace.traceId, trace.rootless])).toEqual([
				["trace-orphan", true],
				["trace-rooted", false],
			])
			expect(missing.meta.hiddenCount).toBe(0)

			// The default list still hides a lone client span, and a row with no marker reads as rooted.
			const stored = yield* listTraces({ data: WINDOW })
			expect(Arr.map(stored.data, (trace) => trace.traceId)).toEqual(["trace-rooted"])
			expect(stored.meta.hiddenCount).toBe(1)
		}).pipe(mockedWarehouse),
	)

	it.effect("fails with WarehouseTransformError on a malformed list row", () =>
		Effect.gen(function* () {
			executeQueryEngineMock.mockReturnValueOnce(
				Effect.succeed({ result: { kind: "list", source: "traces", data: [{ traceId: 42 }] } }),
			)

			const error = yield* Effect.flip(
				listTraces({ data: { startTime: "2026-02-01 00:00:00", endTime: "2026-02-01 01:00:00" } }),
			)

			expect(isWarehouseApiError(error) && error._tag).toBe("@maple/web/errors/WarehouseTransformError")
		}).pipe(mockedWarehouse),
	)

	it.effect("refuses an offset past the list's cap as invalid input, without reading", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				listTraces({
					data: {
						startTime: "2026-02-01 00:00:00",
						endTime: "2026-02-01 01:00:00",
						offset: MAX_TRACES_LIST_OFFSET + 100,
					},
				}),
			)

			expect(isWarehouseApiError(error) && error._tag).toBe("@maple/web/errors/WarehouseDecodeError")
			expect(executeQueryEngineMock).not.toHaveBeenCalled()
		}).pipe(mockedWarehouse),
	)
})

describe("resource attribute reads", () => {
	const window = { startTime: "2026-02-01 00:00:00", endTime: "2026-02-01 01:00:00" }
	const expectQuery = (operation: string, query: Record<string, unknown>) =>
		expect(executeQueryEngineMock).toHaveBeenCalledWith(
			operation,
			expect.objectContaining({ query: expect.objectContaining(query) }),
		)

	beforeEach(() => {
		executeQueryEngineMock.mockReset()
		executeQueryEngineMock.mockReturnValue(
			Effect.succeed({ result: { kind: "attributeKeys", source: "traces", data: [] } }),
		)
	})

	it.effect("reads the keys of the signal a caller names, and of traces when it names none", () =>
		Effect.gen(function* () {
			yield* getResourceAttributeKeys({ data: { ...window, source: "logs" } })
			expectQuery("queryEngine.getResourceAttributeKeys", {
				kind: "attributeKeys",
				source: "logs",
				scope: "resource",
			})
			executeQueryEngineMock.mockClear()
			yield* getResourceAttributeKeys({ data: window })
			expectQuery("queryEngine.getResourceAttributeKeys", {
				source: "traces",
				scope: "resource",
			})
		}).pipe(mockedWarehouse),
	)

	it.effect("reads a key's values from the same signal", () =>
		Effect.gen(function* () {
			yield* getResourceAttributeValues({
				data: { ...window, attributeKey: "service.version", source: "logs" },
			})
			expectQuery("queryEngine.getResourceAttributeValues", {
				kind: "attributeValues",
				source: "logs",
				scope: "resource",
				attributeKey: "service.version",
			})
		}).pipe(mockedWarehouse),
	)

	it.effect("reads a per-instance key's values from traces: the other signals' rollups hold none", () =>
		Effect.gen(function* () {
			yield* getResourceAttributeValues({
				data: { ...window, attributeKey: "k8s.pod.name", source: "logs" },
			})
			expectQuery("queryEngine.getResourceAttributeValues", {
				kind: "attributeValues",
				source: "traces",
				scope: "resource",
				attributeKey: "k8s.pod.name",
			})
			executeQueryEngineMock.mockClear()
			yield* getResourceAttributeValues({
				data: { ...window, attributeKey: "k8s.pod.uid", source: "metrics" },
			})
			expectQuery("queryEngine.getResourceAttributeValues", { source: "traces" })
		}).pipe(mockedWarehouse),
	)
})

describe("earliestStartTime", () => {
	it("is the earliest span's start as written, and nothing for no spans", () => {
		expect(
			earliestStartTime([
				{ startTime: "2026-10-01 00:00:02.000" },
				{ startTime: "2026-10-01 00:00:00.500" },
				{ startTime: "2026-10-01 00:00:01.000" },
			]),
		).toBe("2026-10-01 00:00:00.500")
		expect(earliestStartTime([])).toBeUndefined()
	})

	it("keeps the first of two equal starts and passes over one it cannot read", () => {
		expect(
			earliestStartTime([
				{ startTime: "2026-10-01T00:00:01Z" },
				{ startTime: "not a time" },
				{ startTime: "2026-10-01T00:00:01.000Z" },
			]),
		).toBe("2026-10-01T00:00:01Z")
	})
})
