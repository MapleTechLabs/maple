import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import MagicString from "magic-string"
import { Visitor } from "oxc-parser"
import { sensitiveParameter } from "./sensitive.ts"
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
	const start =
		program.body.find((item) => item.type !== "ExpressionStatement" || typeof item.directive !== "string")
			?.start ?? 0
	return { prefix, start, functions: functions.filter((fn) => imports.has(fn.alias)) }
}

interface Hook<S> {
	readonly specifier: string
	readonly name: string
	readonly call: (site: S, offsets: readonly number[]) => string
	/**
	 * Import it before the module's own imports, since in a cycle those can call back into this module.
	 * Also call it when the module loads, so a function that is only created later is listed at once.
	 */
	readonly register?: boolean
}

function rewrite<S extends Pick<Site, "name" | "parameters">>(
	filename: string,
	source: string,
	sites: readonly S[],
	hook: Hook<S>,
) {
	const parsed = effectFunctions(filename, source)
	if (!parsed) return
	const output = new MagicString(source)
	const bound: S[] = []
	const calls: string[] = []
	const helper = parsed.prefix + "Hooks"
	for (const site of sites) {
		// Recheck at load time. Never reuse argument offsets from a prior scan.
		const matches = parsed.functions.filter((fn) => fn.name === site.name)
		const fn = matches[0]
		if (!fn || matches.length !== 1) continue
		const offsets = site.parameters.map((parameter) => fn.parameters.indexOf(parameter))
		if (offsets.includes(-1)) continue
		const call = `${helper}${hook.call(site, offsets)}`
		output.appendLeft(fn.insert, `,${call}`)
		calls.push(call)
		bound.push(site)
	}
	if (bound.length === 0) return
	const load = `import { ${hook.name} as ${helper} } from ${JSON.stringify(hook.specifier)};`
	if (hook.register) {
		output.appendLeft(parsed.start, load)
		output.append(`\n${calls.join(";")};\n`)
	} else output.append(`\n${load}\n`)
	return { source: output.toString(), bound }
}

const extension = import.meta.url.endsWith(".ts") ? "ts" : "js"

export function instrumentEffects(filename: string, source: string, sites: readonly Site[]) {
	const result = rewrite(filename, source, sites, {
		specifier: new URL(`./effect-hook.${extension}`, import.meta.url).href,
		name: "captureEffect",
		call: (site, offsets) => `(${site.slot},[${offsets.join(",")}])`,
	})
	return result && { source: result.source, bound: result.bound.map((site) => site.slot) }
}

/** For a bundler: the hook carries its own names, since no slot is known before the bundle runs. */
export function instrumentBundledEffects(
	filename: string,
	source: string,
	sites: ReadonlyArray<Pick<Site, "name" | "parameters">>,
) {
	return rewrite(filename, source, sites, {
		specifier: fileURLToPath(new URL(`./bundle-hook.${extension}`, import.meta.url)),
		name: "captureBundledEffect",
		call: (site, offsets) =>
			`(${JSON.stringify(site.name)},${JSON.stringify(site.parameters)},[${offsets.join(",")}])`,
		register: true,
	})
}

export interface EffectSelection {
	/** Exact local ESM source files. */
	readonly modules: readonly URL[]
	/** Only explicitly approved scalar arguments can appear in discovery or capture. */
	readonly allow: (candidate: { readonly spanName: string; readonly parameter: string }) => boolean
}

/** The approved functions of each module, read from its source. */
export function selectEffects({ modules, allow }: EffectSelection) {
	const seen = new Set<string>()
	return modules.flatMap((module) => {
		const file = fileURLToPath(module)
		const parsed = effectFunctions(file, readFileSync(file, "utf8"))
		return (parsed?.functions ?? []).flatMap(({ name, parameters }) => {
			if (seen.has(name)) throw new Error(`Ambiguous Effect probe span: ${name}`)
			seen.add(name)
			const approved = parameters.filter(
				(parameter) =>
					/^[A-Za-z_$][\w$]{0,127}$/.test(parameter) &&
					!sensitiveParameter(parameter) &&
					allow({ spanName: name, parameter }) === true,
			)
			return approved.length > 0 ? [{ module, name, parameters: approved }] : []
		})
	})
}
