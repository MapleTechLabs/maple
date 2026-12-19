import MagicString from "magic-string"
import { parseSync, Visitor } from "oxc-parser"

export interface Site {
	readonly name: string
	readonly parameters: readonly string[]
	readonly slot: number
}

// Only local policy and parsed identifiers participate in source generation.
// The control channel cannot supply code, paths or even property lookups.
export function instrument(filename: string, source: string, sites: readonly Site[]) {
	const parsed = parseSync(filename, source, { sourceType: "module" })
	if (parsed.errors.length > 0) return
	const output = new MagicString(source)
	const bound: number[] = []
	let prefix = "__maple"
	const identifiers = new Set<string>()
	new Visitor({
		Identifier(node) {
			identifiers.add(node.name)
		},
	}).visit(parsed.program)
	// Direct eval can also reference a name that appears only in a string literal.
	while (source.includes(prefix) || identifiers.has(prefix + "Hooks") || identifiers.has(prefix + "End"))
		prefix += "_"
	for (const item of parsed.program.body) {
		const fn =
			item.type === "ExportNamedDeclaration" || item.type === "ExportDefaultDeclaration"
				? item.declaration
				: item
		if (fn?.type !== "FunctionDeclaration" || !fn.id || !fn.body || fn.generator) continue
		const site = sites.find((candidate) => candidate.name === fn.id?.name)
		if (
			!site ||
			!site.parameters.every((name) =>
				fn.params.some((p) => p.type === "Identifier" && p.name === name),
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
