/**
 * Raw elements in an Effect UI view: `h.div.class("flex").attrs({ class }).on("click", m).children(...)`,
 * `h.span("text")` or a bare `h.input`.
 *
 * `elementSite(context, member)` reads one element from its `h.<tag>` member expression, so a chain is seen
 * once, at its outermost call. Rules report on `site.node`.
 */

const TAG = /^[a-z][a-zA-Z0-9]*$/

/** `h.div`, the root of every raw element; `h.Class` and other capitalised helpers are not elements. */
const elementOf = (node) =>
	!node.computed &&
	node.object.type === "Identifier" &&
	node.object.name === "h" &&
	node.property.type === "Identifier" &&
	TAG.test(node.property.name)
		? node.property.name
		: undefined

const EFFECT_UI_SOURCE = /^effect\/ui(?:\/|$)/

/** A file is an Effect UI view when it imports `effect/ui` (types included). */
export const isEffectUiFile = (context) =>
	context.sourceCode.ast.body.some(
		(statement) =>
			statement.type === "ImportDeclaration" &&
			typeof statement.source.value === "string" &&
			EFFECT_UI_SOURCE.test(statement.source.value),
	)

/** The text of a string literal or an expression-free template, else undefined. */
const literalText = (node) => {
	if (node?.type === "Literal" && typeof node.value === "string") return node.value
	if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.raw
	return undefined
}

/** Resolve only the nearest lexical binding. A parameter or a mutable variable shadows an outer const. */
const constInitializer = (context, node) => {
	for (let scope = context.sourceCode.getScope(node); scope; scope = scope.upper) {
		const variable = scope.set.get(node.name)
		if (!variable) continue
		const [def] = variable.defs
		if (
			variable.defs.length !== 1 ||
			def.type !== "Variable" ||
			def.parent.kind !== "const" ||
			def.node.id.type !== "Identifier"
		)
			return
		return def.node.init
	}
}

// Bound recursion through cyclic aliases and concatenations. Only complete strings are safe
// for rules that need to see the entire class list (e.g. a responsive display can rule out a stack).
const classText = (context, node, depth = 0) => {
	if (!node || depth > 12) return
	const read = (part) => classText(context, part, depth + 1)
	if (node.type === "Identifier") return read(constInitializer(context, node))
	if (node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression") return read(node.expression)
	if (node.type === "BinaryExpression" && node.operator === "+") {
		const left = read(node.left)
		const right = read(node.right)
		if (left !== undefined && right !== undefined) return left + right
		return
	}
	if (node.type === "TemplateLiteral") {
		let text = node.quasis[0].value.cooked
		for (const [index, expression] of node.expressions.entries()) {
			const part = read(expression)
			if (part === undefined) return
			text += part + node.quasis[index + 1].value.cooked
		}
		return text
	}
	return literalText(node)
}

/** Individual class chunks are useful even when a branch or interpolation is dynamic. */
export const classChunks = (context, node, depth = 0) => {
	if (!node || depth > 12) return []
	const chunks = (part) => classChunks(context, part, depth + 1)
	if (node.type === "Identifier") return chunks(constInitializer(context, node))
	if (node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression")
		return chunks(node.expression)
	const text = classText(context, node)
	if (text !== undefined) return [text]
	if (node.type === "TemplateLiteral")
		return [...node.quasis.map((quasi) => quasi.value.raw), ...node.expressions.flatMap(chunks)]
	if (node.type === "ConditionalExpression") return [...chunks(node.consequent), ...chunks(node.alternate)]
	if (node.type === "LogicalExpression") return chunks(node.right)
	if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "cn")
		return node.arguments.flatMap(chunks)
	return []
}

const keyName = (key) =>
	key.type === "Identifier"
		? key.name
		: key.type === "Literal" && typeof key.value === "string"
			? key.value
			: undefined

/**
 * The class arguments of an element: every `.class(...)` token, `.attrs({ class })` and
 * `.attr("class", x)`. Each entry is an expression node.
 */
export const classArguments = (calls) => {
	const found = []
	for (const { method, args } of calls) {
		if (method === "class") found.push(...args)
		else if (method === "attr" && literalText(args[0]) === "class") found.push(args[1])
		else if (method === "attrs" && args[0]?.type === "ObjectExpression")
			for (const property of args[0].properties)
				if (property.type === "Property" && keyName(property.key) === "class")
					found.push(property.value)
	}
	return found
}

/**
 * The builder calls chained onto `node` (`.class(...).on(...)`) and the outermost call, which is
 * `node` itself when nothing is chained.
 */
export const chainAfter = (start) => {
	const calls = []
	let node = start
	while (
		node.parent?.type === "MemberExpression" &&
		node.parent.object === node &&
		!node.parent.computed &&
		node.parent.property.type === "Identifier" &&
		node.parent.parent?.type === "CallExpression" &&
		node.parent.parent.callee === node.parent
	) {
		calls.push({ method: node.parent.property.name, args: node.parent.parent.arguments })
		node = node.parent.parent
	}
	return { calls, node }
}

/**
 * The element rooted at `member` (`h.<tag>`), or undefined when it is not one. A bare `h.input`
 * counts only in a file that imports `effect/ui`, where `h` is surely the view builder.
 */
const elementSite = (context, member, effect) => {
	const element = elementOf(member)
	if (element === undefined) return undefined
	const calls = []
	let start = member
	const parent = member.parent
	if (parent?.type === "CallExpression" && parent.callee === member) {
		calls.push({ method: null, args: parent.arguments })
		start = parent
	}
	const chain = chainAfter(start)
	calls.push(...chain.calls)
	const node = chain.node
	if (calls.length === 0 && !effect) return undefined
	const classes = classArguments(calls)
	return {
		element,
		node,
		effect,
		/** Tokens when every class value is statically known, else undefined. */
		literalTokens: () => {
			if (classes.length === 0) return undefined
			const texts = classes.map((value) => classText(context, value))
			if (texts.some((text) => text === undefined)) return undefined
			return texts.join(" ").split(/\s+/).filter(Boolean)
		},
		/** Tokens from every string chunk of the class values (`cn` arguments, ternary branches). */
		chunkTokens: () =>
			classes
				.flatMap((value) => classChunks(context, value))
				.flatMap((chunk) => chunk.split(/\s+/))
				.filter(Boolean),
		hasClick: () => calls.some(({ method, args }) => method === "on" && literalText(args[0]) === "click"),
	}
}

/**
 * Visitors that call `check(site)` for every raw element. The file's syntax is read once, on the
 * first element.
 */
export const elementSites = (context, check) => {
	let effect
	return {
		MemberExpression(node) {
			if (elementOf(node) === undefined) return
			effect ??= isEffectUiFile(context)
			const site = elementSite(context, node, effect)
			if (site !== undefined) check(site)
		},
	}
}
