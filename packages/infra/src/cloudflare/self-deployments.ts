// Maple's own deploys, recorded into Maple's org from the stack's state store (`Maple.recordDeploys`).
import * as Maple from "@maple-dev/alchemy"
import type * as State from "alchemy/State"
import { Config, Effect, Layer, Option } from "effect"
import { commitSha } from "../env.ts"
import { resolveAs } from "../secret-guard.ts"
import { MapleDeploymentsApiKey } from "../secrets.ts"
import { parseMapleDeployment, resolveDeploymentEnvironment } from "./stage.ts"

/** The deploy's read of the recording key: absent outside prd, where nothing is recorded. */
export const webDeploymentsApiKey = MapleDeploymentsApiKey.optionalValue

/** The Maple client on the recording key; none without one, so the recorder posts nothing. */
const selfApi: Effect.Effect<Option.Option<Maple.MapleApiContract>> = Effect.gen(function* () {
	const key = yield* resolveAs("deploy", webDeploymentsApiKey)
	if (Option.isNone(key)) {
		yield* Effect.logWarning(
			"Maple: MAPLE_DEPLOYMENTS_API_KEY is not set, so this deploy is not recorded",
		)
		return Option.none()
	}
	const api = yield* Maple.MapleApi.pipe(
		// The state layer gets no HttpClient or Maple environment, so the recorder brings its own.
		// @effect-diagnostics-next-line strictEffectProvide:off
		Effect.provide(
			Maple.MapleApiLive().pipe(
				Layer.provide(
					Layer.succeed(Maple.MapleEnvironment, {
						baseUrl: Maple.DEFAULT_BASE_URL,
						apiKey: key.value,
					}),
				),
			),
		),
	)
	return Option.some(api)
}).pipe(Effect.orElseSucceed(() => Option.none()))

/**
 * The stack's state store, recording each prd deploy (stage `prd` or `prd-eu`) in Maple's own org.
 * Writes go to the store unchanged; a missing key or an unreachable API never fails the deploy.
 */
export const selfRecordDeploys = <R>(
	state: Layer.Layer<State.State, never, R>,
): Layer.Layer<State.State, never, R> =>
	Layer.unwrap(
		Effect.gen(function* () {
			// The commit the prd job checked out (COMMIT_SHA): a `workflow_run` deploy's GITHUB_SHA is
			// main's tip, which may be newer than the CI run it ships.
			const release = yield* commitSha().pipe(Effect.orElseSucceed(() => ""))
			const ingest = yield* Config.String("INGEST_COMMIT_SHA").pipe(Effect.orElseSucceed(() => ""))
			return Maple.recordDeploysWith(selfApi, {
				// Logical ids are stable across regions. The Vite Worker is distinct from browser telemetry.
				services: {
					api: "maple-api",
					ai: "maple-ai",
					app: "maple-web-worker",
					alerting: "alerting",
					pollers: "pollers",
					status: "status",
					"ingest-ec2": "ingest",
					"electric-sync": "electric-sync",
					"security-audit": "maple-security-audit",
					"org-eraser": "org-eraser",
					"chat-bot": "maple-chat-bot",
					"audit-archive": "audit-archive",
				},
				...(ingest === "" ? undefined : { releases: { "ingest-ec2": ingest } }),
				region: (stage) => parseMapleDeployment(stage).region,
				stages: ["prd", "prd-eu"],
				...(release === "" ? undefined : { release }),
				// The same `deployment.environment.name` Maple's telemetry reports, so records and spans line up.
				environment: (stage) => resolveDeploymentEnvironment(parseMapleDeployment(stage).stage),
			})(state)
		}),
	)
