import { expect, it } from "@effect/vitest"
import { AdoptPolicy } from "alchemy/AdoptPolicy"
import { AlchemyContextLive } from "alchemy/AlchemyContext"
import { provideFreshArtifactStore } from "alchemy/Artifacts"
import { AuthProviders } from "alchemy/Auth/AuthProvider"
import { CredentialsStoreLive } from "alchemy/Auth/Credentials"
import { ProfileStoreLive } from "alchemy/Auth/Profile"
import * as Deploy from "alchemy/Deploy"
import * as Interaction from "alchemy/Interaction"
import * as Stack from "alchemy/Stack"
import * as State from "alchemy/State"
import { PlatformServices } from "alchemy/Util/PlatformServices"
import { Effect, Layer, Redacted } from "effect"
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http"
import { TinybirdAdminToken, TinybirdCli, TinybirdDeployment, tinybirdProvidersWith } from "./project.ts"

const mockHttpClient = (readToken: () => string) =>
	Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(
					request,
					new Response(JSON.stringify({ token: readToken() }), {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
				),
			),
		),
	)

const testRuntime = (state: Layer.Layer<State.State>) =>
	Layer.mergeAll(
		state,
		Interaction.layerNonInteractive(),
		Layer.succeed(AuthProviders, {}),
		Layer.succeed(AdoptPolicy, false),
		AlchemyContextLive,
		CredentialsStoreLive,
		ProfileStoreLive,
		FetchHttpClient.layer,
	).pipe(Layer.provideMerge(PlatformServices))

it.live(
	"deploys schema on create, change, and deploySchema opt-in, and propagates rotated append tokens with unchanged props",
	() =>
		Effect.gen(function* () {
			const calls: Array<{ host: string; allowDestructive: boolean }> = []
			let liveToken = "p.append-token-v1"
			const providers = tinybirdProvidersWith(
				Layer.mergeAll(
					Layer.succeed(TinybirdCli, {
						deploy: ({ host, allowDestructive }) =>
							Effect.sync(() => {
								calls.push({ host, allowDestructive })
							}),
					}),
					Layer.succeed(TinybirdAdminToken, Effect.succeedSome(Redacted.make("p.admin-token"))),
					mockHttpClient(() => liveToken),
				),
			)
			const state = State.inMemoryState()
			const runtime = testRuntime(state)

			const deployOnce = (props: { revision: string; deploySchema: boolean }) =>
				Deploy.deploy({
					stage: "test",
					stack: Stack.make({ name: "tinybird-test", providers, state })(
						Effect.gen(function* () {
							const warehouse = yield* TinybirdDeployment("warehouse", {
								host: "https://api.us-east.aws.tinybird.co",
								projectDir: "/repo",
								revision: props.revision,
								deploySchema: props.deploySchema,
								allowDestructive: false,
								appendTokenName: "maple_ingest_append",
							})
							return { appendToken: warehouse.appendToken }
						}),
					),
				}).pipe(provideFreshArtifactStore, Effect.provide(runtime), Effect.scoped)

			// 1. Initial deploy with deploySchema: false skips CLI but resolves scoped append token.
			const first = yield* deployOnce({ revision: "rev-1", deploySchema: false })
			expect(calls).toEqual([])
			expect(Redacted.value(first.appendToken)).toBe("p.append-token-v1")

			// 2. Enabling deploySchema: true without changing revision MUST run `tb deploy`.
			const optedIn = yield* deployOnce({ revision: "rev-1", deploySchema: true })
			expect(calls).toEqual([{ host: "https://api.us-east.aws.tinybird.co", allowDestructive: false }])
			expect(Redacted.value(optedIn.appendToken)).toBe("p.append-token-v1")

			// 3. Unchanged props and unchanged token are a no-op.
			const noop = yield* deployOnce({ revision: "rev-1", deploySchema: true })
			expect(calls).toHaveLength(1)
			expect(Redacted.value(noop.appendToken)).toBe("p.append-token-v1")

			// 4. Rotating the append token in Tinybird with unchanged props propagates the new token
			//    without re-running `tb deploy`.
			liveToken = "p.append-token-v2"
			const rotated = yield* deployOnce({ revision: "rev-1", deploySchema: true })
			expect(calls).toHaveLength(1)
			expect(Redacted.value(rotated.appendToken)).toBe("p.append-token-v2")

			// 5. Changing revision re-runs `tb deploy`.
			const rev2 = yield* deployOnce({ revision: "rev-2", deploySchema: true })
			expect(calls).toHaveLength(2)
			expect(Redacted.value(rev2.appendToken)).toBe("p.append-token-v2")
		}),
)
