import { assert, describe, it } from "@effect/vitest"
import { Number as Num, Effect, Layer, Option, Schema, Tracer, Array as Arr, Record as Rec } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import * as VendorFake from "@maple/backend-testing/vendor-fake"
import * as VendorHttp from "@maple/backend-platform/vendor-http"

class AcmeError extends Schema.TaggedError<AcmeError>()("@maple/backend/test/AcmeError", {
	message: Schema.String,
	kind: Schema.String,
	status: Schema.optionalKey(Schema.Number),
	retryAfterSeconds: Schema.optionalKey(Schema.Number),
}) {}

const toError = (error: VendorHttp.VendorHttpError) =>
	new AcmeError({
		message: error.message,
		kind: error.kind,
		...Option.match(Option.fromUndefinedOr(error.status), {
			onNone: () => undefined,
			onSome: (status) => ({ status }),
		}),
		...Option.match(Option.fromUndefinedOr(error.retryAfterSeconds), {
			onNone: () => undefined,
			onSome: (retryAfterSeconds) => ({ retryAfterSeconds }),
		}),
	})

const Item = Schema.Struct({ id: Schema.String })
const Page = Schema.Struct({ items: Schema.Array(Item), next: Schema.optionalKey(Schema.String) })

/** A client over `fake`, the way a vendor module builds one. */
const withClient = <A, E>(
	fake: VendorFake.VendorFake,
	use: (client: VendorHttp.VendorHttpClient<AcmeError>) => Effect.Effect<A, E>,
	overrides: Partial<VendorHttp.VendorHttpOptions<AcmeError>> = {},
) =>
	Effect.gen(function* () {
		const httpClient = yield* HttpClient.HttpClient
		return yield* use(
			VendorHttp.make({
				httpClient,
				peerService: "acme",
				baseUrl: "https://api.acme.test",
				auth: VendorHttp.bearer("secret_token"),
				toError,
				timeout: "5 seconds",
				rateLimitResetHeader: "x-ratelimit-reset",
				...overrides,
			}),
		)
	}).pipe(Effect.provide(Layer.merge(FetchHttpClient.layer, fake.layer)))

/** Answers with `replies` in turn, the last one for good. */
const sequence = (replies: ReadonlyArray<() => Response>) => {
	let served = 0
	return () => {
		const reply = replies[Num.ReducerMin.combine(served, replies.length - 1)]
		served++
		return reply?.()
	}
}

