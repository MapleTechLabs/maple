// The linked-from read gets a real HttpApiClient over a controlled fetch as its `MapleInternalHttp`,
// so the request's window and the response's decoding run.
import { SpanId, TraceId } from "@maple/domain"
import { MapleInternalApi } from "@maple/domain/http"
import { Effect, Layer, Schema, Array as Arr } from "effect"
import { FetchHttpClient } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { beforeEach, describe, expect, test, vi } from "vitest"
import { getSpanLinkedFrom, linkedFromWindow } from "./traces"
import { MapleInternalHttp } from "./warehouse-services"

const mocks = { fetch: vi.fn<typeof globalThis.fetch>() }

const InternalHttp = Layer.effect(
	MapleInternalHttp,
	HttpApiClient.make(MapleInternalApi, { baseUrl: "https://maple.test" }),
).pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(Layer.succeed(FetchHttpClient.Fetch, mocks.fetch)))

const run = <A, E>(effect: Effect.Effect<A, E, MapleInternalHttp>) =>
	Effect.runPromise(effect.pipe(Effect.provide(InternalHttp)))

const json = (body: unknown) =>
	new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })

const requestUrl = (input: RequestInfo | URL): string =>
	typeof input === "string" ? input : input instanceof URL ? input.href : input.url

/** Every request the read made: its path and JSON body, in order. */
const requests = () =>
	Promise.all(
		Arr.map(mocks.fetch.mock.calls, async ([input, init]) => ({
			path: new URL(requestUrl(input)).pathname,
			body: await new Response(init?.body).json(),
		})),
	)

const TRACE = Schema.decodeSync(TraceId)("6843a8853182b32339b2dd5120d423f2")
const SPAN = Schema.decodeSync(SpanId)("0f5ad6f96a94c689")
const LINKING = {
	traceId: "9c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f",
	spanId: "7a8b9c0d1e2f3a4b",
	serviceName: "payments-worker",
	spanName: "payments.retry process",
	spanKind: "Consumer",
	startTime: "2026-10-01T11:43:41.902Z",
}

describe("getSpanLinkedFrom", () => {
	beforeEach(() => {
		mocks.fetch.mockReset()
		mocks.fetch.mockImplementation(() => Promise.resolve(json({ data: [LINKING], truncated: true })))
	})

	test("the window runs from an hour before the linked span to an hour past now", () => {
		const start = Date.UTC(2026, 9, 1, 11, 43, 32)
		const now = Date.UTC(2026, 9, 1, 12, 0, 0)
		expect(linkedFromWindow(start, now)).toEqual({
			startTime: "2026-10-01 10:43:32",
			endTime: "2026-10-01 13:00:00",
		})
	})

	test("asks for the span by trace and span id, from an hour before its start", async () => {
		const result = await run(
			getSpanLinkedFrom({
				data: { traceId: TRACE, spanId: SPAN, timestamp: "2026-10-01 11:43:32.441" },
			}),
		)
		expect(result).toEqual({ spans: [LINKING], truncated: true })
		const [request] = await requests()
		expect(request?.path).toMatch(/\/span-linked-from$/)
		expect(request?.body).toMatchObject({
			traceId: TRACE,
			spanId: SPAN,
			startTime: "2026-10-01 10:43:32",
		})
	})

	test("a span start given as ISO, as the trace tree holds it, reads the same window", async () => {
		await run(
			getSpanLinkedFrom({
				data: { traceId: TRACE, spanId: SPAN, timestamp: "2026-10-01T11:43:32.441Z" },
			}),
		)
		const [request] = await requests()
		expect(request?.body).toMatchObject({ startTime: "2026-10-01 10:43:32" })
	})

	test("a span with no readable start asks for nothing and has no linking spans", async () => {
		const result = await run(
			getSpanLinkedFrom({ data: { traceId: TRACE, spanId: SPAN, timestamp: "not a time" } }),
		)
		expect(result).toEqual({ spans: [], truncated: false })
		expect(mocks.fetch).not.toHaveBeenCalled()
	})
})
