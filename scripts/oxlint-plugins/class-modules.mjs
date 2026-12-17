/** Resolve source bindings without loading or running application code. */
import { readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { parseSync } from "oxc-parser"

const ROOT = fileURLToPath(new URL("../../", import.meta.url))
const sourcePath = (filename, source) => {
	if (source.startsWith(".")) return resolve(dirname(filename), source)
	if (source.startsWith("@/")) {
		const src = filename.lastIndexOf(sep + "src" + sep)
		if (src >= 0) return resolve(filename.slice(0, src + 5), source.slice(2))
	}
	const shared = /^@maple\/(views|ui)\/(.+)$/.exec(source)
	if (shared) return resolve(ROOT, "packages", shared[1], "src", shared[2])
}

const nameOf = (id) => id.name ?? id.value
const importName = (specifier) =>
	specifier.type === "ImportSpecifier"
		? nameOf(specifier.imported)
		: specifier.type === "ImportDefaultSpecifier"
			? "default"
			: "*"

const indexModule = (filename, program) => {
	const bindings = new Map()
	const exports = new Map()
	const stars = []
	for (const statement of program.body) {
		const named = statement.type === "ExportNamedDeclaration"
		const isDefault = statement.type === "ExportDefaultDeclaration"
		const decl = named || isDefault ? statement.declaration : statement
		const bind = (id, value) => {
			if (id?.type !== "Identifier") return
			bindings.set(id.name, { node: value })
			if (named) exports.set(id.name, { node: value })
		}
		if (decl?.type === "VariableDeclaration" && decl.kind === "const")
			for (const item of decl.declarations) bind(item.id, item.init)
		if (decl?.type === "FunctionDeclaration") bind(decl.id, decl)
		if (isDefault) exports.set("default", { node: decl })
		if (statement.type === "ImportDeclaration")
			for (const spec of statement.specifiers)
				bindings.set(spec.local.name, { source: statement.source.value, name: importName(spec) })
		if (named && statement.exportKind !== "type")
			for (const spec of statement.specifiers)
				exports.set(nameOf(spec.exported), {
					source: statement.source?.value,
					name: nameOf(spec.local),
				})
		if (
			statement.type === "ExportAllDeclaration" &&
			!statement.exported &&
			statement.exportKind !== "type"
		)
			stars.push(statement.source.value)
	}
	return { filename, bindings, exports, stars }
}

// Share the parsed imports between rules for this file, never across editor revisions.
const caches = new WeakMap()
export const classBindings = (context) => {
	const program = context.sourceCode.ast
	if (caches.has(program)) return caches.get(program)
	const modules = new Map()
	const entry = resolve(context.filename)
	const root = entry.startsWith(ROOT) ? ROOT : dirname(entry) + sep
	const realRoot = realpathSync(root) + sep
	const load = (filename, source) => {
		const path = sourcePath(filename, source)
		if (!path?.startsWith(root) || path.includes(sep + "node_modules" + sep) || path.includes("\0"))
			return
		if (modules.has(path)) return modules.get(path)
		if (modules.size >= 64) return
		const stem = path.replace(/\.js$/, "")
		const candidates = /\.[jt]sx?$/.test(path)
			? [path, stem + ".ts"]
			: [
					stem + ".ts",
					stem + ".tsx",
					stem + ".js",
					resolve(stem, "index.ts"),
					resolve(stem, "index.js"),
				]
		let result
		try {
			const file = candidates.find((candidate) =>
				statSync(candidate, { throwIfNoEntry: false })?.isFile(),
			)
			if (file && realpathSync(file).startsWith(realRoot)) {
				const parsed = parseSync(file, readFileSync(file, "utf8"))
				if (parsed.errors.length === 0) result = indexModule(file, parsed.program)
			}
		} catch {
			// A missing or unreadable import is unknown, just like an unresolved package.
		}
		modules.set(path, result)
		return result
	}
	const lookup = (mod, ref, seen = new Set()) => {
		if (!ref || seen.has(ref) || seen.size > 32) return
		seen.add(ref)
		if ("node" in ref) return { mod, node: ref.node }
		if (!ref.source) return lookup(mod, mod.bindings.get(ref.name), seen)
		if (
			(ref.source === "@maple/ui/lib/utils" && ref.name === "cn") ||
			(ref.source === "@maple/ui/lib/variants" && ref.name === "cx") ||
			(ref.source === "clsx" && ["clsx", "default"].includes(ref.name))
		)
			return { joiner: true }
		const target = load(mod?.filename ?? entry, ref.source)
		if (!target) return
		if (ref.name === "*") return { namespace: target }
		const exported = target.exports.get(ref.name)
		if (exported) return lookup(target, exported, seen)
		if (ref.name !== "default") {
			for (const source of target.stars) {
				const found = lookup(target, { source, name: ref.name }, seen)
				if (found) return found
			}
		}
	}
	const resolveBinding = (node, mod) => {
		if (mod) return lookup(mod, mod.bindings.get(node.name))
		// Respect lexical shadowing, including parameters and mutable locals.
		for (let scope = context.sourceCode.getScope(node); scope; scope = scope.upper) {
			const variable = scope.set.get(node.name)
			if (!variable) continue
			if (variable.defs.length !== 1) return {}
			const [def] = variable.defs
			if (def.type === "ImportBinding")
				return lookup(undefined, { source: def.parent.source.value, name: importName(def.node) })
			if (def.type === "FunctionName") return { node: def.node }
			if (def.type === "Variable" && def.parent.kind === "const" && def.node.id.type === "Identifier")
				return { node: def.node.init }
			return {}
		}
	}
	const bindings = {
		resolveBinding,
		member: (mod, key) => lookup(mod, mod.exports.get(key)),
	}
	caches.set(program, bindings)
	return bindings
}
