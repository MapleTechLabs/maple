import { classChunks, classLists, complete } from "./class-values.mjs"
export { classChunks, classLists }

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

/**
 * The class arguments of an element: every `.class(...)` token, `.attrs({ class })` and
 * `.attr("class", x)`. Indirect attribute objects carry the property to resolve.
 */
export const classArguments = (calls) => {
	const found = []
	for (const { method, args } of calls) {
		if (method === "class") found.push(...args)
		else if (method === "attr" && literalText(args[0]) === "class") found.push(args[1])
		else if (method === "attrs" && args[0]) {
			const object = args[0]
			if (
				object.type !== "ObjectExpression" ||
				object.properties.some(
					(p) => p.type === "SpreadElement" || (p.key.name ?? p.key.value) === "class",
				)
			)
				found.push({ optionsObject: object, key: "class" })
		}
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
		/** Complete alternatives only. Never invent a layout by mixing different branches. */
		literalTokens: () => {
			if (classes.length === 0) return
			const lists = classLists(context, classes)
			if (!lists.every(complete)) return
			return [...new Set(lists.flat())]
		},
		classLists: () => classLists(context, classes),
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
