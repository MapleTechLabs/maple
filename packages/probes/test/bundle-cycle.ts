// Run by Bun: bundles cycle-entry.ts into the first argument, with probes in the modules that follow.
import { fileURLToPath } from "node:url"
import { effectProbes } from "../src/bun.ts"

const [outdir, ...modules] = process.argv.slice(2)
if (!outdir) throw new Error("Expected an outdir")

await Bun.build({
	entrypoints: [fileURLToPath(new URL("./cycle-entry.ts", import.meta.url))],
	outdir,
	target: "bun",
	plugins: [
		effectProbes({
			modules: modules.map((file) => new URL(file, import.meta.url)),
			allow: ({ parameter }) => parameter === "plan",
		}),
	],
})
