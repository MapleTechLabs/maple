import { assert, describe, it } from "@effect/vitest"
import { Data, Effect, Option, Schema, Array as Arr } from "effect"
import * as ErrorReporter from "effect/ErrorReporter"

import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as HttpServerError from "effect/http/HttpServerError"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { makeSpanBuffer, type OtlpSpan } from "./flushable-tracer.js"

// A benign error flagged exactly the way Effect's RouteNotFound is.
class BenignError extends Data.TaggedError("BenignError")<{}> {
	override readonly [ErrorReporter.ignore] = true
}
// A real reportable failure (no ignore flag) — e.g. a 400/500.
class ReportableError extends Data.TaggedError("ReportableError")<{}> {}

// An anticipated 4xx business error (e.g. unauthorized / not-found).
class UnauthorizedError extends Data.TaggedError("UnauthorizedError")<{}> {}
class V2InvalidRequestError extends Schema.Error<V2InvalidRequestError>("@maple/http/v2/InvalidRequestError")(
	{ error: Schema.Struct({ type: Schema.Literal("invalid_request_error") }) },
) {}

const runSpan = (buffer: ReturnType<typeof makeSpanBuffer>, effect: Effect.Effect<unknown, unknown>) =>
	effect.pipe(Effect.withSpan("http.server GET"), Effect.provide(buffer.tracerLayer), Effect.exit)

describe("makeSpanBuffer ignored-failure drop", () => {
	it.effect("keeps a mixed ignored failure and defect", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer()
			yield* runSpan(buffer, Effect.fail(new BenignError()).pipe(Effect.ensuring(Effect.die("boom"))))
			assert.strictEqual(buffer.size(), 1)
		}),
	)
})

describe("makeSpanBuffer anticipated-error classification", () => {
	const tags = new Set(["UnauthorizedError"])

	it.effect("keeps an anticipated failure as an Ok span with no exception event", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer({ anticipatedErrorTags: tags })
			yield* runSpan(buffer, Effect.fail(new UnauthorizedError()))
			const [span] = buffer.drain()
			assert.isDefined(span)
			assert.strictEqual(span.status.code, 1 /* Ok */)
			assert.strictEqual(
				Arr.some(span.events, (event) => event.name === "exception"),
				false,
			)
		}),
	)

	it.effect("classifies Schema.Error failures by Error.name", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer({
				anticipatedErrorIdentifiers: new Set(["@maple/http/v2/InvalidRequestError"]),
			})
			yield* runSpan(
				buffer,
				Effect.fail(new V2InvalidRequestError({ error: { type: "invalid_request_error" } })),
			)
			const [span] = buffer.drain()
			assert.isDefined(span)
			assert.strictEqual(span.status.code, 1 /* Ok */)
			assert.strictEqual(
				Arr.some(span.events, (event) => event.name === "exception"),
				false,
			)
		}),
	)

	it.effect("still marks an unclassified failure as an Error span with an exception event", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer({ anticipatedErrorTags: tags })
			yield* runSpan(buffer, Effect.fail(new ReportableError()))
			const [span] = buffer.drain()
			assert.isDefined(span)
			assert.strictEqual(span.status.code, 2 /* Error */)
			assert.strictEqual(
				Arr.some(span.events, (event) => event.name === "exception"),
				true,
			)
		}),
	)

	it.effect("marks Error when an anticipated error is mixed with a defect", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer({ anticipatedErrorTags: tags })
			yield* runSpan(
				buffer,
				Effect.fail(new UnauthorizedError()).pipe(Effect.ensuring(Effect.die("boom"))),
			)
			const [span] = buffer.drain()
			assert.isDefined(span)
			assert.strictEqual(span.status.code, 2 /* Error */)
		}),
	)

	it.effect("marks Error for an anticipated tag when no tags are configured", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer()
			yield* runSpan(buffer, Effect.fail(new UnauthorizedError()))
			const [span] = buffer.drain()
			assert.isDefined(span)
			assert.strictEqual(span.status.code, 2 /* Error */)
		}),
	)

	// An interrupt co-occurring with an anticipated failure is NOT an error:
	// interrupts are normal fiber control flow, so the span stays Ok (unlike a
	// defect, which forces Error). Pins the Die-vs-Interrupt asymmetry.
	it.effect("keeps Ok when an anticipated error is mixed with an interrupt", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer({ anticipatedErrorTags: tags })
			yield* runSpan(
				buffer,
				Effect.fail(new UnauthorizedError()).pipe(Effect.ensuring(Effect.interrupt)),
			)
			const [span] = buffer.drain()
			assert.isDefined(span)
			assert.strictEqual(span.status.code, 1 /* Ok */)
			assert.strictEqual(
				Arr.some(span.events, (event) => event.name === "exception"),
				false,
			)
		}),
	)
})

