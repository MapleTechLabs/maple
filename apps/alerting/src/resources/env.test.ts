import { describe, expect, it } from "@effect/vitest"
import { boundSecrets, configuredEnv, DEPLOY_CASES, grantedSecrets } from "@maple/infra/configured-env"
import { Array as Arr, Effect, Layer } from "effect"
import { ALERTING_CRONS, ALERTING_SCHEDULE } from "../schedule"
import { layerTick } from "../scheduled"
import { alertingConfiguredEnv } from "./env"

const LANES = Arr.flatMap(ALERTING_CRONS, (cron) => Arr.fromIterable(ALERTING_SCHEDULE[cron].lanes))

describe("alerting configured env", () => {
	it.effect.each(DEPLOY_CASES)("builds every lane from exactly what $name binds", (deploy) =>
		Effect.gen(function* () {
			const env = yield* configuredEnv(
				"alerting",
				alertingConfiguredEnv(deploy.stage, deploy.region, deploy.domains),
				deploy.environment,
			)
			yield* Effect.forEach(LANES, (lane) => Effect.scoped(Layer.build(layerTick(lane, env))), {
				discard: true,
			})
		}),
	)

	it.effect("binds every secret the catalog grants it, and no other", () =>
		Effect.gen(function* () {
			const envs = yield* Effect.forEach(DEPLOY_CASES, (deploy) =>
				configuredEnv(
					"alerting",
					alertingConfiguredEnv(deploy.stage, deploy.region, deploy.domains),
					deploy.environment,
				),
			)
			expect(boundSecrets(envs)).toEqual(grantedSecrets("alerting"))
		}),
	)
})
