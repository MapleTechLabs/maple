/**
 * `no-manual-undefined-map`: an `undefined` check that maps an optional value by hand.
 *
 *   ...(x === undefined ? undefined : { k: x })  ->  ...UndefinedOr.map(x, (x) => ({ k: x }))
 *   ...(x !== undefined && { k: x })             ->  the same
 *   x === undefined ? undefined : f(x)           ->  UndefinedOr.map(x, (x) => f(x))
 *
 * Reports only what it can rewrite. Left alone: a branch that never reads the value (a condition,
 * not a map), one that awaits or yields, one that reads other parts of the checked object (the
 * check may narrow it), one that calls the checked member as a method or writes to it, and
 * `null` checks.
 *
 * Exported as a factory so a host repo can grant per-file allowances while it converts old code.
 */

const FUNCTIONS = new Set(["FunctionExpression", "FunctionDeclaration", "ArrowFunctionExpression"])
const TRANSPARENT = new Set(["ParenthesizedExpression", "ChainExpression", "TSNonNullExpression"])
const SKIPPED_KEYS = new Set(["parent", "typeAnnotation", "typeArguments", "typeParameters", "returnType"])
const KEYED = new Set(["Property", "MethodDefinition", "PropertyDefinition", "AccessorProperty"])
// Property names that cannot name the callback parameter.
const RESERVED = new Set(
	"arguments await break case catch class const continue debugger default delete do else enum eval export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof undefined var void while with yield".split(
		" ",
	),
)

const unparen = (node) => (node.type === "ParenthesizedExpression" ? unparen(node.expression) : node)
const bare = (node) => (TRANSPARENT.has(node.type) ? bare(node.expression) : node)
const rangeOf = (node) => node.range ?? [node.start, node.end]
const isNode = (value) => value !== null && typeof value === "object" && typeof value.type === "string"

/** `undefined` or `null`, the two values a presence check compares against. */
const absenceOf = (node) => {
	const inner = unparen(node)
	if (inner.type === "Identifier" && inner.name === "undefined") return "undefined"
	if (inner.type === "Literal" && inner.raw === "null") return "null"
	return undefined
}

/** `x`, `a.b.c`, `a?.b`, `this.a`, `row[0]`: something read twice means the same thing twice. */
const isReferenceChain = (node) => {
	const inner = bare(node)
	if (inner.type === "Identifier") return inner.name !== "undefined"
	if (inner.type !== "MemberExpression") return false
	const object = bare(inner.object)
	if (object.type !== "ThisExpression" && !isReferenceChain(object)) return false
	if (!inner.computed) return true
	const property = unparen(inner.property)
	return property.type === "Literal" || property.type === "Identifier"
}

/** The same access path, ignoring `?.`, `!` and parentheses (the check already narrowed them). */
const sameReference = (left, right) => {
	const a = bare(left)
	const b = bare(right)
	if (a.type !== b.type) return false
	if (a.type === "Identifier" || a.type === "PrivateIdentifier") return a.name === b.name
	if (a.type === "ThisExpression") return true
	if (a.type === "Literal") return a.value === b.value
	if (a.type !== "MemberExpression") return false
	return (
		a.computed === b.computed &&
		sameReference(a.object, b.object) &&
		sameReference(a.property, b.property)
	)
}

/** `x === undefined`, `x != null`, ...: which value is checked, against what, and which side is "present". */
const presenceTest = (test) => {
	const node = unparen(test)
	if (node.type !== "BinaryExpression") return undefined
	const operator = node.operator
	if (operator !== "===" && operator !== "!==" && operator !== "==" && operator !== "!=") return undefined
	const rightAbsence = absenceOf(node.right)
	const marker = rightAbsence ?? absenceOf(node.left)
	if (marker === undefined) return undefined
	const subject = unparen(rightAbsence === undefined ? node.right : node.left)
	if (!isReferenceChain(subject)) return undefined
	return {
		subject,
		absent: operator.length === 2 ? "nullish" : marker,
		presentWhenTrue: operator.startsWith("!"),
	}
}

const rootName = (node) => {
	const inner = bare(node)
	if (inner.type === "Identifier") return inner.name
	return inner.type === "MemberExpression" ? rootName(inner.object) : undefined
}

