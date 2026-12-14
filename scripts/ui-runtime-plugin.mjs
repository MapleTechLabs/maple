import { posix } from "node:path"
import MagicString from "magic-string"
import { parseSync, Visitor } from "oxc-parser"
import { KIT_SOURCE, lookOwner } from "./oxlint-plugins/style-checks.mjs"

const workspace = /(?:^|\/)((?:apps\/(?:web|local-ui)|packages\/(?:views|ui))\/src\/.+\.ts)$/

// Find the element or imported kit builder that owns a chained .class/.attr/.attrs.
function owner(node, kit) {
	while (node.type === "CallExpression") {
		if (node.callee.type === "Identifier") return kit.get(node.callee.name)
		if (node.callee.type !== "MemberExpression") return
		node = node.callee.object
	}
	if (node.type === "MemberExpression" && !node.computed && node.object.name === "h")
		return node.property.name
}

const hasStyles = (object, key) =>
	object.type !== "ObjectExpression" ||
	object.properties.some(
		(p) => p.type === "SpreadElement" || p.computed || [key, "style"].includes(p.key.name ?? p.key.value),
	)

// Run before TypeScript is stripped, so diagnostics and source maps point at the view.
export function uiRuntimeChecks({ test = false } = {}) {
	return {
		name: "maple-runtime-styles",
		enforce: "pre",
		apply: "serve",
		// The injected import is invisible to Vite's initial dependency scan. Discovering
		// this CommonJS module mid-test would reload the browser project.
		config: () => ({ optimizeDeps: { include: ["postcss/lib/list"] } }),
		transform(code, id) {
			const file = workspace.exec(id)?.[1]
			if (
				!file ||
				file.endsWith(".test.ts") ||
				!/\.(?:class|attrs?|setAttribute|style)\b|\.className\s*=|\/kit\//.test(code)
			)
				return
			const page =
				!/^(?:packages\/ui\/|packages\/views\/src\/testing\/|apps\/web\/src\/lab\/)/.test(file) &&
				!file.includes("/src/kit/")
			const { program } = parseSync(id, code)
			const kit = new Map()
			if (page)
				for (const node of program.body) {
					if (node.type !== "ImportDeclaration" || !KIT_SOURCE.test(node.source.value)) continue
					for (const spec of node.specifiers) {
						if (spec.type !== "ImportSpecifier") continue
						const name = spec.imported.name ?? spec.local.name
						if (lookOwner(name)) kit.set(spec.local.name, "kit")
						if (name === "HStack" || name === "VStack") kit.set(spec.local.name, "stack")
					}
				}
			const source = new MagicString(code)
			function check(arg, kind, target) {
				if (!arg || arg.type === "SpreadElement" || (kind === "class" && arg.type === "Literal"))
					return
				const line = code.slice(0, arg.start).split("\n").length
				const args = [kind, target ?? "", file + ":" + line]
					.map((value) => JSON.stringify(value))
					.join(",")
				source.appendLeft(arg.start, "__mapleStyle((")
				source.appendLeft(arg.end, ")," + args + (test ? ",__mapleFinish)" : ")"))
			}
			new Visitor({
				AssignmentExpression({ left, operator, right }) {
					if (operator !== "=" || left.type !== "MemberExpression" || left.computed) return
					if (left.property.name === "className") check(right, "class")
					if (left.object.type === "MemberExpression" && left.object.property.name === "style")
						check(
							right,
							left.property.name === "cssText" ? "style" : "property",
							left.property.name,
						)
				},
				CallExpression({ callee, arguments: args }) {
					if (callee.type === "Identifier" && kit.has(callee.name)) {
						const options = args[1]
						if (options !== undefined && hasStyles(options, "className"))
							check(options, "options", kit.get(callee.name))
						return
					}
					if (callee.type !== "MemberExpression" || callee.computed) return
					const method = callee.property.name
					if (
						method === "assign" &&
						callee.object.name === "Object" &&
						args[0]?.type === "MemberExpression" &&
						args[0].property.name === "style"
					)
						for (const source of args.slice(1)) check(source, "style")
					if (
						method === "setProperty" &&
						callee.object.property?.name === "style" &&
						typeof args[0]?.value === "string"
					)
						check(args[1], "property", args[0].value)
					if (!["class", "attr", "attrs", "setAttribute"].includes(method)) return
					const target = page ? owner(callee.object, kit) : undefined
					if (method === "class") for (const arg of args) check(arg, "class", target)
					if (
						(method === "attr" || method === "setAttribute") &&
						["class", "style"].includes(args[0]?.value)
					)
						check(args[1], args[0].value, target)
					if (method === "attrs" && args[0] !== undefined && hasStyles(args[0], "class"))
						check(args[0], "attrs", target)
				},
			}).visit(program)
			if (!source.hasChanged()) return
			const path = posix.relative(posix.dirname(file), "scripts/ui-runtime.mjs")
			source.prepend("import { checkStyle as __mapleStyle } from " + JSON.stringify(path) + ";\n")
			if (test) source.prepend('import { onTestFinished as __mapleFinish } from "vitest";\n')
			return { code: source.toString(), map: source.generateMap({ hires: true, source: id }) }
		},
	}
}
