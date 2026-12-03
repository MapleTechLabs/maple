import { assert, describe, it } from "@effect/vitest"
import { generateKeyPairSync } from "node:crypto"
import { ConfigProvider, Effect, Layer, Tracer, Array as Arr, String as Str, Option } from "effect"
import { EnvTestLive } from "@maple/backend/testing/env-test-support"
import { makeRecordingTracer, spansNamed } from "@maple/backend/testing/recording-tracer"
import { GithubAppClient } from "@maple/backend/services/integrations/vcs/vendor/github/GithubAppClient"
import { fakeGithubHttp } from "@maple/backend/services/integrations/vcs/__tests__/harness"

// The GitHub REST call must be a Client-kind span carrying `peer.service` —
// that pair is what draws the GitHub node and its edge on the service map. An
// Internal span with neither leaves the whole dependency invisible there, so
// these assertions are the regression guard for that (see maple-audit MAP-01).

const privateKey = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	publicKeyEncoding: { type: "spki", format: "pem" },
	privateKeyEncoding: { type: "pkcs8", format: "pem" },
}).privateKey

const env = EnvTestLive.pipe(
	Layer.provide(
		ConfigProvider.layer(
			ConfigProvider.fromUnknown({
				PORT: "3472",
				TINYBIRD_HOST: "https://api.tinybird.co",
				TINYBIRD_TOKEN: "test-token",
				MAPLE_AUTH_MODE: "self_hosted",
				MAPLE_ROOT_PASSWORD: "test-root-password",
				MAPLE_DEFAULT_ORG_ID: "default",
				MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
				MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
				GITHUB_APP_ID: "123456",
				GITHUB_APP_PRIVATE_KEY: privateKey,
			}),
		),
	),
)

const requestSpans = (spans: ReadonlyArray<Tracer.NativeSpan>) => spansNamed(spans, "VendorHttp.request")

const jsonResponse = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const stubHttp = (respond: () => Response) => fakeGithubHttp(() => respond())

describe("GithubAppClient request span", () => {
	it.effect("emits a Client-kind span with peer.service and HTTP attributes", () => {
		const layer = Layer.effect(GithubAppClient, GithubAppClient.make).pipe(
			Layer.provide(
				stubHttp(() =>
					jsonResponse({
						id: 42,
						account: { login: "octo", id: 7, type: "Organization" },
						repository_selection: "all",
					}),
				),
			),
			Layer.provide(env),
		)

		return Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const client = yield* GithubAppClient

			yield* client.getInstallation("42").pipe(Effect.withTracer(tracer))

			const [span, ...rest] = requestSpans(spans)
			assert.isDefined(span)
			assert.deepStrictEqual(rest, [], "one HTTP span per GitHub call")
			assert.strictEqual(span.kind, "client")
			assert.strictEqual(span.attributes.get("peer.service"), "github")
			assert.strictEqual(span.attributes.get("server.address"), "api.github.com")
			assert.strictEqual(span.attributes.get("url.path"), "/app/installations/42")
			assert.strictEqual(span.attributes.get("http.request.method"), "GET")
			assert.strictEqual(span.attributes.get("http.response.status_code"), 200)
		}).pipe(Effect.provide(layer))
	})

	it.effect("ends the review span Ok when GitHub declines a review line", () => {
		const layer = Layer.effect(GithubAppClient, GithubAppClient.make).pipe(
			Layer.provide(
				fakeGithubHttp(({ url }) =>
					Str.endsWith("/access_tokens")(url)
						? jsonResponse({ token: "installation-token", expires_at: "2099-01-01T00:00:00Z" })
						: jsonResponse(
								{ message: "Unprocessable Entity", errors: ["Line could not be resolved"] },
								422,
							),
				),
			),
			Layer.provide(env),
		)

		return Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const client = yield* GithubAppClient
			const review = yield* client
				.createPullRequestReview("42", "octo", "shop", 7, {
					commitId: Str.repeat(40)("a"),
					body: "notes",
					comments: [{ path: "a.ts", line: 999, body: "add a span" }],
				})
				.pipe(Effect.withTracer(tracer))

			assert.isTrue(Option.isNone(review))
			const [span] = spansNamed(spans, "GithubAppClient.createPullRequestReview")
			assert.isDefined(span)
			assert.isTrue(span.status._tag === "Ended" && span.status.exit._tag === "Success")
		}).pipe(Effect.provide(layer))
	})

	it.effect("records the upstream status on a failing call", () => {
		const layer = Layer.effect(GithubAppClient, GithubAppClient.make).pipe(
			Layer.provide(stubHttp(() => jsonResponse({ message: "Not Found" }, 404))),
			Layer.provide(env),
		)

		return Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const client = yield* GithubAppClient

			const exit = yield* client.getInstallation("42").pipe(Effect.withTracer(tracer), Effect.exit)
			assert.isTrue(exit._tag === "Failure")

			// The status lands on the span even though the call failed, so an upstream
			// 4xx/5xx is attributable without reading the error message.
			const [span] = requestSpans(spans)
			assert.isDefined(span)
			assert.strictEqual(span.attributes.get("http.response.status_code"), 404)
			assert.strictEqual(span.attributes.get("peer.service"), "github")
		}).pipe(Effect.provide(layer))
	})

	it.effect("does not record the search query text on the span", () => {
		const layer = Layer.effect(GithubAppClient, GithubAppClient.make).pipe(
			Layer.provide(
				stubHttp(() =>
					jsonResponse({ token: "installation-token", expires_at: "2099-01-01T00:00:00Z" }),
				),
			),
			Layer.provide(env),
		)

		return Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const client = yield* GithubAppClient

			// The token mint succeeds; the search decode then fails on the same stub —
			// irrelevant here, the span for the search request is what is under test.
			yield* client
				.searchCode("42", "octo", "shop", "card declined", undefined, 5)
				.pipe(Effect.withTracer(tracer), Effect.exit)

			const searchSpan = Option.getOrThrow(
				Arr.findFirst(requestSpans(spans), (span) =>
					Str.includes("/search/code")(String(span.attributes.get("url.path"))),
				),
			)
			// `url.path` on purpose, never `url.full`: the query carries the caller's
			// raw search text, which has no business in telemetry.
			assert.isUndefined(searchSpan.attributes.get("url.full"))
			for (const value of searchSpan.attributes.values()) {
				assert.notInclude(String(value), "card declined")
			}
			// HttpClient's own `http.client` span records `url.full` with the encoded query; it must stay suppressed.
			assert.deepStrictEqual(
				Arr.map(
					Arr.filter(spans, (span) => Str.startsWith("http.client")(span.name)),
					(span) => span.name,
				),
				[],
			)
		}).pipe(Effect.provide(layer))
	})
})
