/**
 * Raw elements in a view, in both view syntaxes the dashboard has:
 *
 * - Foldkit: `h.div([h.Class("flex"), h.OnClick(m)], children)`;
 * - Effect UI: `h.div.class("flex").attrs({ class }).on("click", m).children(...)`, `h.span("text")`
 *   or a bare `h.input`.
 *
 * `elementSite(member)` reads one element from its `h.<tag>` member expression, so a chain is seen
 * once, at its outermost call. Rules report on `site.node` and name the kit by `site.effect`.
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

const EFFECT_UI_SOURCE = /^@effect\/ui(?:\/|$)/

/** A file is an Effect UI view when it imports `@effect/ui` (types included). */
export const isEffectUiFile = (context) =>
	context.sourceCode.ast.body.some(
		(statement) =>
			statement.type === "ImportDeclaration" &&
			typeof statement.source.value === "string" &&
			EFFECT_UI_SOURCE.test(statement.source.value),
	)

/** String chunks of a class expression: literals, template quasis, `cn(...)` / ternary branches. */
export const classChunks = (node) => {
	if (node === null || node === undefined) return []
	if (node.type === "Literal" && typeof node.value === "string") return [node.value]
	if (node.type === "TemplateLiteral") return node.quasis.map((quasi) => quasi.value.raw)
	if (node.type === "ConditionalExpression")
		return [...classChunks(node.consequent), ...classChunks(node.alternate)]
	if (node.type === "LogicalExpression") return classChunks(node.right)
	if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "cn")
		return node.arguments.flatMap(classChunks)
	return []
}

/** The text of a string literal or an expression-free template, else undefined. */
const literalText = (node) => {
	if (node?.type === "Literal" && typeof node.value === "string") return node.value
	if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.raw
	return undefined
}

const keyName = (key) =>
	key.type === "Identifier"
		? key.name
		: key.type === "Literal" && typeof key.value === "string"
			? key.value
			: undefined

/** `h.Class(...)` / `h.OnClick(...)`: a Foldkit attribute call. */
const foldkitAttribute = (node, name) =>
	node?.type === "CallExpression" &&
	node.callee.type === "MemberExpression" &&
	!node.callee.computed &&
	node.callee.object.type === "Identifier" &&
	node.callee.object.name === "h" &&
	node.callee.property.type === "Identifier" &&
	node.callee.property.name === name

/**
 * The class arguments of an element: Foldkit's first `h.Class(x)`, or every Effect UI `.class(...)`
 * token, `.attrs({ class })` and `.attr("class", x)`. Each entry is an expression node.
 */
export const classArguments = (calls) => {
	const found = []
	for (const { method, args } of calls) {
		if (method === null) {
			const attributes = args[0]?.type === "ArrayExpression" ? args[0].elements : []
			const attribute = attributes.find((candidate) => foldkitAttribute(candidate, "Class"))
			if (attribute !== undefined) found.push(attribute.arguments[0])
		} else if (method === "class") found.push(...args)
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
 * The element rooted at `member` (`h.<tag>`), or undefined when it is not one. In a Foldkit file only
 * called elements count, as they always have; Effect UI also renders a bare `h.input`.
 */
export const elementSite = (member, effect) => {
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
		/** Tokens when every class value is a plain string, else undefined (as Foldkit's rules read it). */
		literalTokens: () => {
			if (classes.length === 0) return undefined
			const texts = classes.map(literalText)
			if (texts.some((text) => text === undefined)) return undefined
			return texts.join(" ").split(/\s+/).filter(Boolean)
		},
		/** Tokens from every string chunk of the class values (`cn` arguments, ternary branches). */
		chunkTokens: () =>
			classes
				.flatMap(classChunks)
				.flatMap((chunk) => chunk.split(/\s+/))
				.filter(Boolean),
		hasClick: () =>
			calls.some(({ method, args }) =>
				method === null
					? args[0]?.type === "ArrayExpression" &&
						args[0].elements.some((attribute) => foldkitAttribute(attribute, "OnClick"))
					: method === "on" && literalText(args[0]) === "click",
			),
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
			const site = elementSite(node, effect)
			if (site !== undefined) check(site)
		},
	}
}
