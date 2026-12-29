import { probesLayer as connectProbes } from "@maple-dev/probes/probe-effect"
import { Config, Effect, Layer, Option, Redacted } from "effect"

const probesConfig = Config.all({
	apiKey: Config.option(Config.Redacted("MAPLE_PROBE_SDK_KEY")),
	// Where the scraper's own telemetry goes, in every region: not MAPLE_API_URL, the API it scrapes for.
	apiUrl: Config.String("MAPLE_PROBE_API_URL").pipe(Config.withDefault("https://api.maple.dev")),
	environment: Config.String("MAPLE_ENVIRONMENT").pipe(Config.withDefault("development")),
})

/** Connects the scraper's `probe` calls to Maple. Off without a key. */
export const probesLayer = Layer.unwrap(
	Effect.map(probesConfig, ({ apiKey, apiUrl, environment }) =>
		connectProbes({
			apiUrl,
			apiKey: Option.getOrUndefined(Option.map(apiKey, Redacted.value)),
			service: "scraper",
			environment,
		}),
	),
)
