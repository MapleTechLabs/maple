import { readFileSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { BunPlugin } from "bun"
import { bunLoader, exactPaths } from "./bun-paths.ts"
import { instrumentBundledEffects, selectEffects, type EffectSelection } from "./effect-transform.ts"
import { assertReportable } from "./transform.ts"

export type { EffectSelection } from "./effect-transform.ts"

/**
 * Compiles probe targets into a `Bun.build` bundle, for `bundledEffectProbes` to run. Also works
 * with `Bun.plugin` in a preload. Throws when nothing matches, so a rename cannot drop a target.
 */
export function effectProbes(selection: EffectSelection): BunPlugin {
	const targets = selectEffects(selection)
	if (targets.length === 0) throw new Error("No Effect probe target matches the selection")
	assertReportable(targets)
	const sites = Map.groupBy(targets, ({ module }) => realpathSync(fileURLToPath(module)))
	return {
		name: "maple-effect-probes",
		setup(build) {
			build.onLoad({ filter: exactPaths([...sites.keys()]) }, ({ path }) => {
				const expected = sites.get(path) ?? []
				const result = instrumentBundledEffects(path, readFileSync(path, "utf8"), expected)
				if (result?.bound.length !== expected.length)
					throw new Error(`Could not compile every probe target into ${path}`)
				return { contents: result.source, loader: bunLoader(path) }
			})
		},
	}
}
