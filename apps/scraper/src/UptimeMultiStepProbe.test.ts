import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Schema, Array as Arr, String as Str } from "effect"
import { FetchHttpClient } from "effect/http"
import {
	UPTIME_MAX_HEADER_VALUE_LENGTH,
	UPTIME_MAX_URL_LENGTH,
	UptimeMultiStepConfig,
} from "@maple/domain/uptime"
import { HostResolver } from "@maple/safe-fetch/dns"
import { type RecordedRequest, stubFetch } from "./testing/stub-fetch"
import { fixedResolver } from "./testing/uptime"
import { UptimeHttpProbe } from "./UptimeHttpProbe"
import { UptimeMultiStepProbe } from "./UptimeMultiStepProbe"

const ProbeLive = UptimeMultiStepProbe.layer.pipe(
	Layer.provide(UptimeHttpProbe.layer),
	Layer.provide(FetchHttpClient.layer),
	Layer.provide(
		Layer.succeed(
			HostResolver,
			fixedResolver(
				new Map([
					["api.example.com", ["93.184.216.34"]],
					["inside.example.com", ["10.0.0.7"]],
				]),
			),
		),
	),
)

const TRACE = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" }
const decodeConfig = Schema.decodeUnknownSync(UptimeMultiStepConfig)

const repeat = (text: string, count: number) => Str.repeat(count)(text)

const step = (name: string, url: string, overrides: Record<string, unknown> = {}) => ({
	name,
	method: "GET",
	url,
	headers: {},
	assertions: [],
	extract: [],
	...overrides,
})

const LOGIN_THEN_ORDERS = decodeConfig({
	_tag: "multistep",
	timeoutMs: 30_000,
	steps: [
		step("Log in", "https://api.example.com/login", {
			method: "POST",
			body: '{"user":"probe"}',
			headers: { "content-type": "application/json" },
			extract: [
				{ name: "token", from: { _tag: "json_path", path: "session.token" } },
				{ name: "region", from: { _tag: "header", name: "X-Region" } },
			],
		}),
		step("List orders", "https://api.example.com/orders?region={{region}}", {
			headers: { authorization: "Bearer {{token}}" },
			assertions: [{ _tag: "body", op: "contains", value: "orders" }],
		}),
	],
})

const run = (
	config: typeof LOGIN_THEN_ORDERS,
	recorded: Array<RecordedRequest>,
	respond: Parameters<typeof stubFetch>[1],
) =>
	Effect.gen(function* () {
		const probe = yield* UptimeMultiStepProbe
		return yield* probe.probe(config, TRACE)
	}).pipe(Effect.provideService(FetchHttpClient.Fetch, stubFetch(recorded, respond)))

