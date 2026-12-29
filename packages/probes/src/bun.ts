import { readFileSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { BunPlugin } from "bun"
import { bunLoader, exactPaths } from "./bun-paths.ts"
import { instrumentBundledEffects, selectEffects, type EffectSelection } from "./effect-transform.ts"
import { assertReportable, warnTransformFailure } from "./transform.ts"

export type { EffectSelection } from "./effect-transform.ts"

/**
 * Compiles probe targets into a `Bun.build` bundle, for `bundledEffectProbes` to run. Also works
 * with `Bun.plugin` in a preload. Fails the build when a selected module matches nothing or is not bundled.
 */
export function effectProbes(selection: EffectSelection): BunPlugin {
	const targets = selectEffects(selection)
	if (targets.length === 0) throw new Error("No Effect probe target matches the selection")
	assertReportable(targets)
	const sites = Map.groupBy(targets, ({ module }) => realpathSync(fileURLToPath(module)))
	return {
		name: "maple-effect-probes",
		setup(build) {
			// `Bun.plugin` has no build config. There a mismatch must not stop the application.
			const bundling = Boolean(build.config)
			const loaded = new Set<string>()
			build.onLoad({ filter: exactPaths([...sites.keys()]) }, ({ path }) => {
				const contents = readFileSync(path, "utf8")
				const expected = sites.get(path) ?? []
				const result = instrumentBundledEffects(path, contents, expected)
				if (result?.bound.length === expected.length) loaded.add(path)
				else if (bundling) throw new Error(`Could not compile every probe target into ${path}`)
				else warnTransformFailure(path)
				return { contents: result?.source ?? contents, loader: bunLoader(path) }
			})
			if (!bundling) return
			build.onEnd(() => {
				const missing = [...sites.keys()].filter((path) => !loaded.has(path))
				if (missing.length > 0)
					throw new Error(`Probe targets are not part of this bundle: ${missing.join(", ")}`)
			})
		},
	}
}
