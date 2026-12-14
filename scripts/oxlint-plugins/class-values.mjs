import { classBindings } from "./class-modules.mjs"

// Keep alternatives separate. A missing runtime value makes the layout unknown, but
// independent, complete tokens around it can still violate a link or kit rule.
const UNKNOWN = "\0"
const MAP_GET = Symbol("Map.get")
const LIMIT = 64
const MAX_LENGTH = 8192
const unique = (values) => {
	const result = [...new Set(values)]
	return result.length <= LIMIT ? result : [...result.slice(0, LIMIT - 1), UNKNOWN]
}
const combine = (left, right, separator) => {
	// If the cross product is too large, retain independent chunks. Joining all
	// alternatives into one string could invent a badge from mutually exclusive styles.
	if (left.length * right.length > LIMIT)
		return unique([
			...left.slice(0, LIMIT / 2).map((text) => text + separator + UNKNOWN),
			...right.slice(0, LIMIT / 2).map((text) => UNKNOWN + separator + text),
		])
	return unique(
		left.flatMap((a) =>
			right.map((b) => (a.length + b.length > MAX_LENGTH ? UNKNOWN : a + separator + b)),
		),
	)
}
const name = (key) => (key.type === "Identifier" ? key.name : String(key.value))
const results = new WeakMap()

// Tailwind scans for complete utilities. Even a finite choice of suffixes in
// `bg-${tone}` needs a literal table, or the generated CSS can miss the class.
const utility =
	/^(?:[^\s:]+:)*-?(?:bg|text|border|divide|ring|outline|shadow|rounded|font|leading|tracking|p[xytrblse]?|m[xytrblse]?|gap|space|size|[wh]|max-[wh]|min-[wh]|grid-cols|flex|z|opacity|duration|translate|scale|top|left|right|bottom|inset)-/

// Include early returns and switch arms without descending into nested functions.
function returns(node) {
	switch (node?.type) {
		case "ReturnStatement":
			return [node.argument]
		case "BlockStatement":
			return node.body.flatMap(returns)
		case "IfStatement":
			return [...returns(node.consequent), ...returns(node.alternate)]
		case "SwitchStatement":
			return node.cases.flatMap((arm) => arm.consequent.flatMap(returns))
		default:
			return []
	}
}

