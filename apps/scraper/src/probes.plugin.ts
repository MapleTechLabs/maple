import { effectProbes } from "@maple-dev/probes/bun"

/** The live probe targets compiled into the scraper, by `bundle.ts` and the dev preload alike. */
export const scraperProbes = effectProbes({
	modules: [new URL("./UptimeProber.ts", import.meta.url)],
	// Tells how long a check waited for a permit. The other argument is the whole target, ingest key
	// included: never allow it.
	allow: ({ spanName, parameter }) => spanName === "uptime.check" && parameter === "scheduledAtMs",
})
