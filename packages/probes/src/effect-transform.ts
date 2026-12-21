import MagicString from "magic-string"
import { Visitor } from "oxc-parser"
import { parseModule, type Site } from "./transform.ts"

// Only recognize real Effect imports. Conservatively skip an alias if used as
// a local binding (including destructuring), rather than instrument a lookalike.
export function effectFunctions(filename: string, source: string) {
	const parsed = parseModule(filename, source)
	if (!parsed) return
	const { program, prefix } = parsed
	const imports = new Set<string>()
	const references = new Set<number>()
	for (const item of program.body) {
		if (item.type !== "ImportDeclaration" || item.importKind === "type") continue
		for (const spec of item.specifiers) {
			if (
				(item.source.value === "effect" &&
					spec.type === "ImportSpecifier" &&
					spec.importKind !== "type" &&
					spec.imported.type === "Identifier" &&
					spec.imported.name === "Effect") ||
				(item.source.value === "effect/Effect" && spec.type === "ImportNamespaceSpecifier")
			) {
				imports.add(spec.local.name)
				references.add(spec.local.start)
			}
		}
	}
	if (imports.size === 0) return
	const functions: Array<{ alias: string; name: string; parameters: string[]; insert: number }> = []
	new Visitor({
		MemberExpression(node) {
			if (node.object.type === "Identifier") references.add(node.object.start)
			if (!node.computed) references.add(node.property.start)
		},
		TSQualifiedName(node) {
			if (node.left.type === "Identifier") references.add(node.left.start)
			references.add(node.right.start)
		},
		Identifier(node) {
			if (!references.has(node.start)) imports.delete(node.name)
		},
		CallExpression(node) {
			const init = node.callee
			if (init.type !== "CallExpression" || init.optional || node.optional) return
			const fn = init.callee
			const name = init.arguments[0]
			const body = node.arguments[0]
			if (
				fn.type !== "MemberExpression" ||
				fn.optional ||
				fn.computed ||
				fn.object.type !== "Identifier" ||
				!imports.has(fn.object.name) ||
				fn.property.type !== "Identifier" ||
				fn.property.name !== "fn" ||
				name?.type !== "Literal" ||
				typeof name.value !== "string" ||
				!/^[a-zA-Z0-9_][\w./:@-]{0,127}$/.test(name.value) ||
				(body?.type !== "FunctionExpression" && body?.type !== "ArrowFunctionExpression") ||
				body.async
			)
				return
			const parameters: string[] = []
			for (const param of body.params) {
				if (param.type !== "Identifier") return
				if (param.name !== "this") parameters.push(param.name)
			}
			functions.push({ alias: fn.object.name, name: name.value, parameters, insert: body.end })
		},
	}).visit(program)
	return { prefix, functions: functions.filter((fn) => imports.has(fn.alias)) }
}

export function instrumentEffects(filename: string, source: string, sites: readonly Site[]) {
	const parsed = effectFunctions(filename, source)
	if (!parsed) return
	const output = new MagicString(source)
	const bound: number[] = []
	const helper = parsed.prefix + "Hooks"
	for (const site of sites) {
		// Recheck at load time. Never reuse argument offsets from a prior scan.
		const matches = parsed.functions.filter((fn) => fn.name === site.name)
		const fn = matches[0]
		if (!fn || matches.length !== 1) continue
		const offsets = site.parameters.map((parameter) => fn.parameters.indexOf(parameter))
		if (offsets.includes(-1)) continue
		output.appendLeft(fn.insert, `,${helper}(${site.slot},[${offsets.join(",")}])`)
		bound.push(site.slot)
	}
	if (bound.length === 0) return
	const runtime = new URL(
		import.meta.url.endsWith(".ts") ? "./effect-hook.ts" : "./effect-hook.js",
		import.meta.url,
	)
	output.append(`\nimport { captureEffect as ${helper} } from ${JSON.stringify(runtime.href)};\n`)
	return { source: output.toString(), bound }
}
