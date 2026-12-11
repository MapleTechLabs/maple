// TEST-SEAM: This focused test replaces process-global modules that have no instance-level injection seam.
import { describe, it } from "@effect/vitest"
import { SpanId, TraceId } from "@maple/domain"
import { Effect, Schema } from "effect"
import { beforeEach, expect, vi } from "vitest"
import { mockedWarehouse } from "./testing"

const runWarehouseQueryMock = vi.fn()

vi.mock("./effect-utils", async () => {
	const actual = await vi.importActual<typeof import("./effect-utils")>("./effect-utils")
	return {
		...actual,
		runWarehouseQuery: (...args: unknown[]) => runWarehouseQueryMock(...args),
	}
})

import { getSpanDetail, getSpanHierarchy } from "./traces"

const TRACE_ID = Schema.decodeSync(TraceId)("0af7651916cd43dd8448eb211c80319c")
const SPAN_ID = Schema.decodeSync(SpanId)("b7ad6b7169203331")

const spanRow = {
	traceId: TRACE_ID,
	spanId: SPAN_ID,
	parentSpanId: "",
	spanName: "GET /orders",
	serviceName: "api",
	spanKind: "Server",
	durationMs: 12,
	startTime: "2026-03-20T08:00:00.000Z",
	statusCode: "Ok",
	statusMessage: "",
	spanAttributes: "{}",
	resourceAttributes: "{}",
}

describe("getSpanHierarchy", () => {
	beforeEach(() => runWarehouseQueryMock.mockReset())

	it.effect("carries the truncation flag and the trace's real span count", () =>
		Effect.gen(function* () {
			runWarehouseQueryMock.mockReturnValue(
				Effect.succeed({ data: [spanRow], truncated: true, totalSpanCount: 182_340 }),
			)
			const result = yield* getSpanHierarchy({ data: { traceId: TRACE_ID } })
			expect(result.spans).toHaveLength(1)
			expect(result.truncated).toBe(true)
			expect(result.totalSpanCount).toBe(182_340)
		}).pipe(mockedWarehouse),
	)

	it.effect("counts a whole trace by its stored rows, like a capped one", () =>
		Effect.gen(function* () {
			// A span delivered twice is one span shown and two rows stored.
			runWarehouseQueryMock.mockReturnValue(
				Effect.succeed({ data: [spanRow, spanRow], truncated: false, totalSpanCount: 2 }),
			)
			const result = yield* getSpanHierarchy({ data: { traceId: TRACE_ID } })
			expect(result.truncated).toBe(false)
			expect(result.spans).toHaveLength(1)
			expect(result.totalSpanCount).toBe(2)
		}).pipe(mockedWarehouse),
	)

	it.effect("leaves the total unknown when the response carries no flag", () =>
		Effect.gen(function* () {
			runWarehouseQueryMock.mockReturnValue(Effect.succeed({ data: [spanRow] }))
			const result = yield* getSpanHierarchy({ data: { traceId: TRACE_ID } })
			expect(result.truncated).toBe(false)
			expect(result.totalSpanCount).toBeUndefined()
		}).pipe(mockedWarehouse),
	)
})

describe("getSpanDetail", () => {
	beforeEach(() => runWarehouseQueryMock.mockReset())

	it.effect("carries links, scope and sampling beside the attribute maps", () =>
		Effect.gen(function* () {
			const link = {
				traceId: "ffffffffffffffffffffffffffffffff",
				spanId: "aaaaaaaaaaaaaaaa",
				traceState: "",
				attributes: {},
			}
			const scope = { name: "@maple/http", version: "1.2.0", schemaUrl: "", attributes: {} }
			runWarehouseQueryMock.mockReturnValue(
				Effect.succeed({
					data: {
						traceId: TRACE_ID,
						spanId: SPAN_ID,
						spanAttributes: '{"http.route":"/orders"}',
						resourceAttributes: "{}",
						events: [],
						links: [link],
						scope,
						traceState: "vendor=1",
						sampleRate: 4,
						resourceSchemaUrl: "https://opentelemetry.io/schemas/1.27.0",
					},
				}),
			)
			const result = yield* getSpanDetail({ data: { traceId: TRACE_ID, spanId: SPAN_ID } })
			expect(result.spanAttributes).toEqual({ "http.route": "/orders" })
			expect(result.links).toEqual([link])
			expect(result.scope).toEqual(scope)
			expect(result.traceState).toBe("vendor=1")
			expect(result.sampleRate).toBe(4)
			expect(result.resourceSchemaUrl).toBe("https://opentelemetry.io/schemas/1.27.0")
		}).pipe(mockedWarehouse),
	)

	it.effect("reads an older response without the new fields as empty", () =>
		Effect.gen(function* () {
			runWarehouseQueryMock.mockReturnValue(
				Effect.succeed({
					data: {
						traceId: TRACE_ID,
						spanId: SPAN_ID,
						spanAttributes: "{}",
						resourceAttributes: "{}",
					},
				}),
			)
			const result = yield* getSpanDetail({ data: { traceId: TRACE_ID, spanId: SPAN_ID } })
			expect(result.links).toEqual([])
			expect(result.scope).toBeUndefined()
			expect(result.sampleRate).toBeUndefined()
		}).pipe(mockedWarehouse),
	)
})
