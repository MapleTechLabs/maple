import { expect, it } from "@effect/vitest"
import { Effect, Layer, Redacted } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TinybirdAdminToken, TinybirdCli, TinybirdDeployment, TinybirdDeploymentProvider } from "./project.ts"

const mockHttpClient = (tokenValue: string) =>
	Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(
					request,
					new Response(JSON.stringify({ token: tokenValue }), {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
				),
			),
		),
	)

it.effect(
	"reconciles schema deploy only when deploySchema is true and revision changed, then returns scoped append token",
	() =>
		Effect.gen(function* () {
			const calls: Array<{ host: string; allowDestructive: boolean }> = []
			const mockCli = Layer.succeed(TinybirdCli, {
				deploy: ({ host, allowDestructive }) =>
					Effect.sync(() => {
						calls.push({ host, allowDestructive })
					}),
			})
			const mockToken = Layer.succeed(
				TinybirdAdminToken,
				Effect.succeedSome(Redacted.make("p.admin-token")),
			)
			const deps = Layer.mergeAll(mockCli, mockToken, mockHttpClient("p.append-token"))

			const provider = yield* TinybirdDeployment.Provider.pipe(
				Effect.provide(TinybirdDeploymentProvider.pipe(Layer.provide(deps))),
			)
			const baseProps = {
				host: "https://api.us-east.aws.tinybird.co",
				projectDir: "/repo",
				revision: "rev-1",
				deploySchema: true,
				allowDestructive: false,
				appendTokenName: "maple_ingest_append",
			}

			const baseMeta = {
				id: "warehouse",
				fqn: "warehouse",
				instanceId: "inst-1",
			}
			const session = {
				note: () => Effect.void,
				emit: () => Effect.void,
			}

			// Initial create deploys schema and resolves scoped token.
			const created = yield* provider.reconcile({
				...baseMeta,
				news: baseProps,
				olds: undefined,
				output: undefined,
				bindings: [],
				session,
			})
			expect(calls).toEqual([{ host: baseProps.host, allowDestructive: false }])
			expect(Redacted.value(created.appendToken)).toBe("p.append-token")

			// Unchanged props diff as a no-op.
			const noChange = yield* provider.diff!({
				...baseMeta,
				olds: baseProps,
				news: baseProps,
				output: created,
				oldBindings: [],
				newBindings: [],
			})
			expect(noChange).toBeUndefined()

			// Changed revision plans an update and deploys again.
			const rev2 = { ...baseProps, revision: "rev-2" }
			const changed = yield* provider.diff!({
				...baseMeta,
				olds: baseProps,
				news: rev2,
				output: created,
				oldBindings: [],
				newBindings: [],
			})
			expect(changed).toEqual({ action: "update" })

			yield* provider.reconcile({
				...baseMeta,
				news: rev2,
				olds: baseProps,
				output: created,
				bindings: [],
				session,
			})
			expect(calls).toHaveLength(2)

			// With deploySchema: false, CLI is never invoked, only the scoped token is fetched.
			yield* provider.reconcile({
				...baseMeta,
				news: { ...rev2, revision: "rev-3", deploySchema: false },
				olds: rev2,
				output: created,
				bindings: [],
				session,
			})
			expect(calls).toHaveLength(2)
		}),
)
