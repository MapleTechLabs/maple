import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

// Include helpers with no imports in an Effect workspace. A devDependency alone
// doesn't qualify (the standalone Browser SDK must stay free of runtime Effect).
const workspaces = new Map()
const isEffectWorkspace = (root) => {
	if (!workspaces.has(root)) {
		const manifest = join(root, "package.json")
		const pkg = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")) : {}
		workspaces.set(root, Boolean(pkg.dependencies?.effect || pkg.peerDependencies?.effect))
	}
	return workspaces.get(root)
}

const applies = (context) => {
	const root = context.filename
		.replaceAll("\\", "/")
		.match(/^(.*\/(?:apps|packages|lib|examples)\/[^/]+)\/src\//)?.[1]
	// Astro pages can contain separate host scripts and Effect frontmatter.
	if (root && !context.filename.endsWith(".astro") && isEffectWorkspace(root)) return true
	// Scripts, config, examples and tests can be Effect programs too.
	return context.sourceCode.ast.body.some((node) =>
		/^(?:effect(?:\/|$)|@effect\/)/.test(node.source?.value),
	)
}

const rule = ({ description, message, collect }) => ({
	meta: { type: "problem", docs: { description }, messages: { native: message } },
	create(context) {
		if (!applies(context)) return {}
		return collect(context, (node, data) => context.report({ node, messageId: "native", data }))
	},
})

const property = (node) => (node.computed ? node.property.value : node.property.name)
const globalObjects = new Set(["globalThis", "window", "self", "global"])
// A browser root like window is unresolved in a Node lint environment.
const isGlobalObject = (source, node) => {
	if (node.type !== "Identifier" || !globalObjects.has(node.name)) return false
	for (let scope = source.getScope(node); scope; scope = scope.upper) {
		const binding = scope.set.get(node.name)
		if (binding) return binding.defs.length === 0
	}
	return true
}
const isGlobal = (source, node, name) => {
	if (node.type === "Identifier") return node.name === name && source.isGlobalReference(node)
	return node.type === "MemberExpression" && property(node) === name && isGlobalObject(source, node.object)
}

const date = rule({
	description: "Use Effect Clock and DateTime for wall time.",
	message: "Use Clock or DateTime from effect. In synchronous host callbacks use the live Clock.",
	collect({ sourceCode }, report) {
		const check = (node) => {
			if (isGlobal(sourceCode, node.callee, "Date")) report(node)
		}
		return {
			CallExpression: check,
			NewExpression: check,
			VariableDeclarator(node) {
				if (
					node.id.type !== "ObjectPattern" ||
					!node.init ||
					!isGlobal(sourceCode, node.init, "Date")
				)
					return
				for (const entry of node.id.properties) {
					if (
						entry.type === "Property" &&
						(entry.key.value === "now" || (!entry.computed && entry.key.name === "now"))
					)
						report(entry)
				}
			},
			MemberExpression(node) {
				if (property(node) === "now" && isGlobal(sourceCode, node.object, "Date")) report(node)
			},
		}
	},
})

// Allow only statically known Math members with no Effect equivalent. Reject
// aliases of the whole object and dynamic keys, which could hide a restricted use.
const effectMath = new Set(["max", "min", "round", "sign", "random"])
const nativeMath = new Set(Object.getOwnPropertyNames(Math).filter((name) => !effectMath.has(name)))

const math = rule({
	description: "Prefer Effect when a Math operation has an equivalent.",
	message: "Use effect/Number for min, max, round and sign, or effect/Random for randomness.",
	collect({ sourceCode }, report) {
		const check = (node) => {
			const parent = node.parent
			if (
				parent.type === "MemberExpression" &&
				parent.object === node &&
				nativeMath.has(property(parent))
			)
				return
			if (
				parent.type === "VariableDeclarator" &&
				parent.init === node &&
				parent.id.type === "ObjectPattern"
			) {
				for (const entry of parent.id.properties) {
					if (
						entry.type === "Property" &&
						nativeMath.has(entry.key.value ?? (!entry.computed && entry.key.name))
					)
						continue
					report(entry)
				}
				return
			}
			report(node)
		}
		return {
			Identifier(node) {
				if (node.name === "Math" && sourceCode.isGlobalReference(node)) check(node)
			},
			MemberExpression(node) {
				if (isGlobal(sourceCode, node, "Math")) check(node)
			},
		}
	},
})

// A template literal makes a string join unambiguous when both operands are variables.
const arithmeticOperators = new Set(["+", "-", "*", "/", "%", "+=", "-=", "*=", "/=", "%="])
const isStringLiteral = (node) =>
	node.type === "TemplateLiteral" || (node.type === "Literal" && typeof node.value === "string")

const arithmetic = rule({
	description: "Use Effect numeric helpers for arithmetic.",
	message: "Use Number or BigInt from effect for '{{operator}}'. For string joins, use a template literal.",
	collect(_, push) {
		const report = (node) => push(node, { operator: node.operator })
		const check = (node) => {
			if (!arithmeticOperators.has(node.operator)) return
			if (node.operator === "+" && isStringLiteral(node.left)) return
			if ((node.operator === "+" || node.operator === "+=") && isStringLiteral(node.right)) return
			report(node)
		}
		return { BinaryExpression: check, AssignmentExpression: check, UpdateExpression: report }
	},
})

export const effectNumberRules = {
	"no-native-date": date,
	"no-native-math": math,
	"no-native-arithmetic": arithmetic,
}