describe("makeSpanBuffer rendered 5xx responses", () => {
	// A server span whose handler answered with a plain response — no failure in
	// the Effect, only the status code the HTTP tracer stamps on the span.
	const respond = (
		buffer: ReturnType<typeof makeSpanBuffer>,
		status: number,
		kind: "server" | "internal",
	) =>
		Effect.annotateCurrentSpan({
			"http.request.method": "GET",
			"url.path": "/api/sync/shape",
			"http.response.status_code": status,
		}).pipe(Effect.withSpan("http.server GET", { kind }), Effect.provide(buffer.tracerLayer))

	it.effect("records a 5xx on a server span as Error with an exception event", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer()
			yield* respond(buffer, 500, "server")
			const [span] = buffer.drain()
			assert.isDefined(span)
			assert.strictEqual(span.status.code, 2 /* Error */)
			assert.strictEqual(span.status.message, "HTTP 500 (GET /api/sync/shape)")
			const exception = Option.getOrThrow(
				Arr.findFirst(span.events, (event) => event.name === "exception"),
			)
			assert.deepStrictEqual(attributeOf(exception, "exception.type"), {
				stringValue: "HttpServerErrorResponse",
			})
		}),
	)

	// `@effect/platform-node` builds these when writing the response fails.
	const writeFailures = [
		["a cause", { cause: new Error("socket hang up") }],
		["a description", { description: "Error writing raw response" }],
		["both", { description: "Error writing raw response", cause: new Error("socket hang up") }],
	] as const

	for (const [label, detail] of writeFailures) {
		it.effect(`keeps a failed response write carrying ${label} as its own error`, () =>
			Effect.gen(function* () {
				const buffer = makeSpanBuffer()
				const error = new HttpServerError.HttpServerError({
					reason: new HttpServerError.ResponseError({
						request: HttpServerRequest.fromWeb(new Request("http://localhost/api/sync/shape")),
						response: HttpServerResponse.empty({ status: 500 }),
						...detail,
					}),
				})
				yield* Effect.annotateCurrentSpan({ "http.response.status_code": 500 }).pipe(
					Effect.andThen(Effect.fail(error)),
					Effect.withSpan("GET", { kind: "server" }),
					Effect.provide(buffer.tracerLayer),
					Effect.ignore,
				)
				const [span] = buffer.drain()
				assert.isDefined(span)
				assert.strictEqual(span.status.code, 2 /* Error */)
				const types = Arr.map(
					Arr.filter(span.events, (event) => event.name === "exception"),
					(event) => attributeOf(event, "exception.type"),
				)
				assert.deepStrictEqual(types, [{ stringValue: "HttpServerError" }])
			}),
		)
	}
})

describe("makeSpanBuffer raw HTTP client spans", () => {
	// A real Effect HttpClient over a stubbed fetch, so Effect itself ends the client span.
	const request = (
		buffer: ReturnType<typeof makeSpanBuffer>,
		fetch: () => Promise<Response>,
		handle: (
			response: Effect.Effect<HttpClientResponse.HttpClientResponse, unknown, HttpClient.HttpClient>,
		) => Effect.Effect<unknown, unknown, HttpClient.HttpClient> = (response) => response,
	) =>
		handle(HttpClient.get("https://api.test/v1/things")).pipe(
			Effect.withSpan("caller"),
			Effect.provide(FetchHttpClient.layer),
			Effect.provideService(FetchHttpClient.Fetch, fetch),
			Effect.provide(buffer.tracerLayer),
			Effect.exit,
		)
	const clientSpan = (spans: ReadonlyArray<OtlpSpan>) =>
		Option.getOrThrow(Arr.findFirst(spans, (span) => span.kind === 3 /* client */))

	const hasException = (span: OtlpSpan) => Arr.some(span.events, (event) => event.name === "exception")
	const failToFetch = () => Promise.reject(new TypeError("Failed to fetch"))

	it.effect("exports a transport failure as Unset when the connection was lost mid-request", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer({ watchConnection: () => () => "page_unload" })
			yield* request(buffer, failToFetch)
			const span = clientSpan(buffer.drain())
			assert.strictEqual(span.status.code, 0 /* Unset */)
			assert.isFalse(hasException(span))
			assert.deepStrictEqual(attributeOf(span, "maple.connection_lost"), { stringValue: "page_unload" })
		}),
	)
})

