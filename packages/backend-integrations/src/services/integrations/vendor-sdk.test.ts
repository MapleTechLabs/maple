import * as Vercel from "@distilled.cloud/vercel"
import * as VercelDrains from "@distilled.cloud/vercel/drains"
import { assert, it } from "@effect/vitest"
import {
	Effect,
	Layer,
	Redacted,
	Schema,
	Tracer,
	Array as Arr,
	Record as Rec,
	String as Str,
	Option,
} from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import * as VendorFake from "@maple/backend-testing/vendor-fake"
import type * as VendorHttp from "@maple/backend-platform/vendor-http"
import * as VendorSdk from "./vendor-sdk"

const BASE_URL = "https://api.acme.test"
const Drains = Schema.Struct({ drains: Schema.Array(Schema.Struct({ id: Schema.String })) })
const Drain = Schema.Struct({ id: Schema.String })

/** A client over `fake` with a real SDK, its own retries off, as a vendor module builds one. */
const withClient = <A, E>(
	fake: VendorFake.VendorFake,
	use: (client: ReturnType<typeof make>) => Effect.Effect<A, E>,
	rateLimitResetHeader?: string,
) =>
	Effect.gen(function* () {
		return yield* use(make(yield* HttpClient.HttpClient, rateLimitResetHeader))
	}).pipe(Effect.provide(Layer.merge(FetchHttpClient.layer, fake.layer)))

const make = (httpClient: HttpClient.HttpClient, rateLimitResetHeader?: string) =>
	VendorSdk.make({
		...Option.match(Option.fromUndefinedOr(rateLimitResetHeader), {
			onNone: () => undefined,
			onSome: (rateLimitResetHeader) => ({ rateLimitResetHeader }),
		}),
		httpClient,
		peerService: "acme",
		sdk: Layer.mergeAll(
			Vercel.credentials({ token: Redacted.make("secret_token"), apiBaseUrl: BASE_URL }),
			Layer.succeed(Vercel.Retry.Retry, { while: () => false }),
		),
		statusByTag: { Forbidden: 403, TooManyRequests: 429, BadGateway: 502, GatewayTimeout: 504 },
		toError: (error: VendorHttp.VendorHttpError) => error,
		timeout: "5 seconds",
	})

const listDrains = (client: ReturnType<typeof make>) =>
	client.call(Drains, VercelDrains.getDrains({ teamId: "team_1" }), { operation: "listing drains" })

const createDrain = (client: ReturnType<typeof make>) =>
	client.call(
		Drain,
		VercelDrains.createDrain({
			teamId: "team_1",
			name: "maple",
			projects: "all",
			schemas: { log: { version: "v1" } },
			delivery: { type: "http", endpoint: "https://in.test", encoding: "json", headers: {} },
		}),
		{ method: "POST" },
	)

const drainsRoute = (respond: VendorFake.VendorFakeRoute["respond"]): VendorFake.VendorFakeRoute => ({
	path: "/v1/drains",
	respond,
})

it.effect("VendorSdk", () =>
	Effect.gen(function* () {
		{
			// retries a read that met an upstream outage, and keeps the last status
			const fake = VendorFake.make({ routes: [drainsRoute(() => VendorFake.json({ error: {} }, 502))] })
			yield* withClient(fake, (client) =>
				Effect.gen(function* () {
					const error = yield* Effect.flip(VendorFake.elapsing(listDrains(client)))
					assert.deepStrictEqual([error.kind, error.status], ["upstream", 502])
					assert.strictEqual(fake.calls.length, 3)
				}),
			)
		}
		{
			// sends a create once, whatever the outage
			const fake = VendorFake.make({ routes: [drainsRoute(() => VendorFake.json({ error: {} }, 502))] })
			yield* withClient(fake, (client) =>
				Effect.gen(function* () {
					const error = yield* Effect.flip(VendorFake.elapsing(createDrain(client)))
					assert.deepStrictEqual([error.kind, error.status], ["upstream", 502])
					assert.strictEqual(fake.calls.length, 1)
				}),
			)
		}
		{
			// records one Client span per attempt with the path, and none of the SDK's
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
					drainsRoute(() => VendorFake.json({ error: { message: "Drains need a Pro plan" } }, 403)),
				],
			})
			yield* withClient(fake, (client) =>
				Effect.gen(function* () {
					yield* Effect.flip(listDrains(client))
					assert.deepStrictEqual(
						Arr.map(spans, (span) => [
							span.name,
							span.kind,
							span.status._tag === "Ended" ? span.status.exit._tag : "Open",
						]),
						[["VendorSdk.request", "client", "Success"]],
					)
					const attributes = Rec.fromEntries([...(spans[0]?.attributes ?? [])])
					assert.deepStrictEqual(
						[
							attributes["peer.service"],
							attributes["server.address"],
							attributes["url.path"],
							attributes["http.request.method"],
							attributes["http.response.status_code"],
							attributes["error.type"],
						],
						["acme", "api.acme.test", "/v1/drains", "GET", 403, "forbidden"],
					)
					// Neither the query nor the vendor's message reaches the span.
					assert.isFalse(Str.includes("team_1")(JSON.stringify(attributes)))
					assert.isFalse(Str.includes("Pro plan")(JSON.stringify(attributes)))
				}).pipe(Effect.withTracer(tracer)),
			)
		}
		{
			// keeps the vendor's message on a refusal, as the kit's `detail`
			const fake = VendorFake.make({
				routes: [
					drainsRoute(() => VendorFake.json({ error: { message: "Drains need a Pro plan" } }, 403)),
				],
			})
			yield* withClient(fake, (client) =>
				Effect.gen(function* () {
					const error = yield* Effect.flip(listDrains(client))
					assert.deepStrictEqual(
						[error.kind, error.status, error.detail],
						["forbidden", 403, "Drains need a Pro plan"],
					)
					assert.strictEqual(fake.calls[0]?.authorization, "Bearer secret_token")
				}),
			)
		}
		{
			// keeps no message from a refusal whose body had none
			const fake = VendorFake.make({ routes: [drainsRoute(() => VendorFake.text("", 403))] })
			yield* withClient(fake, (client) =>
				Effect.gen(function* () {
					const error = yield* Effect.flip(listDrains(client))
					assert.deepStrictEqual([error.kind, error.detail], ["forbidden", undefined])
				}),
			)
		}
		{
			// fails a 2xx body Maple cannot read as an invalid response
			const fake = VendorFake.make({ routes: [drainsRoute(() => VendorFake.json({ drains: "none" }))] })
			yield* withClient(fake, (client) =>
				Effect.gen(function* () {
					assert.strictEqual((yield* Effect.flip(listDrains(client))).kind, "invalid_response")
				}),
			)
		}
	}),
)
