import MagicString from "magic-string"
import { parseSync, Visitor } from "oxc-parser"

// Several installations can transform the same file. Parser errors can include source text.
const warnedPaths = new Set<string>()
export function warnTransformFailure(path: string) {
	if (warnedPaths.has(path)) return
	warnedPaths.add(path)
	try {
		console.warn("Maple probe transform failed for", JSON.stringify(path))
	} catch {
		// A custom console must not prevent the application module from loading.
	}
}

export interface Site {
	readonly name: string
	readonly parameters: readonly string[]
	readonly slot: number
}

/** One report must fit these (MAX_REPORTED_PAIRS in the API), so fail at setup instead of on every report. */
export function assertReportable(sites: Iterable<Pick<Site, "parameters">>) {
	const counts = [...sites].map((site) => site.parameters.length)
	if (counts.length > 128) throw new Error("Expected at most 128 probe targets")
	if (counts.some((count) => count > 32)) throw new Error("Expected at most 32 parameters per probe target")
	if (counts.reduce((sum, count) => sum + count, 0) > 256)
		throw new Error("Expected at most 256 probe target and parameter pairs")
}

// Only local policy and parsed identifiers participate in source generation.
// The control channel cannot supply code, paths or even property lookups.
export function parseModule(filename: string, source: string) {
	const parsed = parseSync(filename, source, { sourceType: "module" })
	if (parsed.errors.length > 0) {
		warnTransformFailure(filename)
		return
	}
	const identifiers = new Set<string>()
	new Visitor({
		Identifier(node) {
			identifiers.add(node.name)
		},
	}).visit(parsed.program)
	// A direct eval anywhere in this module can compute the injected import's name.
	if (identifiers.has("eval")) return
	let prefix = "__maple"
	for (const [match] of source.matchAll(/__maple_*/g)) {
		if (match.length >= prefix.length) prefix = match + "_"
	}
	while (identifiers.has(prefix + "Hooks") || identifiers.has(prefix + "End")) prefix += "_"
	return { program: parsed.program, prefix }
}

export function instrument(filename: string, source: string, sites: readonly Site[]) {
	const parsed = parseModule(filename, source)
	if (!parsed) return
	const { prefix } = parsed
	const output = new MagicString(source)
	const bound: number[] = []
	for (const item of parsed.program.body) {
		const fn =
			item.type === "ExportNamedDeclaration" || item.type === "ExportDefaultDeclaration"
				? item.declaration
				: item
		if (fn?.type !== "FunctionDeclaration" || !fn.id || !fn.body || fn.generator) continue
		const site = sites.find((candidate) => candidate.name === fn.id?.name)
		if (
			!site ||
			!site.parameters.every(
				(name) =>
					name !== "this" && fn.params.some((p) => p.type === "Identifier" && p.name === name),
			)
		)
			continue
		// Moving directives or hoisted function declarations into a try block can change semantics.
		if (
			fn.body.body.some(
				(statement) =>
					statement.type === "FunctionDeclaration" ||
					(statement.type === "ExpressionStatement" && typeof statement.directive === "string"),
			)
		)
			continue

		// Optional call short-circuits before reading any parameters. Keep the original
		// function identity, return expressions and awaits. No extra Promise or catch.
		output.appendLeft(
			fn.body.start + 1,
			`const ${prefix}End=${prefix}Hooks[${site.slot}]?.(${site.parameters.join(",")});try{`,
		)
		output.appendLeft(fn.body.end - 1, `}finally{${prefix}End?.()}`)
		bound.push(site.slot)
	}
	if (bound.length === 0) return
	const runtime = new URL(
		import.meta.url.endsWith(".ts") ? "./runtime.ts" : "./runtime.js",
		import.meta.url,
	)
	output.append(`\nimport { hooks as ${prefix}Hooks } from ${JSON.stringify(runtime.href)};\n`)
	return { source: output.toString(), bound }
}
