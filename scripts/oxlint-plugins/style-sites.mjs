import { KIT_SOURCE, lookOwner } from "./style-checks.mjs"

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

// Lint and Vite inspect the same builder calls and DOM writes.
export function styleSites(program, page, check) {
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
	return {
		AssignmentExpression({ left, operator, right }) {
			if (operator !== "=" || left.type !== "MemberExpression" || left.computed) return
			if (left.property.name === "className") check(right, "class")
			if (left.object.type === "MemberExpression" && left.object.property.name === "style")
				check(right, left.property.name === "cssText" ? "style" : "property", left.property.name)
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
	}
}
