import { assert, describe, it } from "@effect/vitest"
import { Effect, Option, Tracer, Array as Arr, String as Str } from "effect"
import * as HttpMiddleware from "effect/http/HttpMiddleware"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as HttpTraceContext from "effect/http/HttpTraceContext"
import { makeSpanBuffer, type OtlpSpan } from "./flushable-tracer.js"

// What `HttpMiddleware.baggage` provides for a request carrying this header.
const baggage = HttpTraceContext.baggageFromHeader("tenant.id=acme,plan=pro,user.email=jo%40example.com")

const stringAttribute = (span: OtlpSpan | undefined, key: string): string | undefined =>
	Option.getOrUndefined(
		Option.flatMap(
			Arr.findFirst(span?.attributes ?? [], (attribute) => attribute.key === key),
			(attribute) => Option.fromNullishOr(attribute.value.stringValue),
		),
	)

const record = (
	buffer: ReturnType<typeof makeSpanBuffer>,
	effect: Effect.Effect<unknown> = Effect.void.pipe(Effect.withSpan("op")),
) =>
	effect.pipe(
		Effect.provideService(HttpTraceContext.CurrentBaggage, baggage),
		Effect.provide(buffer.tracerLayer),
	)

describe("baggageAttributes", () => {
	it.effect("stores no baggage by default", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer()
			yield* record(buffer)
			const [span] = buffer.drain()
			assert.isDefined(span)
			assert.deepStrictEqual(span?.attributes, [])
		}),
	)

	it.effect("copies only the allowlisted keys onto the span", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer({ baggageAttributes: ["tenant.id", "plan", "not.sent"] })
			yield* record(buffer)
			const [span] = buffer.drain()
			assert.strictEqual(stringAttribute(span, "tenant.id"), "acme")
			assert.strictEqual(stringAttribute(span, "plan"), "pro")
			// Propagated, but not on the allowlist: never stored.
			assert.isUndefined(stringAttribute(span, "user.email"))
			assert.strictEqual(span?.attributes.length, 2)
		}),
	)

	it.effect("copies onto every span of the trace, not just the root", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer({ baggageAttributes: ["tenant.id"] })
			yield* record(buffer, Effect.void.pipe(Effect.withSpan("child"), Effect.withSpan("root")))
			const spans = buffer.drain()
			assert.strictEqual(spans.length, 2)
			assert.isTrue(Arr.every(spans, (span) => stringAttribute(span, "tenant.id") === "acme"))
		}),
	)

	it.effect("lets an attribute the span sets itself win", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer({ baggageAttributes: ["tenant.id"] })
			const own = Effect.void.pipe(Effect.withSpan("op", { attributes: { "tenant.id": "explicit" } }))
			yield* record(buffer, own)
			const [span] = buffer.drain()
			assert.strictEqual(stringAttribute(span, "tenant.id"), "explicit")
			assert.strictEqual(span?.attributes.length, 1)
		}),
	)

	it.effect("does nothing when the fiber carries no baggage", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer({ baggageAttributes: ["tenant.id"] })
			yield* Effect.void.pipe(Effect.withSpan("op"), Effect.provide(buffer.tracerLayer))
			const [span] = buffer.drain()
			assert.deepStrictEqual(span?.attributes, [])
		}),
	)

	it.effect("skips a span that is not sampled", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer({ baggageAttributes: ["tenant.id"] })
			const parent = Tracer.externalSpan({
				traceId: Str.repeat(32)("a"),
				spanId: Str.repeat(16)("b"),
				sampled: false,
			})
			yield* record(buffer, Effect.void.pipe(Effect.withSpan("op", { parent })))
			assert.strictEqual(buffer.size(), 0)
		}),
	)
})

describe("baggageAttributes on a server request", () => {
	const handler = Effect.succeed(HttpServerResponse.empty()).pipe(Effect.withSpan("handler"))

	const serve = (
		buffer: ReturnType<typeof makeSpanBuffer>,
		app: Effect.Effect<
			HttpServerResponse.HttpServerResponse,
			unknown,
			HttpServerRequest.HttpServerRequest
		>,
	) =>
		app.pipe(
			Effect.provideService(
				HttpServerRequest.HttpServerRequest,
				HttpServerRequest.fromWeb(
					new Request("http://localhost/orders", {
						headers: { baggage: "tenant.id=acme,secret=x" },
					}),
				),
			),
			Effect.provide(buffer.tracerLayer),
		)

	const tenantOf = (spans: ReadonlyArray<OtlpSpan>, name: string) =>
		stringAttribute(
			Option.getOrUndefined(Arr.findFirst(spans, (span) => span.name === name)),
			"tenant.id",
		)

	it.effect("stores the request's baggage on the server span and the spans under it", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer({ baggageAttributes: ["tenant.id"] })
			// Baggage outside the tracer, so the server span starts with it in scope.
			yield* serve(buffer, HttpMiddleware.baggage(HttpMiddleware.tracer(handler)))
			const spans = buffer.drain()
			assert.strictEqual(spans.length, 2)
			assert.strictEqual(tenantOf(spans, "handler"), "acme")
			assert.strictEqual(tenantOf(spans, "GET"), "acme")
			assert.isFalse(Arr.some(spans, (span) => Arr.some(span.attributes, (a) => a.key === "secret")))
		}),
	)

	it.effect("reaches only the spans under the baggage middleware", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer({ baggageAttributes: ["tenant.id"] })
			yield* serve(buffer, HttpMiddleware.tracer(HttpMiddleware.baggage(handler)))
			const spans = buffer.drain()
			assert.strictEqual(tenantOf(spans, "handler"), "acme")
			assert.isUndefined(tenantOf(spans, "GET"))
		}),
	)
})
