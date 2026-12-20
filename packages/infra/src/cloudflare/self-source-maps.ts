// Maple's own source maps (web and the Workers), uploaded into Maple's org after each prd build.
import * as Maple from "@maple-dev/alchemy"
import * as Bundle from "alchemy/Bundle"
import { Stack } from "alchemy/Stack"
import { Effect, Layer, Option, Redacted } from "effect"
import { FetchHttpClient } from "effect/http"
import { commitSha } from "../env.ts"
import { resolveAs } from "../secret-guard.ts"
import { MapleOpsApiKey, MapleSourceMapsApiKey } from "../secrets.ts"

/** The deploy's read of the upload key: absent outside prd, where nothing uploads. */
export const webSourceMapsApiKey = MapleSourceMapsApiKey.optionalValue

/** Optional broader-scoped ops key (`alerts:write`, `uptime_monitors:write`, `source_maps:write`). */
export const opsApiKey = MapleOpsApiKey.optionalValue

const resolveSelfMapleApiKey = Effect.gen(function* () {
	const ops = yield* resolveAs("deploy", opsApiKey)
	if (Option.isSome(ops)) return ops
	return yield* resolveAs("deploy", webSourceMapsApiKey)
})

/**
 * Maple's providers on the ops key (when set) or the source-maps key. Without either, the key is
 * empty and no `Maple.*` resource is declared, so the client is never called.
 */
export const selfMapleProviders = Maple.providersWithDependencies().pipe(
	Layer.provide(FetchHttpClient.layer),
	Layer.provide(
		Layer.effect(
			Maple.MapleEnvironment,
			Effect.map(resolveSelfMapleApiKey, (key) => ({
				baseUrl: Maple.DEFAULT_BASE_URL,
				apiKey: Option.getOrElse(key, () => Redacted.make("")),
			})),
			// oxlint-disable-next-line maple/no-effect-or-die -- unreadable deploy config should stop the deploy
		).pipe(Layer.orDie),
	),
)

/**
 * Uploads maps from `dir` under the service and the release its telemetry reports
 * (`service.version` is the commit SHA). Our telemetry sends no debug ids, so each release keeps
 * its own id-less maps. A no-op without a key, which only prd holds.
 */
const uploadSelfSourceMaps = (input: {
	readonly id: string
	readonly dir: string
	readonly service: string
	readonly after: unknown
}) =>
	Effect.gen(function* () {
		const key = yield* resolveSelfMapleApiKey
		if (Option.isNone(key)) return
		const release = yield* commitSha("VITE_COMMIT_SHA")
		yield* Maple.SourceMaps(input.id, {
			dir: input.dir,
			service: input.service,
			...(release === "" ? undefined : { release }),
			matchBy: "release",
			after: input.after,
		})
	})

/** web's maps, moved out of its assets by the Vite plugin (`apps/web/vite.config.ts`). */
export const uploadWebSourceMaps = (input: {
	readonly dir: string
	readonly service: string
	readonly after: unknown
}) => uploadSelfSourceMaps({ id: "web-sourcemaps", ...input })

/**
 * A Worker's maps, from the bundle alchemy writes to `.alchemy/bundles/<stack>-<stage>-<fqn>` (JS
 * with each `.map` beside it). Its frames read `file:///bundle/<chunk>.js`, which match by path.
 */
export const uploadWorkerSourceMaps = (input: {
	readonly fqn: string
	readonly service: string
	readonly after: unknown
}) =>
	Effect.gen(function* () {
		const stack = yield* Stack
		const dir = yield* Bundle.outputDirectory({ stack: stack.name, stage: stack.stage, fqn: input.fqn })
		yield* uploadSelfSourceMaps({
			id: `${input.fqn}-sourcemaps`,
			dir,
			service: input.service,
			after: input.after,
		})
	})
