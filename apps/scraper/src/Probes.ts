import { probesLayer as connectProbes } from "@maple-dev/probes/probe-effect"
import { Config, Effect, Layer, Option, Predicate, Redacted } from "effect"

const probesConfig = Config.all({
	apiKey: Config.option(Config.Redacted("MAPLE_PROBE_SDK_KEY")),
	// Where the scraper's own telemetry goes, in every region: not MAPLE_API_URL, the API it scrapes for.
	apiUrl: Config.String("MAPLE_PROBE_API_URL").pipe(Config.withDefault("https://api.maple.dev")),
	// The telemetry SDK's own order (effect-sdk server/config.ts), so a capture is found where its span is.
	environment: Config.String("MAPLE_ENVIRONMENT").pipe(
		Config.orElse(() => Config.String("RAILWAY_ENVIRONMENT_NAME")),
		Config.orElse(() => Config.String("DEPLOYMENT_ENV")),
		Config.orElse(() => Config.String("VERCEL_ENV")),
		Config.orElse(() => Config.String("NODE_ENV")),
		Config.withDefault("development"),
	),
})

/** Connects the scraper's `probe` calls to Maple. Off without a key. */
export const probesLayer = Layer.unwrap(
	Effect.map(probesConfig, ({ apiKey, apiUrl, environment }) =>
		connectProbes({
			apiUrl,
			apiKey: Option.getOrUndefined(Option.map(apiKey, Redacted.value)),
			service: "scraper",
			environment,
			// Monitors belong to customers: never let text such as a URL into a trace.
			allowValue: ({ value }) => Predicate.isNumber(value),
		}),
	),
)
