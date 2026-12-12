/**
 * `no-manual-undefined-map`: an `undefined` check that maps an optional value by hand.
 *
 *   ...(x === undefined ? undefined : { k: x })
 *   ...(x !== undefined && { k: x })
 *     ->  ...Option.match(Option.fromUndefinedOr(x), { onNone: () => undefined, onSome: (x) => ({ k: x }) })
 *   x === undefined ? undefined : f(x)
 *     ->  Option.getOrUndefined(Option.map(Option.fromUndefinedOr(x), f))
 *
 * Reports only what it can rewrite. Left alone: a branch that never reads the value (a condition,
 * not a map), one that awaits or yields, one that reads other parts of the checked object (the
 * check may narrow it), one that calls the checked member as a method or writes to it, and
 * `null` checks.
 *
 * Exported as a factory so a host repo can grant per-file allowances while it converts old code.
 */

const FUNCTIONS = new Set(["FunctionExpression", "FunctionDeclaration", "ArrowFunctionExpression"])
// Code that runs later or with its own `this`: a function body, a class field, a static block.
const DEFERS = new Set([...FUNCTIONS, "PropertyDefinition", "AccessorProperty", "StaticBlock"])
const TRANSPARENT = new Set(["ParenthesizedExpression", "ChainExpression", "TSNonNullExpression"])
// Wrappers that change a value's type or grouping, never what it is called on or assigned to.
const WRAPPERS = new Set([
	...TRANSPARENT,
	"TSAsExpression",
	"TSSatisfiesExpression",
	"TSTypeAssertion",
	"TSInstantiationExpression",
])
const TYPE_KEYS = new Set(["typeAnnotation", "typeArguments", "typeParameters", "returnType"])
const KEYED = new Set(["Property", "MethodDefinition", "PropertyDefinition", "AccessorProperty"])
const PATTERNS = new Set(["ArrayPattern", "RestElement", "AssignmentPattern"])
const LOOPS = new Set(["ForOfStatement", "ForInStatement"])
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

/**
 * `x`, `a.b.c`, `a?.b`, `this.a`, `row[0]`: something read twice means the same thing twice.
 * `row[i]` is not one: `i` may be another binding, or have moved, by the second read.
 */