describe("UptimeMultiStepProbe", () => {
	it.effect("carries extracted values into later steps, each under its own child span id", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const recorded: Array<RecordedRequest> = []
				const outcome = yield* run(LOGIN_THEN_ORDERS, recorded, (request) =>
					Str.endsWith("/login")(request.url)
						? new Response('{"session":{"token":"t-123"}}', {
								status: 200,
								headers: { "x-region": "eu" },
							})
						: new Response('{"orders":[]}', { status: 200 }),
				)
				assert.deepStrictEqual(
					{ ok: outcome.ok, statusCode: outcome.statusCode, error: outcome.error },
					{ ok: true, statusCode: 200, error: null },
				)
				const [login, orders] = recorded
				assert.strictEqual(login?.method, "POST")
				assert.strictEqual(login?.body, '{"user":"probe"}')
				assert.strictEqual(orders?.url, "https://93.184.216.34/orders?region=eu")
				assert.strictEqual(orders?.headers.authorization, "Bearer t-123")
				const steps = outcome.steps ?? []
				assert.deepStrictEqual(
					Arr.map(steps, (run) => [run.name, run.outcome.ok]),
					[
						["Log in", true],
						["List orders", true],
					],
				)
				// Each request's traceparent is its step's span, in the check's trace.
				assert.deepStrictEqual(
					Arr.map(recorded, (request) => request.headers.traceparent),
					Arr.map(steps, (run) => `00-${TRACE.traceId}-${run.spanId}-01`),
				)
				assert.notStrictEqual(steps[0]?.spanId, steps[1]?.spanId)
				// Each run keeps its configured URL: the filled-in one carries the region read from a response.
				assert.deepStrictEqual(
					Arr.map(steps, (run) => run.url),
					["https://api.example.com/login", "https://api.example.com/orders?region={{region}}"],
				)
			}).pipe(Effect.provide(ProbeLive))

			// refuses a step whose interpolated URL reaches a private address
			yield* Effect.gen(function* () {
				const recorded: Array<RecordedRequest> = []
				const config = decodeConfig({
					_tag: "multistep",
					timeoutMs: 30_000,
					steps: [
						step("Discover", "https://api.example.com/discover", {
							extract: [{ name: "next", from: { _tag: "json_path", path: "next" } }],
						}),
						step("Follow", "{{next}}"),
					],
				})
				const outcome = yield* run(
					config,
					recorded,
					() => new Response('{"next":"https://inside.example.com/admin"}', { status: 200 }),
				)
				assert.strictEqual(outcome.errorType, "ssrf_refused")
				assert.match(outcome.error ?? "", /^Step 2 \(Follow\): Refused to connect/u)
				// The private host was never dialled.
				assert.strictEqual(recorded.length, 1)
			}).pipe(Effect.provide(ProbeLive))

			// fails the step a response value would break the header of, without sending it
			yield* Effect.gen(function* () {
				const recorded: Array<RecordedRequest> = []
				const outcome = yield* run(
					LOGIN_THEN_ORDERS,
					recorded,
					() =>
						new Response('{"session":{"token":"a\\r\\nX-Injected: 1"}}', {
							status: 200,
							headers: { "x-region": "eu" },
						}),
				)
				assert.strictEqual(
					outcome.error,
					"Step 2 (List orders): Header authorization has a character an HTTP header cannot carry (a line break, a control or non-Latin-1 character)",
				)
				assert.strictEqual(recorded.length, 1)
			}).pipe(Effect.provide(ProbeLive))
		}),
	)

	/** A first step that extracts `value` from its response, then `second` using it. */
	const discoverThen = (second: Record<string, unknown>) =>
		decodeConfig({
			_tag: "multistep",
			timeoutMs: 30_000,
			steps: [
				step("Discover", "https://api.example.com/discover", {
					extract: [{ name: "value", from: { _tag: "json_path", path: "value" } }],
				}),
				second,
			],
		})
	const answering = (value: string) => () => Response.json({ value })

	it.effect("fails a step whose filled URL or header passes the size a saved one may have", () =>
		Effect.gen(function* () {
			const recorded: Array<RecordedRequest> = []
			// Each value fits a variable; used more than once, the result does not fit.
			const value = repeat("s3cr3t", Math.ceil(UPTIME_MAX_URL_LENGTH / 6))
			const url = yield* run(
				discoverThen(step("Use", "https://api.example.com/use?v={{value}}")),
				recorded,
				answering(value),
			)
			assert.strictEqual(
				url.error,
				"Step 2 (Use): The URL is too long once its variables are filled in",
			)
			const repeats = Math.ceil(UPTIME_MAX_HEADER_VALUE_LENGTH / value.length) + 1
			const header = yield* run(
				discoverThen(
					step("Use", "https://api.example.com/use", {
						headers: { "x-value": repeat("{{value}}", repeats) },
					}),
				),
				recorded,
				answering(value),
			)
			assert.strictEqual(
				header.error,
				"Step 2 (Use): A header value is too long once its variables are filled in",
			)
			// Only the two first steps were sent.
			assert.deepStrictEqual(
				Arr.map(recorded, (request) => request.url),
				["https://93.184.216.34/discover", "https://93.184.216.34/discover"],
			)
		}).pipe(Effect.provide(ProbeLive)),
	)
})
