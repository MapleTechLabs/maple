// Preload for `bun run dev`, which runs from source: compiles in the probes the bundle would carry.
import { scraperProbes } from "./probes.plugin"

// Verification matches the span's environment to the probe's, so both need one value.
process.env.MAPLE_ENVIRONMENT ??= "development"

void Bun.plugin(scraperProbes)