/** Child nodes that are evaluated: no type positions, no property names. */
const childrenOf = (node) => {
	const skipKey = KEYED.has(node.type) && !node.computed
	const out = []
	for (const key of Object.keys(node)) {
		if (SKIPPED_KEYS.has(key)) continue
		if (key === "property" && node.type === "MemberExpression" && !node.computed) continue
		if (key === "key" && (skipKey || node.shorthand === true)) continue
		const value = node[key]
		const binding = key === "params" || (key === "id" && node.type === "VariableDeclarator")
		for (const child of Array.isArray(value) ? value : [value]) {
			if (isNode(child))
				out.push({ child, binding: binding || (key === "param" && node.type === "CatchClause") })
		}
	}
	return out
}

/** Where the present branch reads the subject, and every other name it mentions or declares. */
const analyse = (body, subject) => {
	const result = { occurrences: [], names: new Set(), bound: new Set(), suspends: false }
	const visit = (node, owner, state) => {
		if ((node.type === "AwaitExpression" || node.type === "YieldExpression") && !state.nested)
			result.suspends = true
		if (sameReference(node, subject)) {
			result.occurrences.push({ node, owner })
			return
		}
		if (node.type === "Identifier") {
			result.names.add(node.name)
			if (state.binding) result.bound.add(node.name)
			return
		}
		const nested = state.nested || FUNCTIONS.has(node.type)
		for (const { child, binding } of childrenOf(node))
			visit(child, node, { nested, binding: state.binding || binding })
	}
	visit(body, undefined, { nested: false, binding: false })
	return result
}

const MESSAGE =
	'`{{subject}}` is mapped by hand behind an `undefined` check. Use `UndefinedOr.map({{subject}}, ({{param}}) => ...)` from `effect`: in an object spread, `...UndefinedOr.map(value, (value) => ({ key: value }))` leaves the key out when the value is absent. `oxlint --fix` rewrites it. A value that is already an `Option` takes `Option.map` and `Option.getOrUndefined`. Do not swap in a truthiness check (`value && { ... }`), which also drops `""` and `0`, or a file-local helper.'

const OVER_ALLOWANCE =
	" This file may keep {{allowed}} of these while existing code is converted and now has {{count}}: fix the ones you added, or more."

const isObjectSpreadArgument = (node) => {
	const parent = node.parent?.type === "ParenthesizedExpression" ? node.parent.parent : node.parent
	return parent?.type === "SpreadElement" && parent.parent?.type === "ObjectExpression"
}

/** The test and the branch that runs when the value is present, or nothing if this is another shape. */
const candidateOf = (node) => {
	if (node.type === "ConditionalExpression") {
		const presence = presenceTest(node.test)
		if (presence === undefined) return undefined
		const [present, absent] = presence.presentWhenTrue
			? [node.consequent, node.alternate]
			: [node.alternate, node.consequent]
		return absenceOf(absent) === "undefined" ? { ...presence, body: unparen(present) } : undefined
	}
	// `x !== undefined && { ... }` only omits a key inside an object spread; elsewhere it yields `false`.
	if (node.operator !== "&&" || !isObjectSpreadArgument(node)) return undefined
	const presence = presenceTest(node.left)
	return presence?.presentWhenTrue === true ? { ...presence, body: unparen(node.right) } : undefined
}

const lastName = (subject) => {
	const inner = bare(subject)
	if (inner.type === "Identifier") return inner.name
	const property = inner.property
	const usable = !inner.computed && property.type === "Identifier" && !RESERVED.has(property.name)
	return usable ? property.name : "value"
}

/** A name for the callback parameter that captures nothing the branch already reads. */
const parameterName = (subject, taken) => {
	const base = lastName(subject)
	if (bare(subject).type === "Identifier") return base
	return [base, "value", "defined", `${base}Value`].find((name) => !taken.has(name))
}

/** A read the parameter cannot stand in for: a write, or a method call that would lose its `this`. */
const needsTheOriginal = ({ node, owner }, isIdentifier) => {
	if (owner === undefined) return false
	if (owner.type === "AssignmentExpression") return owner.left === node
	if (owner.type === "UpdateExpression") return true
	if (owner.type === "UnaryExpression") return owner.operator === "delete"
	if (isIdentifier) return false
	return (
		(owner.type === "CallExpression" && owner.callee === node) ||
		(owner.type === "TaggedTemplateExpression" && owner.tag === node)
	)
}

/** What the rule can rewrite, and nothing else: the README lists each exclusion. */
const rewriteOf = (node) => {
	const candidate = candidateOf(node)
	if (candidate === undefined || candidate.absent !== "undefined") return undefined
	const { subject, body } = candidate
	const found = analyse(body, subject)
	// Reads nothing (a condition, not a map), returns the value as is, or cannot move into a callback.
	if (found.occurrences.length === 0 || found.suspends || sameReference(body, subject)) return undefined
	const root = rootName(subject)
	const isIdentifier = bare(subject).type === "Identifier"
	// The check may be narrowing the object the branch goes on to read: a callback would lose that.
	if (!isIdentifier && (root === undefined || found.names.has(root) || found.bound.has(root)))
		return undefined
	if (found.occurrences.some((occurrence) => needsTheOriginal(occurrence, isIdentifier))) return undefined
	const param = parameterName(subject, found.names)
	if (param === undefined) return undefined
	return { subject, body, param, occurrences: found.occurrences }
}

