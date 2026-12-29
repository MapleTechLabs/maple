// Preload for `bun run dev`, which runs from source: compiles in the probes the bundle would carry.
// Only with a key, because `--watch` does not follow a file that a plugin loads.
/* oxlint-disable effecttsgo/process-env -- a preload runs before any ConfigProvider exists */
if (process.env.MAPLE_PROBE_SDK_KEY) {
	const { scraperProbes } = await import("./probes.plugin")
	// Verification matches the span's environment to the probe's, so both need one value.
	process.env.MAPLE_ENVIRONMENT ??= "development"
	void Bun.plugin(scraperProbes)
}

export {}