const evaluate = (context, expression, property, serializers) => {
	if (!expression) return { values: [UNKNOWN] }
	if (!serializers && !property && results.has(expression)) return results.get(expression)
	const bindings = classBindings(context)
	let budget = 512
	let dynamic
	const concat = (left, right) => {
		for (const a of left) {
			const prefix = a.split(/\s+/).at(-1)
			if (!prefix) continue
			for (const b of right) {
				const suffix = b.split(/\s+/, 1)[0]
				if (suffix && utility.test(prefix + suffix))
					dynamic ??= (prefix + suffix).replaceAll(UNKNOWN, "…")
			}
		}
		return combine(left, right, "")
	}
	const visit = (node, env, path = [], depth = 0) => {
		if (!node || depth > 24 || --budget < 0) return [UNKNOWN]
		const read = (child, keys = path) => visit(child, env, keys, depth + 1)
		const follow = (ref) => {
			if (ref?.namespace) {
				const [key, ...rest] = path
				const target = bindings.member(ref.namespace, key)
				return visit(target?.node, { mod: target?.mod }, rest, depth + 1)
			}
			return visit(ref?.node, ref?.env ?? { mod: ref?.mod }, path, depth + 1)
		}
		switch (node.type) {
			case "TSAsExpression":
			case "TSSatisfiesExpression":
			case "TSNonNullExpression":
			case "ChainExpression":
				return read(node.expression)
			case "Identifier":
				return follow(env.params?.get(node.name) ?? bindings.resolveBinding(node, env.mod))
			case "ConditionalExpression": {
				const test =
					node.test.type === "Identifier" ? env.params?.get(node.test.name)?.node : node.test
				if (test?.type === "Literal") return read(test.value ? node.consequent : node.alternate)
				return unique([...read(node.consequent), ...read(node.alternate)])
			}
			case "LogicalExpression": {
				if (node.operator !== "&&") return unique([...read(node.left), ...read(node.right)])
				const test =
					node.left.type === "Identifier" ? env.params?.get(node.left.name)?.node : node.left
				if (test?.type === "Literal") return test.value ? read(node.right) : [""]
				return unique(["", ...read(node.right)])
			}
			case "MemberExpression": {
				const keys = node.computed ? read(node.property, []) : [name(node.property)]
				return unique(keys.flatMap((key) => read(node.object, [key, ...path])))
			}
			case "ObjectExpression":
			case "ArrayExpression": {
				const [key, ...rest] = path
				if (serializers && key === undefined && node.type === "ObjectExpression") {
					// Keep longhand animation counts and durations in the same declaration block.
					let styles = [""]
					for (const field of node.properties) {
						if (field.type === "SpreadElement") {
							styles = combine(styles, read(field.argument), ";")
							continue
						}
						const keys = field.computed ? read(field.key) : [name(field.key)]
						const props = keys.map((k) =>
							k.startsWith("--") ? k : k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()),
						)
						const values = read(field.value)
						styles = combine(styles, combine(props, values, ":"), ";")
					}
					return styles
				}
				if (key === undefined) return [UNKNOWN]
				const fields =
					node.type === "ArrayExpression"
						? node.elements.map((value, i) => ({ key: String(i), value }))
						: node.properties.map((p) =>
								p.type === "Property" && !p.computed
									? { key: name(p.key), value: p.value }
									: { spread: p.argument },
							)
				// A later explicit key replaces earlier spreads and properties.
				const last = fields.findLastIndex((field) => field.key === key)
				const values = fields
					.slice(last < 0 ? 0 : last)
					.filter((field) => key === UNKNOWN || field.key === key || field.key === undefined)
				return values.length > 0
					? unique(
							values.flatMap((field) =>
								field.spread ? read(field.spread) : read(field.value, rest),
							),
						)
					: [UNKNOWN]
			}
			case "NewExpression": {
				// Literal Map tables have the same finite keys as a record. Leave a
				// data-backed iterable or a computed entry to the runtime checker.
				const pairs = node.arguments[0]
				const [method, key, ...rest] = path
				if (node.callee.name !== "Map" || pairs?.type !== "ArrayExpression" || method !== MAP_GET)
					return [UNKNOWN]
				const entries = pairs.elements.flatMap((pair) => {
					if (pair?.type !== "ArrayExpression" || pair.elements[0]?.type !== "Literal")
						return [UNKNOWN]
					if (key !== UNKNOWN && String(pair.elements[0].value) !== key) return []
					return read(pair.elements[1], rest)
				})
				return entries.length ? unique(entries) : [UNKNOWN]
			}
			case "CallExpression": {
				const callee = node.callee
				if (
					callee.type === "MemberExpression" &&
					callee.property.name === "get" &&
					node.arguments.length === 1
				)
					return unique(
						read(node.arguments[0], []).flatMap((key) =>
							read(callee.object, [MAP_GET, key, ...path]),
						),
					)
				if (serializers && callee.name === "styleText") {
					serializers.add(node)
					return read(node.arguments[0])
				}
				const binding =
					callee.type === "Identifier" ? bindings.resolveBinding(callee, env.mod) : undefined
				if (
					binding?.joiner ||
					(!binding && callee.type === "Identifier" && ["cn", "cx", "clsx"].includes(callee.name))
				) {
					const classes = (arg) => {
						if (arg?.type === "Literal" && !arg.value) return [""]

						if (arg?.type === "ArrayExpression")
							return arg.elements.reduce((all, item) => combine(all, classes(item), " "), [""])
						if (arg?.type === "ObjectExpression")
							return arg.properties.reduce(
								(all, p) => {
									if (p.type !== "Property") return combine(all, [UNKNOWN], " ")
									const keys = p.computed ? read(p.key) : [name(p.key)]
									return combine(
										all,
										p.value.type === "Literal"
											? p.value.value
												? keys
												: [""]
											: ["", ...keys],
										" ",
									)
								},
								[""],
							)
						return read(arg)
					}
					return node.arguments.reduce((all, arg) => combine(all, classes(arg), " "), [""])
				}
				if (
					callee.type === "MemberExpression" &&
					callee.property.name === "join" &&
					callee.object.type === "ArrayExpression" &&
					node.arguments[0]?.value === " "
				)
					return callee.object.elements.reduce((all, item) => combine(all, read(item), " "), [""])
				const namespace =
					callee.type === "MemberExpression" &&
					!callee.computed &&
					callee.object.type === "Identifier"
						? bindings.resolveBinding(callee.object, env.mod)?.namespace
						: undefined
				const ref = namespace ? bindings.member(namespace, callee.property.name) : binding
				const fn = ref?.node
				if (
					!fn ||
					!["ArrowFunctionExpression", "FunctionDeclaration", "FunctionExpression"].includes(
						fn.type,
					)
				)
					return [UNKNOWN]
				if (fn.params.some((p) => p.type !== "Identifier")) return [UNKNOWN]
				const branches = fn.body.type === "BlockStatement" ? returns(fn.body) : [fn.body]
				if (!branches.length) return [UNKNOWN]
				const params = new Map(
					fn.params.map((p, index) => [p.name, { node: node.arguments[index], env }]),
				)
				return unique(
					branches.flatMap((result) => visit(result, { mod: ref.mod, params }, path, depth + 1)),
				)
			}
		}
		if (path.length > 0) return [UNKNOWN]
		if (node.type === "Literal") return [String(node.value ?? "")]
		if (node.type === "BinaryExpression" && node.operator === "+")
			return concat(read(node.left), read(node.right))
		if (node.type === "TemplateLiteral") {
			let texts = [node.quasis[0].value.cooked ?? node.quasis[0].value.raw]
			for (const [i, expr] of node.expressions.entries()) {
				texts = concat(concat(texts, read(expr)), [
					node.quasis[i + 1].value.cooked ?? node.quasis[i + 1].value.raw,
				])
			}
			return texts
		}
		return [UNKNOWN]
	}
	const values = visit(expression, {}, property ? [property] : [])
	const result = { values, dynamic }
	if (!serializers && !property) results.set(expression, result)
	return result
}

export const dynamicUtility = (context, node) => evaluate(context, node).dynamic
const classValues = (context, node, key) =>
	node?.optionsObject
		? evaluate(context, node.optionsObject, node.key).values
		: evaluate(context, node, key).values

export const classChunks = (context, node, property) =>
	unique(classValues(context, node, property).flatMap((value) => value.split(/\S*\0\S*/))).filter(Boolean)

export const classLists = (context, classes) =>
	classes
		.reduce((all, arg) => combine(all, classValues(context, arg), " "), [""])
		.map((text) => text.trim().split(/\s+/).filter(Boolean))

export const complete = (tokens) => tokens.every((token) => !token.includes(UNKNOWN))

export const styleValues = (context, node, key, visited) => evaluate(context, node, key, visited).values