const EFFECT_MODULE = "effect"
const IMPORTED = "UndefinedOr"

/** How to bring `UndefinedOr` into scope: nothing if it is there, else a specifier or a new import. */
const importEdit = (program) => {
	const imports = program.body.filter((statement) => statement.type === "ImportDeclaration")
	if (imports.some((node) => node.specifiers.some((specifier) => specifier.local.name === IMPORTED)))
		return undefined
	const named = imports.find(
		(node) =>
			node.source.value === EFFECT_MODULE &&
			node.importKind !== "type" &&
			node.specifiers.length > 0 &&
			node.specifiers.every((specifier) => specifier.type === "ImportSpecifier"),
	)
	if (named !== undefined) return { after: named.specifiers.at(-1), text: `, ${IMPORTED}` }
	const anchor = imports[0] ?? program.body[0]
	return { before: anchor, text: `import { ${IMPORTED} } from "${EFFECT_MODULE}"\n` }
}

/** The branch with each read of the subject replaced by the parameter (`{ k: a.k }` becomes `{ k }`). */
const bodyText = (text, { body, param, occurrences }) => {
	const [start, end] = rangeOf(body)
	const edits = occurrences.map(({ node, owner }) => {
		const collapses =
			owner?.type === "Property" &&
			owner.value === node &&
			!owner.computed &&
			!owner.shorthand &&
			owner.key.type === "Identifier" &&
			owner.key.name === param
		return rangeOf(collapses ? owner : node)
	})
	const rewritten = edits
		.toSorted((a, b) => b[0] - a[0])
		.reduce(
			(out, [from, to]) => out.slice(0, from - start) + param + out.slice(to - start),
			text.slice(start, end),
		)
	const needsParens = body.type === "ObjectExpression" || body.type === "SequenceExpression"
	return needsParens ? `(${rewritten})` : rewritten
}

/**
 * `allowanceFor(filename)` is how many of these a file may keep (default none). Over it, every one
 * in the file is reported: the rule cannot tell which are new.
 */
export const noManualUndefinedMap = ({ allowanceFor = () => 0 } = {}) => ({
	meta: {
		type: "suggestion",
		fixable: "code",
		docs: {
			description:
				"Map an optional value with `UndefinedOr.map`, not a hand-written `undefined` check.",
		},
		messages: { manual: MESSAGE, overAllowance: MESSAGE + OVER_ALLOWANCE },
	},
	create(context) {
		const source = context.sourceCode
		const found = []
		const collect = (node) => {
			const rewrite = rewriteOf(node)
			if (rewrite !== undefined) found.push({ node, rewrite })
		}
		return {
			ConditionalExpression: collect,
			LogicalExpression: collect,
			"Program:exit"(program) {
				const allowed = allowanceFor(context.filename)
				if (found.length <= allowed) return
				const comments = source.getAllComments().map(rangeOf)
				const adding = importEdit(program)
				for (const [index, { node, rewrite }] of found.entries()) {
					const target = node.parent?.type === "ParenthesizedExpression" ? node.parent : node
					const [from, to] = rangeOf(target)
					const [keptFrom, keptTo] = rangeOf(rewrite.body)
					// A comment outside the branch would be dropped by the rewrite: report it, fix by hand.
					const losesComment = comments.some(
						([start, end]) => start >= from && end <= to && (start < keptFrom || end > keptTo),
					)
					const subject = source.getText(rewrite.subject)
					const replacement = `${IMPORTED}.map(${subject}, (${rewrite.param}) => ${bodyText(source.text, rewrite)})`
					context.report({
						node,
						messageId: allowed === 0 ? "manual" : "overAllowance",
						data: { subject, param: rewrite.param, allowed, count: found.length },
						fix: losesComment
							? undefined
							: (fixer) => [
									fixer.replaceTextRange([from, to], replacement),
									...(index !== 0 || adding === undefined
										? []
										: [
												adding.after === undefined
													? fixer.insertTextBefore(adding.before, adding.text)
													: fixer.insertTextAfter(adding.after, adding.text),
											]),
								],
					})
				}
			},
		}
	},
})
