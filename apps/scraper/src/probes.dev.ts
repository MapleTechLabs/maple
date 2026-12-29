// Dev-only preload (`bun run dev`): live probes on the scraper, off until MAPLE_PROBE_SDK_KEY is set.
// The deploy image is one bundle the probe loader cannot rewrite, so nothing in main.ts imports this.
/* oxlint-disable effecttsgo/process-env -- a preload runs before any ConfigProvider exists */
import { Effect, Layer } from "effect"

const apiKey = process.env.MAPLE_PROBE_SDK_KEY

if (apiKey) {
	const { installEffectProbes } = await import("@maple-dev/probes/effect")
	// Verification matches the span's environment to the probe's, so both read this one value.
	const environment = (process.env.MAPLE_ENVIRONMENT ??= "development")
	const probes = installEffectProbes({
		modules: [new URL("./UptimeProber.ts", import.meta.url)],
		// The other argument is the whole target, ingest key included: never allow it.
		allow: ({ spanName, parameter }) => spanName === "uptime.check" && parameter === "scheduledAtMs",
		allowValue: ({ value }) => typeof value === "number",
	})
	Effect.runFork(
		Layer.launch(
			probes.layer({
				// Not MAPLE_API_URL: `bun dev` points that at the local API, and this key is for hosted Maple.
				apiUrl: process.env.MAPLE_PROBE_API_URL ?? "https://api.maple.dev",
				apiKey,
				service: "scraper",
				environment,
				reportTargets: true,
			}),
		),
	)
}
