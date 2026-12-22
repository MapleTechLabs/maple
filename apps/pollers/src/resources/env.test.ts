import { describe, expect, it } from "@effect/vitest"
import { boundSecrets, configuredEnv, DEPLOY_CASES, grantedSecrets } from "@maple/infra/configured-env"
import { Array as Arr, Effect, Layer } from "effect"
import { POLLERS_CRONS, POLLERS_SCHEDULE } from "../schedule"
import { layerPollerTick } from "../scheduled"
import { pollersConfiguredEnv } from "./env"

const LANES = Arr.flatMap(POLLERS_CRONS, (cron) => Arr.fromIterable(POLLERS_SCHEDULE[cron].lanes))

describe("pollers configured env", () => {
	it.effect.each(DEPLOY_CASES)("builds every lane from exactly what $name binds", (deploy) =>
		Effect.gen(function* () {
			const env = yield* configuredEnv(
				"pollers",
				pollersConfiguredEnv(deploy.stage, deploy.region, deploy.domains),
				deploy.environment,
			)
			yield* Effect.forEach(
				LANES,
				(lane) => {
					const layer: Layer.Layer<never, unknown> = layerPollerTick(lane, env)
					return Effect.scoped(Layer.build(layer))
				},
				{ discard: true },
			)
		}),
	)

	it.effect("binds every secret the catalog grants it, and no other", () =>
		Effect.gen(function* () {
			const envs = yield* Effect.forEach(DEPLOY_CASES, (deploy) =>
				configuredEnv(
					"pollers",
					pollersConfiguredEnv(deploy.stage, deploy.region, deploy.domains),
					deploy.environment,
				),
			)
			expect(boundSecrets(envs)).toEqual(grantedSecrets("pollers"))
		}),
	)
})
