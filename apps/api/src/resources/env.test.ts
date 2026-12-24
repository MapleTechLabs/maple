import { describe, expect, it } from "@effect/vitest"
import { boundSecrets, configuredEnv, DEPLOY_CASES, grantedSecrets } from "@maple/infra/configured-env"
import { Context, Effect } from "effect"
import { offlinePortsOver } from "../../test/offline-http-ports"
import { makeAppGraphs } from "../worker/http"
import { apiConfiguredEnv } from "./env"

type Deploy = (typeof DEPLOY_CASES)[number]

const envOf = (deploy: Deploy) =>
	configuredEnv(
		"api",
		apiConfiguredEnv(deploy.stage, deploy.region, deploy.domains, { sandbox: true }),
		deploy.environment,
	)

describe("api configured env", () => {
	it.effect.each(DEPLOY_CASES)("builds its graphs from exactly what $name binds", (deploy) =>
		Effect.gen(function* () {
			const env = yield* envOf(deploy)
			const graphs = yield* makeAppGraphs(Context.empty(), offlinePortsOver(env))
			// First: the graphs share a memo map, so a later build would reuse services already built.
			yield* Effect.asVoid(graphs.bootApp)
			yield* Effect.asVoid(graphs.app)
			yield* Effect.asVoid(graphs.queryApp)
		}),
	)

	it.effect("binds every secret the catalog grants it, and no other", () =>
		Effect.gen(function* () {
			const envs = yield* Effect.forEach(DEPLOY_CASES, envOf)
			expect(boundSecrets(envs)).toEqual(grantedSecrets("api"))
		}),
	)
})