describe("VendorHttp", () => {
	it.effect("fails a malformed base URL in the typed channel instead of throwing", () =>
		Effect.gen(function* () {
			{
				const fake = VendorFake.make({ routes: [] })
				yield* withClient(
					fake,
					(client) =>
						Effect.gen(function* () {
							const error = yield* Effect.flip(client.json(Page, { path: "/v1/items" }))
							assert.strictEqual(error.kind, "upstream")
							assert.strictEqual(fake.calls.length, 0)
						}),
					{ baseUrl: "api.acme.test" },
				)
			}
			{
				// waits out a short retry-after on a 429 and sends the request again
				const fake = VendorFake.make({
					routes: [
						{
							path: "/v1/items",
							respond: sequence([
								() => VendorFake.json({ message: "slow down" }, 429, { "retry-after": "3" }),
								() => VendorFake.json({ items: [{ id: "a" }] }),
							]),
						},
					],
				})
				yield* withClient(fake, (client) =>
					Effect.gen(function* () {
						const page = yield* VendorFake.elapsing(client.json(Page, { path: "/v1/items" }))
						assert.deepStrictEqual(page.items, [{ id: "a" }])
						assert.strictEqual(fake.calls.length, 2)
						assert.strictEqual(fake.calls[0]?.authorization, "Bearer secret_token")
					}),
				)
			}
			{
				// classifies refusals, with a client's own override
				const statuses = [401, 403, 404, 410, 400]
				const fake = VendorFake.make({
					routes: [
						{
							respond: (request) => VendorFake.json({}, Number(request.search.get("status"))),
						},
					],
				})
				yield* withClient(fake, (client) =>
					Effect.forEach(statuses, (status) =>
						Effect.flip(client.text({ path: "/v1/x", query: { status: String(status) } })).pipe(
							Effect.map((error) => error.kind),
						),
					).pipe(
						Effect.map((kinds) =>
							assert.deepStrictEqual(kinds, [
								"unauthorized",
								"forbidden",
								"not_found",
								"not_found",
								"upstream",
							]),
						),
					),
				)
			}
			{
				// pages until the vendor has no next cursor, and stops at the cap
				const pages = new Map([
					["", { items: [{ id: "1" }], next: "p2" }],
					["p2", { items: [{ id: "2" }], next: "p3" }],
					["p3", { items: [{ id: "3" }] }],
				])
				const fake = VendorFake.make({
					routes: [
						{
							path: "/v1/items",
							respond: (request) =>
								VendorFake.json(pages.get(request.search.get("cursor") ?? "")),
						},
					],
				})
				const paging = (maxPages: number) => ({
					schema: Page,
					maxPages,
					request: (cursor: Option.Option<string>) => ({
						path: "/v1/items",
						query: { limit: "1", cursor: Option.getOrUndefined(cursor) },
					}),
					next: (page: typeof Page.Type) => Option.fromUndefinedOr(page.next),
				})
				yield* withClient(fake, (client) =>
					Effect.gen(function* () {
						const all = yield* client.paginate(paging(10))
						assert.deepStrictEqual(
							Arr.flatMap(all.pages, (page) => Arr.map(page.items, (item) => item.id)),
							["1", "2", "3"],
						)
						assert.isTrue(all.complete)
						assert.deepStrictEqual(
							Arr.map(fake.calls, (call) => call.url.search),
							["?limit=1", "?limit=1&cursor=p2", "?limit=1&cursor=p3"],
						)
						const capped = yield* client.paginate(paging(2))
						assert.deepStrictEqual([capped.pages.length, capped.complete], [2, false])
					}),
				)
			}
		}),
	)

	it.effect("fails the attempt span only on an undecodable answer, not on a refusal or outage", () =>
		Effect.gen(function* () {
			{
				const spans: Array<Tracer.NativeSpan> = []
				const tracer = Tracer.make({
					span(options) {
						const span = new Tracer.NativeSpan(options)
						spans.push(span)
						return span
					},
				})
				const fake = VendorFake.make({
					routes: [
						{ path: "/v1/forbidden", respond: () => VendorFake.json({}, 403) },
						{ path: "/v1/plan", respond: () => VendorFake.json({}, 402) },
						{ path: "/v1/down", respond: () => VendorFake.json({}, 503) },
						{ path: "/v1/garbled", respond: () => VendorFake.json({ nope: true }) },
					],
				})
				const paths = ["/v1/forbidden", "/v1/plan", "/v1/down", "/v1/garbled"]
				yield* withClient(
					fake,
					(client) =>
						Effect.forEach(paths, (path) => Effect.flip(client.json(Page, { path })), {
							discard: true,
						}).pipe(Effect.withTracer(tracer)),
					{ retry: false },
				).pipe(
					Effect.map(() => {
						const outcome = Arr.map(spans, (span) => [
							span.attributes.get("url.path"),
							span.attributes.get("error.type"),
							span.status._tag === "Ended" ? span.status.exit._tag : "Open",
						])
						assert.deepStrictEqual(outcome, [
							["/v1/forbidden", "forbidden", "Success"],
							["/v1/plan", "upstream", "Success"],
							["/v1/down", "upstream", "Success"],
							["/v1/garbled", "invalid_response", "Failure"],
						])
					}),
				)
			}
			{
				// vendorCallSpan keeps an expected failure off the span and still fails the call
				const spans: Array<Tracer.NativeSpan> = []
				const tracer = Tracer.make({
					span(options) {
						const span = new Tracer.NativeSpan(options)
						spans.push(span)
						return span
					},
				})
				const call = (error: AcmeError) =>
					Effect.fail(error).pipe(
						VendorHttp.vendorCallSpan("Acme.call", (failure: AcmeError) =>
							failure.kind === "forbidden" ? failure.kind : undefined,
						),
					)
				yield* Effect.gen(function* () {
					const refused = yield* Effect.flip(
						call(new AcmeError({ message: "no", kind: "forbidden" })),
					)
					const broken = yield* Effect.flip(
						call(new AcmeError({ message: "bad", kind: "invalid_response" })),
					)
					assert.deepStrictEqual([refused.kind, broken.kind], ["forbidden", "invalid_response"])
					assert.deepStrictEqual(
						Arr.map(spans, (span) => [
							span.attributes.get("error.type"),
							span.status._tag === "Ended" ? span.status.exit._tag : "Open",
						]),
						[
							["forbidden", "Success"],
							[undefined, "Failure"],
						],
					)
				}).pipe(Effect.withTracer(tracer))
			}
			{
				// vendorSdkRequestSpan keeps the SDK's own spans out and a refusal off its Client span
				const spans: Array<Tracer.NativeSpan> = []
				const tracer = Tracer.make({
					span(options) {
						const span = new Tracer.NativeSpan(options)
						spans.push(span)
						return span
					},
				})
				// Stands in for an SDK operation, which opens its own span and fails it on a refusal.
				const call = (error: AcmeError) =>
					Effect.fail(error).pipe(
						Effect.withSpan("Sdk.GetThing"),
						VendorHttp.vendorSdkRequestSpan("Acme.request", "acme", (failure: AcmeError) =>
							failure.kind === "forbidden" ? failure.kind : undefined,
						),
					)
				yield* Effect.gen(function* () {
					yield* Effect.flip(call(new AcmeError({ message: "vendor words", kind: "forbidden" })))
					yield* Effect.flip(call(new AcmeError({ message: "bad", kind: "invalid_response" })))
					assert.deepStrictEqual(
						Arr.map(spans, (span) => [
							span.name,
							span.kind,
							span.attributes.get("peer.service"),
							span.attributes.get("error.type"),
							span.status._tag === "Ended" ? span.status.exit._tag : "Open",
						]),
						[
							["Acme.request", "client", "acme", "forbidden", "Success"],
							["Acme.request", "client", "acme", undefined, "Failure"],
						],
					)
				}).pipe(Effect.withTracer(tracer))
			}
		}),
	)

	it.effect("records one Client span per attempt with the path, never the query or token", () => {
		const spans: Array<Tracer.NativeSpan> = []
		const tracer = Tracer.make({
			span(options) {
				const span = new Tracer.NativeSpan(options)
				spans.push(span)
				return span
			},
		})
		const fake = VendorFake.make({
			routes: [{ path: "/v1/items", respond: () => VendorFake.json({ items: [] }) }],
		})
		return withClient(fake, (client) =>
			client
				.json(Page, { path: "/v1/items", query: { api_key: "leaky" }, operation: "listing items" })
				.pipe(Effect.withTracer(tracer)),
		).pipe(
			Effect.map(() => {
				assert.deepStrictEqual(
					Arr.map(spans, (span) => [span.name, span.kind]),
					[["VendorHttp.request", "client"]],
				)
				const attributes = Rec.fromEntries([...(spans[0]?.attributes ?? [])])
				assert.deepStrictEqual(attributes, {
					"peer.service": "acme",
					"http.request.method": "GET",
					"server.address": "api.acme.test",
					"url.scheme": "https",
					"url.path": "/v1/items",
					"maple.vendor.operation": "listing items",
					"http.response.status_code": 200,
				})
				assert.notInclude(JSON.stringify(attributes), "leaky")
				assert.notInclude(JSON.stringify(attributes), "secret_token")
			}),
		)
	})
})
