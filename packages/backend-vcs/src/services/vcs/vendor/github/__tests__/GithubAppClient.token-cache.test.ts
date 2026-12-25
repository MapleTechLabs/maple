import { assert, describe, it } from "@effect/vitest"
import { generateKeyPairSync } from "node:crypto"
import { ConfigProvider, Effect, Layer, Schema, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { VcsInstallation } from "@maple/domain/http"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { makeRecordingTracer, spansNamed } from "@maple/backend-testing/recording-tracer"
import { fakeGithubHttp } from "@maple/backend-vcs/__tests__/harness"
import { makeVcsSyncIsolateCaches } from "@maple/backend-vcs/vcs-sync-isolate-caches"
import { GithubAppClient } from "@maple/backend-vcs/vendor/github/GithubAppClient"
import { GithubProvider } from "@maple/backend-vcs/vendor/github/GithubProvider"

const privateKey = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	publicKeyEncoding: { type: "spki", format: "pem" },
	privateKeyEncoding: { type: "pkcs8", format: "pem" },
}).privateKey

const env = EnvTestLive.pipe(
	Layer.provideMerge(
		ConfigProvider.layer(
			ConfigProvider.fromUnknown({
				PORT: "3482",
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

const INSTALLATION = Schema.decodeSync(VcsInstallation)({
	id: "00000000-0000-4000-8000-000000000042",
	orgId: "org_test",
	provider: "github",
	externalInstallationId: "42",
	accountLogin: "octo",
	accountType: "organization",
	externalAccountId: "1",
	accountAvatarUrl: null,
	repositorySelection: "all",
	status: "active",
	suspendedAt: null,
	ciTracesEnabled: true,
	auditLogEnabled: true,
	auditCategories: {},
	repositoryDiscovery: null,
	installedByUserId: "user_1",
	createdAt: 0,
	updatedAt: 0,
})
const REPO = { externalRepoId: "1", owner: "octo", name: "shop" }

// Answers the token mint and any annotations page, recording each path.
const recordingGithub = (paths: Array<string>) =>
	fakeGithubHttp(({ url }) => {
		const path = new URL(url).pathname
		paths.push(path)
		const body = Str.endsWith("/access_tokens")(path)
			? { token: "installation-token", expires_at: "2099-01-01T00:00:00Z" }
			: []
		return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })
	})

/** Mints `token-<n>` per mint and rejects the first token on every other call, as a revoked one. */
const revokingGithub = (paths: Array<string>, auths: Array<string>, rejection: Response) =>
	fakeGithubHttp(({ url, headers }) => {
		const path = new URL(url).pathname
		paths.push(path)
		if (Str.endsWith("/access_tokens")(path)) {
			const token = `token-${mints(paths).length}`
			return Response.json({ token, expires_at: "2099-01-01T00:00:00Z" })
		}
		auths.push(headers["authorization"] ?? "")
		return headers["authorization"] === "token token-1" ? rejection.clone() : Response.json([])
	})

// One batch's provider graph, built fresh the way each queue batch builds VcsSyncLive.
const batchLayer = (paths: Array<string>, github = recordingGithub(paths)) =>
	Layer.effect(GithubProvider, GithubProvider.make).pipe(
		Layer.provide(
			Layer.effect(GithubAppClient, GithubAppClient.make).pipe(
				Layer.provide(github),
				Layer.provide(env),
			),
		),
		Layer.provide(env),
	)

const readAnnotations = GithubProvider.use((provider) =>
	provider.fetchWorkflowJobAnnotations(INSTALLATION, REPO, "555"),
)

const mints = (paths: ReadonlyArray<string>) =>
	Arr.filter(paths, (path) => Str.endsWith("/access_tokens")(path))

describe("GitHub installation tokens across queue batches", () => {
	it.effect(
		"two batches in one isolate mint one token and without the isolate caches each batch mints its own",
		() =>
			Effect.gen(function* () {
				{
					const paths: Array<string> = []

					const caches = yield* makeVcsSyncIsolateCaches
					yield* readAnnotations.pipe(Effect.provide(batchLayer(paths).pipe(Layer.provide(caches))))
					yield* readAnnotations.pipe(Effect.provide(batchLayer(paths).pipe(Layer.provide(caches))))
					assert.lengthOf(mints(paths), 1)
				}

				{
					const paths: Array<string> = []

					yield* readAnnotations.pipe(Effect.provide(batchLayer(paths)))
					yield* readAnnotations.pipe(Effect.provide(batchLayer(paths)))
					assert.lengthOf(mints(paths), 2)
				}
			}),
	)

	it.effect("a mint gets a span, a cached token only marks the caller's", () => {
		const { spans, tracer } = makeRecordingTracer()
		const mintSpans = () => spansNamed(spans, "GithubAppClient.mintInstallationToken")
		const cacheMark = (caller: string) =>
			Arr.map(spansNamed(spans, caller), (span) => span.attributes.get("vcs.provider.token_cache"))
		const client = Layer.effect(GithubAppClient, GithubAppClient.make).pipe(
			Layer.provide(recordingGithub([])),
			Layer.provide(env),
		)
		return Effect.gen(function* () {
			const { mintInstallationToken } = yield* GithubAppClient
			const read = (caller: string) =>
				mintInstallationToken("42").pipe(Effect.withSpan(caller), Effect.withTracer(tracer))

			yield* read("first")
			assert.lengthOf(mintSpans(), 1)

			yield* read("second")
			assert.lengthOf(mintSpans(), 1)
			assert.deepStrictEqual(cacheMark("second"), ["hit"])
		}).pipe(Effect.provide(client))
	})

	const rejections = [
		["401", new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 })],
		[
			"403 Bad credentials",
			new Response(JSON.stringify({ message: "Bad credentials" }), { status: 403 }),
		],
	] as const
	Arr.forEach(rejections, ([label, rejection]) =>
		it.effect(`a cached token GitHub rejects with ${label} is evicted, so the next batch mints`, () => {
			const paths: Array<string> = []
			const auths: Array<string> = []
			return Effect.gen(function* () {
				const caches = yield* makeVcsSyncIsolateCaches
				const batch = batchLayer(paths, revokingGithub(paths, auths, rejection)).pipe(
					Layer.provide(caches),
				)
				yield* Effect.exit(readAnnotations.pipe(Effect.provide(batch)))
				yield* Effect.exit(readAnnotations.pipe(Effect.provide(batch)))
				assert.lengthOf(mints(paths), 2)
				assert.deepStrictEqual(auths, ["token token-1", "token token-2"])
			})
		}),
	)

	it.effect("a 403 for a missing permission keeps the cached token", () => {
		const paths: Array<string> = []
		const auths: Array<string> = []
		const forbidden = new Response(
			JSON.stringify({ message: "Resource not accessible by integration" }),
			{
				status: 403,
			},
		)
		return Effect.gen(function* () {
			const caches = yield* makeVcsSyncIsolateCaches
			const batch = batchLayer(paths, revokingGithub(paths, auths, forbidden)).pipe(
				Layer.provide(caches),
			)
			yield* Effect.exit(readAnnotations.pipe(Effect.provide(batch)))
			yield* Effect.exit(readAnnotations.pipe(Effect.provide(batch)))
			assert.lengthOf(mints(paths), 1)
		})
	})

	it.effect(
		"a cached token without actions: read is re-minted after a few minutes, so an accepted permission applies",
		() => {
			const paths: Array<string> = []
			const installation = { accepted: false }
			const github = fakeGithubHttp(({ url }) => {
				paths.push(new URL(url).pathname)
				const actions = installation.accepted ? { actions: "read" } : {}
				return Response.json({
					token: "installation-token",
					expires_at: "2099-01-01T00:00:00Z",
					permissions: { contents: "read", ...actions },
				})
			})
			const canReadActions = GithubAppClient.use((client) => client.canReadActions("42"))
			return Effect.gen(function* () {
				const caches = yield* makeVcsSyncIsolateCaches
				const batch = () =>
					Layer.effect(GithubAppClient, GithubAppClient.make).pipe(
						Layer.provide(github),
						Layer.provide(env),
						Layer.provide(caches),
					)
				assert.isFalse(yield* canReadActions.pipe(Effect.provide(batch())))
				installation.accepted = true
				// A minute later the denial is still served from the isolate cache.
				yield* TestClock.adjust(60_000)
				assert.isFalse(yield* canReadActions.pipe(Effect.provide(batch())))
				assert.lengthOf(mints(paths), 1)
				yield* TestClock.adjust(5 * 60_000)
				assert.isTrue(yield* canReadActions.pipe(Effect.provide(batch())))
				assert.isTrue(yield* canReadActions.pipe(Effect.provide(batch())))
				assert.lengthOf(mints(paths), 2)
			})
		},
	)
})
