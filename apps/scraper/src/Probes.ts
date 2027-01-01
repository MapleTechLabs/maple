import { bundledEffectProbes } from "@maple-dev/probes/bundled"
import { Config, Effect, Layer, Option, Predicate, Redacted } from "effect"

const probesConfig = Config.all({
	apiKey: Config.option(Config.Redacted("MAPLE_PROBE_SDK_KEY")),
	// Where the scraper's own telemetry goes, in every region: not MAPLE_API_URL, the API it scrapes for.
	apiUrl: Config.String("MAPLE_PROBE_API_URL").pipe(Config.withDefault("https://api.maple.dev")),
	environment: Config.String("MAPLE_ENVIRONMENT").pipe(Config.withDefault("development")),
})

/** Live probes on the scraper (`probes.plugin.ts` lists the targets). Off without a key. */
export const probesLayer = Layer.unwrap(
	Effect.gen(function* () {
		const { apiKey, apiUrl, environment } = yield* probesConfig
		return Option.match(apiKey, {
			onNone: () => Layer.empty,
			onSome: (key) =>
				bundledEffectProbes({ allowValue: ({ value }) => Predicate.isNumber(value) }).layer({
					apiUrl,
					apiKey: Redacted.value(key),
					service: "scraper",
					environment,
					reportTargets: true,
				}),
		})
	}),
)