const isReferenceChain = (node) => {
	const inner = bare(node)
	if (inner.type === "Identifier") return inner.name !== "undefined"
	if (inner.type !== "MemberExpression") return false
	const object = bare(inner.object)
	if (object.type !== "ThisExpression" && !isReferenceChain(object)) return false
	return !inner.computed || unparen(inner.property).type === "Literal"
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

/** The variable a chain starts from; `this` for `this.a`. */
const rootName = (node) => {
	const inner = bare(node)
	if (inner.type === "Identifier") return inner.name
	if (inner.type === "ThisExpression") return "this"
	return inner.type === "MemberExpression" ? rootName(inner.object) : undefined
}

/** Child nodes with how to read them: a type position, a binding, or code that runs. */
const childrenOf = (node) => {
	const skipKey = KEYED.has(node.type) && !node.computed
	const out = []
	for (const key of Object.keys(node)) {
		if (key === "parent") continue
		if (key === "property" && node.type === "MemberExpression" && !node.computed) continue
		if (key === "key" && (skipKey || node.shorthand === true)) continue
		const value = node[key]
		const binding =
			key === "params" ||
			(key === "id" && node.type === "VariableDeclarator") ||
			(key === "param" && node.type === "CatchClause")
		for (const child of Array.isArray(value) ? value : [value])
			if (isNode(child)) out.push({ child, binding, type: TYPE_KEYS.has(key) })
	}
	return out
}

/** Where the present branch reads the subject, and every other name it mentions or declares. */
const analyse = (body, subject) => {
	const result = {
		occurrences: [],
		names: new Set(),
		bound: new Set(),
		suspends: false,
		deferred: false,
		evals: false,
	}
	const visit = (node, state) => {
		// A component or type of the same name is another thing the parameter must not capture.
		if (state.type || node.type === "JSXIdentifier") {
			if (node.type === "Identifier" || node.type === "JSXIdentifier") result.names.add(node.name)
		} else if (state.binding && node.type === "Identifier") {
			result.names.add(node.name)
			result.bound.add(node.name)
			return
		} else {
			if ((node.type === "AwaitExpression" || node.type === "YieldExpression") && !state.nested)
				result.suspends = true
			if (node.type === "CallExpression") {
				const callee = bare(node.callee)
				if (callee.type === "Identifier" && callee.name === "eval") result.evals = true
			}
			if (sameReference(node, subject)) {
				result.occurrences.push(node)
				if (state.nested) result.deferred = true
				return
			}
			if (node.type === "Identifier" || node.type === "ThisExpression") {
				result.names.add(node.type === "Identifier" ? node.name : "this")
				return
			}
		}
		// A computed key runs where the class is created, not with the field it names.
		const defers = (child) => DEFERS.has(node.type) && !(child === node.key && !FUNCTIONS.has(node.type))
		for (const { child, binding, type } of childrenOf(node))
			visit(child, {
				nested: state.nested || defers(child),
				binding: state.binding || binding,
				type: state.type || type,
			})
	}
	visit(body, { nested: false, binding: false, type: false })
	return result
}

const MESSAGE =
	'`{{subject}}` is mapped by hand behind an `undefined` check. Use `Option` from `effect`: in an object spread, `...Option.match(Option.fromUndefinedOr(value), { onNone: () => undefined, onSome: (value) => ({ key: value }) })` leaves the key out when the value is absent; anywhere else, `Option.getOrUndefined(Option.map(Option.fromUndefinedOr(value), f))`. {{how}} A value that starts as an `Option` (a CLI flag, a decoded field) stays one: type the parameter that receives it `Option.Option<T>` and pass it through, instead of unwrapping it with `getOrUndefined` and wrapping it again. Do not swap in a truthiness check (`value && { ... }`), which also drops `""` and `0`, or a file-local helper.'

const FIXED = "`oxlint --fix` rewrites it."

// Said when no fix is attached, so the message never promises one.
const byHand = (reason) => `Rewrite this one by hand: ${reason}, so \`oxlint --fix\` leaves it.`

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
const needsTheOriginal = (node, body, isIdentifier) => {
	let child = node
	while (child !== body && WRAPPERS.has(child.parent.type)) {
		child = child.parent
		// `E.A as const` holds for an enum member, never for a parameter.
		if (child.type === "TSAsExpression" && child.typeAnnotation?.typeName?.name === "const") return true
	}
	if (child === body) return false
	const owner = child.parent
	if (owner.type === "AssignmentExpression" || LOOPS.has(owner.type)) return owner.left === child
	if (owner.type === "UpdateExpression" || PATTERNS.has(owner.type)) return true
	if (owner.type === "UnaryExpression") return owner.operator === "delete"
	if (owner.type === "Property" && owner.parent.type === "ObjectPattern") return true
	if (isIdentifier) return false
	return (
		(owner.type === "CallExpression" && owner.callee === child) ||
		(owner.type === "TaggedTemplateExpression" && owner.tag === child)
	)
}

/** The variable declared in this program that `name` means at `node`, if any. */
const declaredAt = (source, node, name) => {
	for (let scope = source.getScope(node); scope != null; scope = scope.upper) {
		const variable = scope.variables.find((candidate) => candidate.name === name)
		if (variable !== undefined) return variable.defs.length > 0 ? variable : undefined
	}
	return undefined
}

/**
 * Whether the variable `name` means at `node` keeps the value it was declared with: no later
 * assignment, not an import (its module may assign it), not a `var` a loop declares again.
 */
const neverReassigned = (source, node, name) => {
	const variable = declaredAt(source, node, name)
	if (variable === undefined) return false
	return (
		variable.defs.every(
			(definition) => definition.type !== "ImportBinding" && definition.parent?.kind !== "var",
		) && variable.references.every((reference) => !reference.isWrite() || reference.init === true)
	)
}

/** What the rule can rewrite, and nothing else: the README lists each exclusion. */
const rewriteOf = (node, source) => {
	const candidate = candidateOf(node)
	if (candidate === undefined || candidate.absent !== "undefined") return undefined
	const { subject, body } = candidate
	// A parameter or variable named `undefined` is not the absent value.
	if (declaredAt(source, node, "undefined") !== undefined) return undefined
	const found = analyse(body, subject)
	// A direct `eval` reads the names around it, which a callback and its parameter would change.
	if (found.evals) return undefined
	// Reads nothing (a condition, not a map), returns the value as is, or cannot move into a callback.
	if (found.occurrences.length === 0 || found.suspends || sameReference(body, subject)) return undefined
	const root = rootName(subject)
	const isIdentifier = bare(subject).type === "Identifier"
	// The branch declares the name again, or reads other parts of the checked object: the check may
	// be narrowing that object, and a callback would lose it.
	if (root === undefined || found.bound.has(root) || (!isIdentifier && found.names.has(root)))
		return undefined
	// A member read inside a nested function happens later, or with another `this`: the callback
	// would freeze the value from the check.
	if (found.deferred && !isIdentifier) return undefined
	// A variable assigned again may change while the branch runs; the parameter would not.
	if (isIdentifier && !neverReassigned(source, node, root)) return undefined
	if (found.occurrences.some((occurrence) => needsTheOriginal(occurrence, body, isIdentifier)))
		return undefined
	const param = parameterName(subject, found.names)
	if (param === undefined) return undefined
	return { subject, body, param, occurrences: found.occurrences }
}

const EFFECT_MODULE = "effect"
const IMPORTED = "Option"
// Globals whose static functions do not read `this`, so they can be passed as they are.
const PLAIN_GLOBALS = new Set(["Math", "Number", "String", "Boolean", "JSON", "Object", "Array", "Date"])
const MODULE_SYNTAX = new Set([
	"ImportDeclaration",
	"ExportNamedDeclaration",
	"ExportDefaultDeclaration",
	"ExportAllDeclaration",
])
// Zero width: an empty file has no first character to cover.
const FILE_START = { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } }
const FUNCTION_METHODS = new Set(["bind", "call", "apply"])
// Bindings that hold their value before any code in their scope runs.
const HOISTED = new Set(["ImportBinding", "FunctionName", "Parameter"])
// The bare name as anything but a use of the module (a declaration, a destructured binding): not
// `Schema.Option`, and not `Option.map` left behind by a fix whose import was dropped.
const MENTIONS_IMPORTED = new RegExp(String.raw`(?<![.\w$])${IMPORTED}\b(?!\s*\.)`)
// Comments that must stay first in a file.
const PRAGMA = /^[/*!\s]*(?:@ts-(?:no)?check|<reference)|@jsx|@(?:jest|vitest)-environment/
// A trailing comment that speaks about the line after it.
const TARGETS_NEXT_LINE = /@ts-(?:expect-error|ignore)|-disable-next-line/

const isEffectBinding = (declaration, specifier) => {
	if (declaration.importKind === "type" || specifier.importKind === "type") return false
	if (specifier.type === "ImportNamespaceSpecifier")
		return declaration.source.value === `${EFFECT_MODULE}/${IMPORTED}`
	return (
		specifier.type === "ImportSpecifier" &&
		declaration.source.value === EFFECT_MODULE &&
		specifier.imported.name === IMPORTED
	)
}

/**
 * How to bring `Option` into scope: `present`, an insertion, or `conflict` when the name is
 * already something else here (a type-only import, another module's export, a local declaration).
 */
const importEdit = (program, text, comments) => {
	const imports = program.body.filter((statement) => statement.type === "ImportDeclaration")
	const bodyStart = program.body.length > 0 ? rangeOf(program.body[0])[0] : text.length
	const bindings = imports.flatMap((declaration) =>
		declaration.specifiers
			.filter((specifier) => specifier.local.name === IMPORTED)
			.map((specifier) => isEffectBinding(declaration, specifier)),
	)
	if (bindings.length > 0) return bindings.every(Boolean) ? "present" : "conflict"
	// Prose may say the name; only code can bind it.
	const pieces = []
	let at = 0
	for (const [start, end] of comments.map(rangeOf).sort((a, b) => a[0] - b[0])) {
		pieces.push(text.slice(at, start), " ".repeat(end - start))
		at = end
	}
	const code = pieces.join("") + text.slice(at)
	if (MENTIONS_IMPORTED.test(code)) return "conflict"
	const named = imports.find(
		(node) =>
			node.source.value === EFFECT_MODULE &&
			node.importKind !== "type" &&
			node.specifiers.length > 0 &&
			node.specifiers.every((specifier) => specifier.type === "ImportSpecifier"),
	)
	if (named !== undefined) return { at: rangeOf(named.specifiers.at(-1))[1], text: `, ${IMPORTED}` }
	const line = `import { ${IMPORTED} } from "${EFFECT_MODULE}"`
	const eol = text.includes("\r\n") ? "\r\n" : "\n"
	const endOfLine = (offset) => (text.includes("\n", offset) ? text.indexOf("\n", offset) : text.length)
	// On its own line after the imports, any directive and any pragma: a comment keeps its target.
	const pragmas = comments.filter(
		(comment) => rangeOf(comment)[0] < bodyStart && PRAGMA.test(comment.value),
	)
	const last =
		imports.at(-1) ??
		program.body.findLast((statement) => typeof statement.directive === "string") ??
		pragmas.at(-1)
	if (last !== undefined) {
		const end = rangeOf(last)[1]
		const rest = text.slice(end, endOfLine(end)).trimEnd()
		if (TARGETS_NEXT_LINE.test(rest)) return "conflict"
		// After a `//` comment on that line; before anything else there, which may run on for lines.
		return /^\s*(?:\/\/.*)?$/.test(rest)
			? { at: end + rest.length, text: `${eol}${line}` }
			: { at: end, text: `${eol}${line}${eol}` }
	}
	const afterHashbang = text.startsWith("#!") ? text.indexOf("\n") + 1 : 0
	return { at: afterHashbang, text: `${line}${eol}` }
}

/** The ranges the parameter replaces: each read of the subject, or all of `k: a.k` when it becomes `k`. */
const editsOf = ({ param, occurrences }) =>
	occurrences.map((node) => {
		const owner = node.parent
		const collapses =
			owner.type === "Property" &&
			owner.value === node &&
			!owner.computed &&
			!owner.shorthand &&
			owner.key.type === "Identifier" &&
			owner.key.name === param &&
			param !== "__proto__"
		return rangeOf(collapses ? owner : node)
	})

/**
 * Whether reading `name` at `node` cannot throw: no `const`, `let` or class declared further down
 * or in a `case`, and no function declaration around the site, which can be called before the
 * lines above it run.
 */
const readableAt = (source, node, name) => {
	const variable = declaredAt(source, node, name)
	if (variable === undefined) return true
	if (variable.defs.every((definition) => HOISTED.has(definition.type))) return true
	const [start] = rangeOf(node)
	if (variable.defs.some((definition) => rangeOf(definition.node)[1] > start)) return false
	// Declared straight in a `case`: another case reaches the site without running it.
	const inCase = ({ node: declared }) =>
		declared.parent?.type === "SwitchCase" || declared.parent?.parent?.type === "SwitchCase"
	if (variable.defs.some(inCase)) return false
	const declaredIn = variable.scope.block
	for (let parent = node.parent; parent != null && parent !== declaredIn; parent = parent.parent)
		if (parent.type === "FunctionDeclaration") return false
	return true
}

/**
 * A module of `effect`, whose functions take no receiver. Nothing says that of another module:
 * a function there may read its own exports through `this`.
 */
const isEffectModule = (variable) =>
	variable.defs.every(
		(definition) =>
			definition.type === "ImportBinding" &&
			((definition.node.type === "ImportNamespaceSpecifier" &&
				definition.parent.source.value.startsWith(`${EFFECT_MODULE}/`)) ||
				(definition.node.type === "ImportSpecifier" &&
					definition.parent.source.value === EFFECT_MODULE &&
					// `String`, `Array`: modules. `pipe`, `flow`: functions, whose members need them.
					/^[A-Z]/.test(definition.node.imported.name))),
	)

/**
 * The function a branch already is: `f` for a branch that is exactly `f(value)`. Only a callee
 * that cannot depend on `this`: a plain name, or a function of an `effect` module or a global.
 */
const calledFunction = (source, node, { body, occurrences }) => {
	// Not through `!`, `as` or `?.` (a chain node): a bare function would drop them.
	const call = unparen(body)
	if (call.type !== "CallExpression" || call.typeArguments != null) return undefined
	if (call.arguments.length !== 1 || occurrences.length !== 1 || call.arguments[0] !== occurrences[0])
		return undefined
	const callee = call.callee
	if (callee.type === "Identifier") return readableAt(source, node, callee.name) ? callee.name : undefined
	if (callee.type !== "MemberExpression" || callee.computed) return undefined
	if (callee.object.type !== "Identifier" || callee.property.type !== "Identifier") return undefined
	// `bind`, `call` and `apply` act on their receiver, whatever it is.
	if (FUNCTION_METHODS.has(callee.property.name)) return undefined
	const owner = declaredAt(source, node, callee.object.name)
	const plain = owner === undefined ? PLAIN_GLOBALS.has(callee.object.name) : isEffectModule(owner)
	return plain ? source.getText(callee) : undefined
}

const bodyText = (text, { body, param }, edits) => {
	const [start, end] = rangeOf(body)
	const rewritten = edits
		.toSorted((a, b) => b[0] - a[0])
		.reduce(
			(out, [from, to]) => out.slice(0, from - start) + param + out.slice(to - start),
			text.slice(start, end),
		)
	// `=> { ... }` would be a block and `=> a, b` two arguments.
	const needsParens = rewritten.startsWith("{") || body.type === "SequenceExpression"
	return needsParens ? `(${rewritten})` : rewritten
}

const DIRECTIVE = /^\s*oxlint-(disable-next-line|disable-line|disable|enable)(?=\s|$)([^]*)$/

/**
 * The spans of source where oxlint drops this rule's reports, built the way oxlint builds them:
 * the full `plugin/rule` id, and a region for all rules kept apart from a region for one rule.
 */
const disabledSpans = (source, id) => {
	const text = source.text
	const spans = []
	const open = { all: undefined, rule: undefined }
	for (const comment of source.getAllComments()) {
		const match = DIRECTIVE.exec(comment.value)
		if (match === null) continue
		const names = match[2]
			.split("--")[0]
			.split(/[\s,]+/)
			.filter((name) => name !== "")
		const scope = names.length === 0 ? "all" : names.includes(id) ? "rule" : undefined
		if (scope === undefined) continue
		const [start, end] = rangeOf(comment)
		if (match[1] === "disable") open[scope] ??= end
		if (match[1] === "enable" && open[scope] !== undefined) {
			spans.push([open[scope], start])
			open[scope] = undefined
		}
		if (match[1] === "disable-line") spans.push([text.lastIndexOf("\n", start - 1) + 1, start, "line"])
		if (match[1] === "disable-next-line") {
			const lineEnd = text.indexOf("\n", end)
			const nextEnd = lineEnd === -1 ? -1 : text.indexOf("\n", lineEnd + 1)
			spans.push([end, nextEnd === -1 ? text.length : nextEnd, "line"])
		}
	}
	return [
		...spans,
		...[open.all, open.rule].flatMap((from) => (from === undefined ? [] : [[from, text.length]])),
	]
}

/** A region covers any node that touches it; a `-line` comment only a node that starts in its line. */
const isSuppressed = (node, spans) => {
	const [start, end] = rangeOf(node)
	return spans.some(([from, to, kind]) =>
		kind === "line" ? from <= start && start < to : from < end && to > start,
	)
}

const STALE_ALLOWANCE =
	"This file is listed with {{allowed}} hand-written `undefined` maps and now has {{count}}. Lower its allowance to match, so the ones removed cannot come back.{{hint}}"

/**
 * `allowanceFor(filename)` is how many of these a file may keep (default none), or `[least, most]`
 * while other branches still change the count. Over it, every one in the file is reported: the
 * rule cannot tell which are new. Under it, the file is reported once, so an allowance only
 * shrinks; `staleHint` says how to lower it. Sites under a disable comment are not counted.
 */
export const noManualUndefinedMap = ({ allowanceFor = () => 0, staleHint = "" } = {}) => ({
	meta: {
		type: "suggestion",
		fixable: "code",
		docs: {
			description: "Map an optional value through `Option`, not a hand-written `undefined` check.",
		},
		messages: {
			manual: MESSAGE,
			overAllowance: MESSAGE + OVER_ALLOWANCE,
			staleAllowance: STALE_ALLOWANCE,
		},
	},
	create(context) {
		const source = context.sourceCode
		const found = []
		const collect = (node) => {
			const rewrite = rewriteOf(node, source)
			if (rewrite !== undefined) found.push({ node, rewrite })
		}
		return {
			ConditionalExpression: collect,
			LogicalExpression: collect,
			"Program:exit"(program) {
				const [least, allowed = least] = [allowanceFor(context.filename)].flat()
				if (found.length === 0 && least === 0) return
				const disabled = disabledSpans(source, context.id)
				const describe = ({ rewrite }) => ({
					subject: source.getText(rewrite.subject),
					param: rewrite.param,
				})
				// Reported so the directive counts as used; oxlint drops the report.
				const suppressed = found.filter(({ node }) => isSuppressed(node, disabled))
				for (const site of suppressed)
					context.report({
						node: site.node,
						messageId: "manual",
						data: { ...describe(site), how: FIXED },
					})
				const active = found.filter((site) => !suppressed.includes(site))
				if (active.length < least) {
					const hint = staleHint === "" ? "" : ` ${staleHint}`
					const data = { allowed: least, count: active.length, hint }
					// On code no disable comment covers: a region would drop a report on the program.
					const anchor =
						active[0]?.node ??
						program.body.find((statement) => !isSuppressed(statement, disabled))
					// With every statement disabled, the start of the file: no directive reaches back to it.
					const where = anchor === undefined ? { loc: FILE_START } : { node: anchor }
					context.report({ ...where, messageId: "staleAllowance", data })
				}
				if (active.length <= allowed) return
				const comments = source.getAllComments().map(rangeOf)
				// A CommonJS file has no import to add to. A file with no module syntax may be one, or a
				// script whose top-level names other files read: an import would make it a module.
				const script =
					/\.c[jt]s$/.test(context.filename) ||
					(!/\.m[jt]s$/.test(context.filename) &&
						!program.body.some((statement) => MODULE_SYNTAX.has(statement.type)))
				const adding = script ? "conflict" : importEdit(program, source.text, source.getAllComments())
				for (const site of active) {
					const { node, rewrite } = site
					const target = node.parent?.type === "ParenthesizedExpression" ? node.parent : node
					const [from, to] = rangeOf(target)
					const [keptFrom, keptTo] = rangeOf(rewrite.body)
					const edits = editsOf(rewrite)
					// A comment outside the branch, or inside a read, would be dropped: fix it by hand.
					const losesComment = comments.some(
						([start, end]) =>
							start >= from &&
							end <= to &&
							(start < keptFrom ||
								end > keptTo ||
								edits.some(([editFrom, editTo]) => start >= editFrom && end <= editTo)),
					)
					// A parameter or local of that name would be called in place of the import.
					const shadowed = declaredAt(source, node, IMPORTED)?.defs.some(
						(definition) => definition.type !== "ImportBinding",
					)
					const fixable = adding !== "conflict" && !losesComment && shadowed !== true
					// Every fix carries the import, so no site is rewritten without it: the fixes
					// overlap, oxlint applies one, and the next pass finds the import in place.
					const carriesImport = fixable && adding !== "present"
					const how = fixable
						? FIXED
						: byHand(
								losesComment
									? "a comment would be lost"
									: shadowed === true
										? "`Option` names something else in this scope"
										: "`Option` cannot be imported from `effect` in this file",
							)
					const data = { ...describe(site), allowed, count: active.length, how }
					const commented = comments.some(([start, end]) => start >= keptFrom && end <= keptTo)
					const callback =
						(commented ? undefined : calledFunction(source, node, rewrite)) ??
						`(${rewrite.param}) => ${bodyText(source.text, rewrite, edits)}`
					const present = `${IMPORTED}.fromUndefinedOr(${data.subject})`
					// A spread takes the object or nothing; a value is mapped and unwrapped.
					const replacement = isObjectSpreadArgument(node)
						? `${IMPORTED}.match(${present}, { onNone: () => undefined, onSome: ${callback} })`
						: `${IMPORTED}.getOrUndefined(${IMPORTED}.map(${present}, ${callback}))`
					context.report({
						node,
						messageId: allowed === 0 ? "manual" : "overAllowance",
						data,
						...(fixable && {
							fix: (fixer) => [
								fixer.replaceTextRange([from, to], replacement),
								...(carriesImport
									? [fixer.insertTextAfterRange([adding.at, adding.at], adding.text)]
									: []),
							],
						}),
					})
				}
			},
		}
	},
})
