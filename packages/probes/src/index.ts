import Module from "node:module"
import { readFileSync } from "node:fs"
import { extname } from "node:path"
import { fileURLToPath } from "node:url"
import { controller, hooks, sensitiveParameter, type Binding } from "./runtime.ts"
import { instrument, type Site } from "./transform.ts"

export type { Activation, Snapshot } from "./runtime.ts"

export interface Target {
	readonly id: string
	readonly module: URL
	/** Explicit opt-in for AI investigations. Capture only within this named OTel span. */
	readonly spanName?: string
	readonly name: string
	readonly parameters: readonly string[]
}

/** Install before importing any target modules. The allowlist is local to this process. */
export function installProbes(targets: readonly Target[]) {
	if (targets.length > 128) throw new Error("Expected at most 128 probe targets")
	const modules = new Map<string, Site[]>()
	const bindings = new Map<string, Binding>()
	for (const target of targets) {
		const url = target.module.href
		const sites = modules.get(url) ?? []
		if (
			target.module.protocol !== "file:" ||
			!/^[a-zA-Z0-9_][a-zA-Z0-9_./:@-]{0,127}$/.test(target.id) ||
			(target.spanName !== undefined &&
				(!target.spanName.trim() ||
					target.spanName.length > 200 ||
					/[\r\n]/.test(target.spanName))) ||
			target.parameters.length === 0 ||
			target.parameters.length > 32 ||
			new Set(target.parameters).size !== target.parameters.length ||
			bindings.has(target.id) ||
			sites.some((site) => site.name === target.name) ||
			!target.parameters.every((name) => name.length <= 128 && /^[A-Za-z_$][\w$]*$/.test(name))
		) {
			throw new Error(`Invalid or duplicate probe target: ${target.id}`)
		}
		// Use the same filtered order for generated arguments, lookup and discovery.
		const parameters = target.parameters.filter((name) => name !== "this" && !sensitiveParameter(name))
		if (parameters.length === 0) continue
		const site = { name: target.name, parameters, slot: hooks.length + bindings.size }
		sites.push(site)
		modules.set(url, sites)
		bindings.set(target.id, { ...site, ...(target.spanName ? { spanName: target.spanName } : undefined) })
	}
	// Reserve slots only after the whole allowlist passes validation.
	for (const _ of bindings) hooks.push(undefined)
	const bound = new Set<number>()
	const rewrite = (filename: string, text: string, sites: readonly Site[]) => {
		const result = instrument(filename, text, sites)
		if (!result) return
		for (const slot of result.bound) bound.add(slot)
		return result.source
	}
	const loader =
		typeof Bun !== "undefined"
			? installBunLoader(modules, rewrite)
			: Module.registerHooks({
					load(url, context, next) {
						const loaded = next(url, context)
						const sites = modules.get(url)
						if (
							!sites ||
							loaded.source === undefined ||
							(loaded.format !== "module" && loaded.format !== "module-typescript")
						)
							return loaded
						try {
							const text =
								typeof loaded.source === "string"
									? loaded.source
									: new TextDecoder().decode(loaded.source)
							const source = rewrite(fileURLToPath(url), text, sites)
							return source === undefined ? loaded : { ...loaded, source }
						} catch {
							return loaded
						}
					},
				})
	const runtime = controller(bindings, bound)
	return {
		apply: runtime.apply,
		manifest: () => ({
			revision: runtime.observedRevision(),
			targets: [...bindings].map(([target, site]) => ({
				target,
				parameters: [...site.parameters],
				bound: bound.has(site.slot),
				...(site.spanName ? { span_name: site.spanName } : undefined),
			})),
		}),
		boundTargets: () => [...bindings].filter(([, site]) => bound.has(site.slot)).map(([id]) => id),
		close() {
			runtime.close()
			loader.deregister()
		},
	}
}
export { poll, type ProbeSource } from "./poll.ts"

// Bun keeps load plugins for the life of the process. Install a handler only
// for the exact local paths, and detach our transform on close. A matching
// onLoad must always return source, including for closed or unsupported sites.
function installBunLoader(
	modules: ReadonlyMap<string, Site[]>,
	rewrite: (filename: string, text: string, sites: readonly Site[]) => string | undefined,
) {
	const entries = new Map<string, Site[]>()
	for (const [url, sites] of modules) {
		const file = new URL(url)
		if (file.search || file.hash) continue
		const path = fileURLToPath(file)
		if (/^\.(?:m?[jt]s|[jt]sx)$/.test(extname(path))) entries.set(path, sites)
	}
	let transform: typeof rewrite | undefined = rewrite
	if (entries.size > 0) {
		const paths = [...entries.keys()].map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
		Bun.plugin({
			name: "maple-probes",
			setup(build) {
				build.onLoad({ filter: new RegExp("^(?:" + paths.join("|") + ")$") }, ({ path }) => {
					const original = readFileSync(path, "utf8")
					const sites = entries.get(path)
					let contents = original
					if (transform && sites) {
						try {
							contents = transform(path, original, sites) ?? original
						} catch {
							// A parse failure must not stop the application from starting.
						}
					}
					return { contents, loader: bunLoader(extname(path)) }
				})
			},
		})
	}
	return {
		deregister() {
			transform = undefined
			entries.clear()
		},
	}
}

function bunLoader(extension: string) {
	switch (extension) {
		case ".ts":
		case ".mts":
			return "ts"
		case ".tsx":
			return "tsx"
		case ".jsx":
			return "jsx"
		default:
			return "js"
	}
}
