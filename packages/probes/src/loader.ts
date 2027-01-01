import Module from "node:module"
import { readFileSync, realpathSync } from "node:fs"
import { extname } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
	controller,
	hooks,
	sensitiveParameter,
	type Binding,
	type CaptureOptions,
	type SpanReader,
} from "./runtime.ts"
import { warnTransformFailure, type instrument, type Site } from "./transform.ts"

export interface Target {
	readonly id: string
	readonly module: URL
	/** Explicit opt-in for AI investigations. Capture only within this named OTel span. */
	readonly spanName?: string
	readonly name: string
	readonly parameters: readonly string[]
}

// Match the loader's resolved file without losing URL identity (including
// query and fragment) when Node preserves symlinks or loads a module variant.
function resolvedModule(module: URL) {
	try {
		const url = pathToFileURL(realpathSync(module))
		url.search = module.search
		url.hash = module.hash
		return url.href
	} catch {
		// Generated files may not exist when the preload runs.
		return module.href
	}
}

/** Install before importing any target modules. The allowlist is local to this process. */
export function install(
	targets: readonly Target[],
	transform: typeof instrument,
	options: CaptureOptions,
	readSpan?: SpanReader,
) {
	if (targets.length > 128) throw new Error("Expected at most 128 probe targets")
	const modules = new Map<string, Site[]>()
	const bindings = new Map<string, Binding>()
	// Older JavaScript preloads may omit the policy. Never advertise or bind those targets.
	for (const target of typeof options?.allowValue === "function" ? targets : []) {
		const url = resolvedModule(target.module)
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
		modules.set(target.module.href, sites)
		bindings.set(target.id, { ...site, ...(target.spanName ? { spanName: target.spanName } : undefined) })
	}
	// The API refuses a larger report (MAX_REPORTED_PAIRS), so fail here instead of on every report.
	if ([...bindings.values()].reduce((sum, site) => sum + site.parameters.length, 0) > 256)
		throw new Error("Expected at most 256 probe target and parameter pairs")
	// Reserve slots only after the whole allowlist passes validation.
	for (const _ of bindings) hooks.push(undefined)
	const bound = new Set<number>()
	const rewrite = (filename: string, text: string, sites: readonly Site[]) => {
		const result = transform(filename, text, sites)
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
							warnTransformFailure(new URL(url).pathname)
							return loaded
						}
					},
				})
	const runtime = controller(bindings, bound, options, readSpan)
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

// Bun keeps onLoad filters for the process lifetime and stops at the first
// match. Register each path once, then compose only its live installations.
type Transform = (path: string, text: string) => string | undefined
const bunTransforms = new Map<string, Set<Transform>>()

function registerBunPaths(paths: string[]) {
	const escaped = paths.map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
	Bun.plugin({
		name: "maple-probes",
		setup(build) {
			build.onLoad({ filter: new RegExp("^(?:" + escaped.join("|") + ")$") }, ({ path }) => {
				let contents = readFileSync(path, "utf8")
				for (const transform of bunTransforms.get(path) ?? []) {
					try {
						contents = transform(path, contents) ?? contents
					} catch {
						warnTransformFailure(path)
					}
				}
				return { contents, loader: bunLoader(extname(path)) }
			})
		},
	})
}

function installBunLoader(
	modules: ReadonlyMap<string, Site[]>,
	rewrite: (filename: string, text: string, sites: readonly Site[]) => string | undefined,
) {
	const pending: string[] = []
	const entries = new Map<string, Site[]>()
	for (const [url, sites] of modules) {
		const file = new URL(url)
		if (file.search || file.hash) continue
		const path = fileURLToPath(file)
		if (!/^\.(?:m?[jt]s|[jt]sx)$/.test(extname(path))) continue
		if (!bunTransforms.has(path)) pending.push(path)
		entries.set(path, sites)
	}
	if (pending.length > 0) registerBunPaths(pending)
	const transform: Transform = (path, text) => {
		const sites = entries.get(path)
		if (sites) return rewrite(path, text, sites)
		return undefined
	}
	for (const path of entries.keys()) {
		const active = bunTransforms.get(path) ?? new Set<Transform>()
		active.add(transform)
		bunTransforms.set(path, active)
	}
	return {
		deregister() {
			for (const path of entries.keys()) bunTransforms.get(path)?.delete(transform)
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
