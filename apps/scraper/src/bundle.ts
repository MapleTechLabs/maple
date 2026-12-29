// `bun run bundle [outdir]`: the single file the deploy image runs (Dockerfile.prebuilt).
import { fileURLToPath } from "node:url"
import { scraperProbes } from "./probes.plugin"

await Bun.build({
	entrypoints: [fileURLToPath(new URL("./main.ts", import.meta.url))],
	outdir: process.argv[2] ?? fileURLToPath(new URL("../dist", import.meta.url)),
	naming: "scraper.js",
	target: "bun",
	plugins: [scraperProbes],
})
