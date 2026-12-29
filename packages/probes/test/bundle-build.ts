// Run by Bun: bundles effect-run.ts with compiled probes into the directory given as argument.
import { fileURLToPath } from "node:url"
import { effectProbes } from "../src/bun.ts"

const path = (file: string) => fileURLToPath(new URL(file, import.meta.url))
const [outdir, target] = process.argv.slice(2)
if (!outdir || (target !== "bun" && target !== "node")) throw new Error("Expected an outdir and a target")

await Bun.build({
	entrypoints: [path("./effect-run.ts")],
	outdir,
	target,
	minify: true,
	plugins: [
		effectProbes({
			modules: [new URL("./effect-app.ts", import.meta.url)],
			allow: ({ spanName, parameter }) => !spanName.startsWith("Denied.") && parameter !== "orderId",
		}),
		{
			name: "bundled-register",
			setup(build) {
				build.onResolve({ filter: /\/effect-register\.ts$/ }, () => ({
					path: path("./bundled-register.ts"),
				}))
			},
		},
	],
})