describe("makeSpanBuffer restore", () => {
	it.effect("keeps older failed telemetry and discards newest overflow", () =>
		Effect.gen(function* () {
			const dropped: Array<number> = []
			const buffer = makeSpanBuffer({ onFull: (count) => dropped.push(count) })
			yield* runSpan(buffer, Effect.succeed("old"))
			const [oldest] = buffer.drain()
			yield* Effect.undefined.pipe(Effect.withSpan("newest"), Effect.provide(buffer.tracerLayer))
			const [newest] = buffer.drain()
			assert.isDefined(oldest)
			assert.isDefined(newest)

			buffer.restore([oldest, ...Array.from({ length: 10_000 }, () => newest)], buffer.epoch())
			const restored = buffer.drain()
			assert.strictEqual(restored.length, 10_000)
			assert.strictEqual(restored[0]?.name, "http.server GET")
			assert.strictEqual(restored.at(-1)?.name, "newest")
			assert.deepStrictEqual(dropped, [1])
		}),
	)
})

const attributeOf = <V>(
	span: { readonly attributes: ReadonlyArray<{ readonly key: string; readonly value: V }> },
	key: string,
) =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(span.attributes, (attribute) => attribute.key === key),
			(attribute) => attribute.value,
		),
	)

describe("makeSpanBuffer captureException", () => {
	it("stays silent while capture is disabled by consent", () => {
		const buffer = makeSpanBuffer()
		buffer.setDisabled(true)
		buffer.captureException(new Error("boom"))
		assert.strictEqual(buffer.size(), 0)
	})
})

describe("makeSpanBuffer consent window", () => {
	const spanAcross = (buffer: ReturnType<typeof makeSpanBuffer>, during: () => void) =>
		Effect.sync(during).pipe(Effect.withSpan("crosses.consent"), Effect.provide(buffer.tracerLayer))

	it.effect("drops a span that started before consent was granted", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer()
			buffer.setDisabled(true)
			yield* spanAcross(buffer, () => buffer.setDisabled(false))
			assert.strictEqual(buffer.size(), 0)
		}),
	)

	it.effect("drops a span that lived through a revoke and a new grant", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer()
			yield* spanAcross(buffer, () => {
				buffer.setDisabled(true)
				buffer.setDisabled(false)
			})
			assert.strictEqual(buffer.size(), 0)
		}),
	)

	it.effect("keeps spans that start after the grant", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer()
			buffer.setDisabled(true)
			buffer.setDisabled(false)
			yield* spanAcross(buffer, () => {})
			assert.strictEqual(buffer.size(), 1)
		}),
	)
})

describe("makeSpanBuffer anticipated-error predicate and 5xx precedence", () => {
	class SqlError extends Data.TaggedError("SqlError")<{ readonly code: string }> {}

	it.effect("isAnticipatedError marks only the failures it matches", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer({
				isAnticipatedError: (error) => error instanceof SqlError && error.code === "23505",
			})
			yield* runSpan(buffer, Effect.fail(new SqlError({ code: "23505" })))
			yield* runSpan(buffer, Effect.fail(new SqlError({ code: "57014" })))
			assert.deepStrictEqual(
				Arr.map(buffer.drain(), (span) => span.status.code),
				[1 /* Ok */, 2 /* Error */],
			)
		}),
	)

	it.effect("keeps a server span that answered 5xx as Error even when the failure is anticipated", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer({ anticipatedErrorIdentifiers: ["UnauthorizedError"] })
			yield* Effect.annotateCurrentSpan("http.response.status_code", 500).pipe(
				Effect.andThen(Effect.fail(new UnauthorizedError())),
				Effect.withSpan("http.server GET", { kind: "server" }),
				Effect.provide(buffer.tracerLayer),
				Effect.exit,
			)
			const [span] = buffer.drain()
			assert.isDefined(span)
			assert.strictEqual(span.status.code, 2 /* Error */)
			assert.deepStrictEqual(
				attributeOf(
					Option.getOrThrow(Arr.findFirst(span.events, (event) => event.name === "exception")),
					"exception.type",
				),
				{ stringValue: "UnauthorizedError" },
			)
		}),
	)

	it.effect("includeCauseInStack appends the cause chain to the stacktrace", () =>
		Effect.gen(function* () {
			const failure = new Error("outer", { cause: new Error("inner") })
			const stacktrace = (buffer: ReturnType<typeof makeSpanBuffer>) =>
				attributeOf(
					Option.getOrThrow(
						Arr.findFirst(
							Arr.getUnsafe(buffer.drain(), 0).events,
							(event) => event.name === "exception",
						),
					),
					"exception.stacktrace",
				)?.stringValue
			const withCause = makeSpanBuffer({ includeCauseInStack: true })
			const without = makeSpanBuffer()
			yield* runSpan(withCause, Effect.fail(failure))
			yield* runSpan(without, Effect.fail(failure))
			assert.include(stacktrace(withCause), "inner")
			assert.notInclude(stacktrace(without), "inner")
		}),
	)
})
