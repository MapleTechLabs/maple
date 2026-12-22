import { describe, expect, it } from "@effect/vitest"
import { boundSecrets, configuredEnv, DEPLOY_CASES, grantedSecrets } from "@maple/infra/configured-env"
import { DatabasePgLive } from "@maple/backend-platform/DatabasePgLive"
import { WorkerPlatformLive } from "@maple/infra/worker-http"
import { Context, Effect, Layer } from "effect"
import { offlinePortsOver } from "../../test/offline-http-ports"
import { McpServicesLive } from "../runtime/mcp-tool-graph"
import { buildApp, buildMcpApp } from "../worker/http"
import { aiConfiguredEnv } from "./env"

type Deploy = (typeof DEPLOY_CASES)[number]

const envOf = (deploy: Deploy) =>
	configuredEnv("ai", aiConfiguredEnv({ ...deploy, sandbox: true }), deploy.environment)

describe("ai configured env", () => {
	it.effect.each(DEPLOY_CASES)("builds its graphs from exactly what $name binds", (deploy) =>
		Effect.gen(function* () {
			const env = yield* envOf(deploy)
			const ports = offlinePortsOver(env)
			yield* Effect.asVoid(buildApp(Context.empty(), ports))
			yield* Effect.asVoid(buildMcpApp(Context.empty(), ports))
			const tools = McpServicesLive.pipe(
				Layer.provide([WorkerPlatformLive, DatabasePgLive]),
				Layer.provide(ports),
			)
			yield* Effect.scoped(Layer.build(tools))
		}),
	)

	it.effect("binds every secret the catalog grants it, and no other", () =>
		Effect.gen(function* () {
			const envs = yield* Effect.forEach(DEPLOY_CASES, envOf)
			expect(boundSecrets(envs)).toEqual(grantedSecrets("ai"))
		}),
	)
})
