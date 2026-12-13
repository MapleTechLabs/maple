/**
 * Local oxlint JS plugin for repo-specific rules oxlint has no precise built-in for.
 *
 * Wired up in `.oxlintrc.json` via `jsPlugins`.
 *
 * `no-ordie-compiled-query` guards the seam this repo settled on for compiled
 * queries: `CH.compile` reports in the Effect channel, and the executor is the
 * one place that decides a compile failure is a defect. Killing it at the call
 * site instead is both noise and, where a request value reaches a param, a 500
 * where the route owed a 400.
 *
 * `no-try-catch` is the syntax half of the repo's Effect-errors convention: oxlint
 * has no `no-restricted-syntax`, so banning a statement kind takes a plugin rule.
 *
 * `no-effect-die` is the other half of that convention: the try/catch ban keeps
 * failures out of exceptions, and this keeps them out of defects. Every one of
 * the 26 production sites at the time it landed was a legitimate defect, so it
 * cleans nothing up; it exists so the next one has to argue for itself.
 *
 * `no-raw-tool-layer` guards the tool-span seam: a handler map registered
 * straight through `toolkit.toLayer` produces `execute_tool` spans with no
 * arguments and no result, which is invisible until someone reads a session.
 *
 * `no-record-string-any` exists as its own rule (rather than leaning on
 * `typescript/no-explicit-any`, which flags the inner `any` anyway) so the worst
 * offender (an open key set whose values are also unchecked) can sit at `error`
 * while the broader `any` backlog is still being worked down.
 *
 * @see https://oxc.rs/docs/guide/usage/linter/js-plugins.html
 */

const MESSAGE =
	"Do not use `Record<string, any>` — an open key set whose values are unchecked too. If you genuinely cannot name the shape, `Record<string, unknown>` at least forces you to narrow before use; better still, model it (an interface, a Schema.Struct) or use a typed `ReadonlyRecord`/`Map`."

const NO_REACT_USE_EFFECT_MESSAGE =
	"Do not call React.useEffect directly. Derive values during render, act in event handlers, use a data-fetching library, or use useMountEffect for mount-scoped external synchronization."

/** `{ [key: string]: any }` written as an index signature: same shape, same problem. */
const isStringToAnyIndexSignature = (node) =>
	node.members?.length === 1 &&
	node.members[0].type === "TSIndexSignature" &&
	node.members[0].parameters?.length === 1 &&
	node.members[0].parameters[0].typeAnnotation?.typeAnnotation?.type === "TSStringKeyword" &&
	node.members[0].typeAnnotation?.typeAnnotation?.type === "TSAnyKeyword"

const noRecordStringAny = {
	meta: {
		type: "problem",
		docs: {
			description: "Disallow `Record<string, any>` and its index-signature equivalent.",
		},
		messages: { noRecordStringAny: MESSAGE },
	},
	create(context) {
		// `<Output extends Record<string, any>>` is the builder-DSL idiom for "any object
		// shape"; `unknown` does not work in a constraint position. Parents are visited
		// before their children, so recording the constraint node here is enough.
		const constraints = new Set()
		const report = (node) => {
			if (constraints.has(node)) return
			context.report({ node, messageId: "noRecordStringAny" })
		}
		return {
			TSTypeParameter(node) {
				if (node.constraint) constraints.add(node.constraint)
			},
			TSTypeReference(node) {
				if (node.typeName?.type !== "Identifier" || node.typeName.name !== "Record") return
				const params = node.typeArguments?.params
				if (params?.length !== 2) return
				if (params[0].type !== "TSStringKeyword" || params[1].type !== "TSAnyKeyword") return
				report(node)
			},
			TSTypeLiteral(node) {
				if (!isStringToAnyIndexSignature(node)) return
				report(node)
			},
		}
	},
}

const importedName = (specifier) => {
	if (specifier.imported?.type === "Identifier") return specifier.imported.name
	return specifier.imported?.value
}

const memberName = (member) => {
	if (!member.computed && member.property.type === "Identifier") return member.property.name
	if (member.computed && member.property.type === "Literal") return member.property.value
	return undefined
}

const noReactUseEffect = {
	meta: {
		type: "suggestion",
		docs: {
			description:
				"Disallow direct React useEffect imports and calls without flagging namespace imports.",
		},
		messages: { noReactUseEffect: NO_REACT_USE_EFFECT_MESSAGE },
	},
	create(context) {
		// This module is the single implementation behind the repo's sanctioned
		// mount-only escape hatch. Keep the exception with the rule so alternate
		// runners that do not honor root overrides (notably React Doctor) agree.
		const filename = context.filename?.replaceAll("\\", "/")
		if (
			filename === "src/hooks/use-mount-effect.ts" ||
			filename?.endsWith("/src/hooks/use-mount-effect.ts")
		) {
			return {}
		}
		const reactNamespaces = new Set()
		return {
			ImportDeclaration(node) {
				if (node.source.value !== "react" || node.importKind === "type") return
				for (const specifier of node.specifiers) {
					if (specifier.type === "ImportSpecifier") {
						if (specifier.importKind !== "type" && importedName(specifier) === "useEffect") {
							context.report({ node: specifier, messageId: "noReactUseEffect" })
						}
						continue
					}
					reactNamespaces.add(specifier.local.name)
				}
			},
			MemberExpression(node) {
				if (node.object.type !== "Identifier") return
				if (!reactNamespaces.has(node.object.name)) return
				if (memberName(node) !== "useEffect") return
				context.report({ node, messageId: "noReactUseEffect" })
			},
		}
	},
}

const NO_ORDIE_COMPILED_QUERY_MESSAGE =
	"Do not `Effect.orDie` a compile. Hand the unrun Effect to the warehouse — `warehouse.compiledQuery(tenant, CH.compile(q, params), …)` — and let `resolveCompiledQuery` make that call once, at the seam. If a request value can reach a param, constrain it at the HTTP boundary or `Effect.mapError` it into a failure the route returns."

const COMPILE_NAMES = new Set(["compile", "compileUnion", "compileCH", "compileCHUnsafe"])

/** Modules a bare `compile` can only have come from. */
const COMPILE_MODULES = /(effect-clickhouse|query-engine\/ch)$/

/**
 * A call to a compile entry point.
 *
 * `x.compile(…)` matches on the property name, which covers `CH.compile` and a
 * query definition's own `compile` field. A BARE `compile(…)` only matches when
 * it was imported from the builder: `compile` is also the parameter name every
 * `compiledQueryWithCapabilities` double gives its callback, and a double
 * standing in for the seam is the one place running it here is right. (A file
 * that both imports `compile` and shadows the name with a parameter would still
 * be flagged; no such file exists, and the plugin API has no scope analysis.)
 */
const isCompileCall = (node, importedCompiles) => {
	if (node?.type !== "CallExpression") return false
	const callee = node.callee
	if (callee.type === "Identifier") return importedCompiles.has(callee.name)
	if (callee.type !== "MemberExpression" || callee.computed) return false
	return callee.property.type === "Identifier" && COMPILE_NAMES.has(callee.property.name)
}

/** `Effect.orDie` as a value: the callee of `Effect.orDie(x)` and the argument of `.pipe(…)`. */
const isEffectOrDie = (node) =>
	node?.type === "MemberExpression" &&
	!node.computed &&
	node.object.type === "Identifier" &&
	node.object.name === "Effect" &&
	node.property.type === "Identifier" &&
	node.property.name === "orDie"

const noOrDieCompiledQuery = {
	meta: {
		type: "problem",
		docs: {
			description: "Disallow `Effect.orDie` around a ClickHouse-builder compile.",
		},
		messages: { noOrDieCompiledQuery: NO_ORDIE_COMPILED_QUERY_MESSAGE },
	},
	// Deliberately shape-matched rather than type-aware: it fires on the literal
	// `Effect.orDie(CH.compile(…))` and `CH.compile(…).pipe(Effect.orDie)`, which
	// is the form that reappeared 82 times. A wrapper returning a compile Effect
	// under some other name is out of reach here and stays a review question.
	create(context) {
		const importedCompiles = new Set()
		return {
			ImportDeclaration(node) {
				if (!COMPILE_MODULES.test(node.source.value)) return
				for (const specifier of node.specifiers) {
					if (specifier.type !== "ImportSpecifier") continue
					if (COMPILE_NAMES.has(importedName(specifier))) importedCompiles.add(specifier.local.name)
				}
			},
			CallExpression(node) {
				if (isEffectOrDie(node.callee) && isCompileCall(node.arguments[0], importedCompiles)) {
					context.report({ node, messageId: "noOrDieCompiledQuery" })
					return
				}
				if (
					node.callee.type === "MemberExpression" &&
					!node.callee.computed &&
					node.callee.property.type === "Identifier" &&
					node.callee.property.name === "pipe" &&
					isCompileCall(node.callee.object, importedCompiles) &&
					node.arguments.some(isEffectOrDie)
				) {
					context.report({ node, messageId: "noOrDieCompiledQuery" })
				}
			},
		}
	},
}

const CH_ROW_NUMBER_MESSAGE =
	"A ClickHouse row field uses `CH.CHNumber`, not `Schema.Number`: UInt64 and Decimal values arrive quoted, and `Schema.Number` rejects them at decode time."

const isSchemaNumber = (node) =>
	node?.type === "MemberExpression" &&
	!node.computed &&
	node.object.type === "Identifier" &&
	node.object.name === "Schema" &&
	node.property.type === "Identifier" &&
	node.property.name === "Number"

const isSchemaStructCall = (node) =>
	node?.type === "CallExpression" &&
	node.callee.type === "MemberExpression" &&
	!node.callee.computed &&
	node.callee.object.type === "Identifier" &&
	node.callee.object.name === "Schema" &&
	node.callee.property.type === "Identifier" &&
	node.callee.property.name === "Struct"

// Shape-matched: a `Schema.Number` written directly as a field of a `Schema.Struct`. A decode
// target (`Schema.decodeTo(Schema.Number, …)`) or a union member is a different job and passes.
const chRowNumber = {
	meta: {
		type: "problem",
		docs: { description: "Require `CH.CHNumber` for numeric ClickHouse row fields." },
		messages: { chRowNumber: CH_ROW_NUMBER_MESSAGE },
	},
	create(context) {
		return {
			Property(node) {
				if (!isSchemaNumber(node.value)) return
				const object = node.parent
				if (object?.type !== "ObjectExpression" || !isSchemaStructCall(object.parent)) return
				context.report({ node: node.value, messageId: "chRowNumber" })
			},
		}
	},
}

const NO_TRY_CATCH_MESSAGE =
	"Do not use `try`/`catch`. A thrown exception is invisible to the type system, so it escapes the typed error channel, and one `catch` block flattens every failure into a single branch. Use the Effect primitive: `Effect.try`/`Effect.tryPromise` for a throwing call, `Schema.fromJsonString` for JSON, `Schema.decodeUnknown{Effect,Option,Sync}` for decoding, `Effect.catch`/`catchTag`/`catchDefect` to handle a failure, and `Effect.ensuring`/`Effect.addFinalizer` for a `finally`."

const NO_YIELD_IN_LOOP_MESSAGE =
	"Do not `yield*` inside a `for`/`while` loop in Effect code. Use `Effect.forEach(items, f, { discard: true })` for sequential iteration (it stops at the first failure like the loop did, and says so), add `concurrency` when the steps are independent, and `Effect.iterate`/`Effect.loop`/`Effect.whileLoop` or recursion for a stateful loop."

const LOOP_TYPES = new Set([
	"ForStatement",
	"ForOfStatement",
	"ForInStatement",
	"WhileStatement",
	"DoWhileStatement",
])
const FUNCTION_TYPES = new Set(["FunctionExpression", "FunctionDeclaration", "ArrowFunctionExpression"])
const EFFECT_GEN_MEMBERS = new Set(["gen", "fn", "fnUntraced"])

/** `Effect.gen`, `Effect.fn`, `Effect.fnUntraced`, or the call `Effect.fn("name")` returns. */
const isEffectGenCallee = (callee) => {
	const target = callee.type === "CallExpression" ? callee.callee : callee
	return (
		target.type === "MemberExpression" &&
		!target.computed &&
		target.object.type === "Identifier" &&
		target.object.name === "Effect" &&
		target.property.type === "Identifier" &&
		EFFECT_GEN_MEMBERS.has(target.property.name)
	)
}

/**
 * `yield*` in the body of a loop whose nearest enclosing function is a generator handed to
 * `Effect.gen`/`Effect.fn`. A yield in the loop header (`for (const x of yield* xs)`) runs once
 * and is allowed; nested functions start a new scope.
 */
const noYieldInLoop = {
	meta: {
		type: "suggestion",
		docs: {
			description:
				"Disallow `yield*` inside loops in Effect generators; use Effect's iteration combinators.",
		},
		messages: { noYieldInLoop: NO_YIELD_IN_LOOP_MESSAGE },
	},
	create(context) {
		return {
			YieldExpression(node) {
				if (!node.delegate) return
				let child = node
				let inLoopBody = false
				for (let current = node.parent; current; child = current, current = current.parent) {
					if (LOOP_TYPES.has(current.type) && child === current.body) inLoopBody = true
					if (!FUNCTION_TYPES.has(current.type)) continue
					if (!inLoopBody || !current.generator) return
					const call = current.parent
					if (call?.type !== "CallExpression" || !isEffectGenCallee(call.callee)) return
					context.report({ node, messageId: "noYieldInLoop" })
					return
				}
			},
		}
	},
}

const NO_THROW_IN_EFFECT_MESSAGE =
	"Do not `throw` in Effect code. A throw inside `Effect.gen` or an `Effect.sync`/`map`/`flatMap` callback becomes a defect: untyped, unhandleable, and invisible in the signature. Return `yield* new MyError(...)` (or `Effect.fail`) with a namespaced `Schema.TaggedError`. Wrapping a throwing API is what `Effect.try({ try, catch })` is for, and a throw inside its `try` is allowed."

const EFFECT_MODULES = new Set(["Effect", "Layer", "Stream", "Schedule", "STM"])
const TRY_MEMBERS = new Set(["try", "tryPromise"])

/** `<Module>.<member>` where Module is an Effect data type namespace. */
const effectMember = (callee) =>
	callee?.type === "MemberExpression" &&
	!callee.computed &&
	callee.object.type === "Identifier" &&
	EFFECT_MODULES.has(callee.object.name) &&
	callee.property.type === "Identifier"
		? callee.property.name
		: undefined

/**
 * The function a `throw` belongs to is Effect code when it is a generator handed to
 * `Effect.gen`/`Effect.fn`/`Effect.fnUntraced` (or the call `Effect.fn("name")` returns), or a
 * callback passed straight to an Effect-namespace function. `Effect.try`/`tryPromise` are exempt:
 * their `catch` turns the throw into a typed failure.
 */
const isEffectCode = (fn) => {
	const parent = fn.parent
	if (parent?.type === "CallExpression" && parent.arguments.includes(fn)) {
		const callee = parent.callee
		if (fn.generator) {
			const target = callee.type === "CallExpression" ? callee.callee : callee
			const member = effectMember(target)
			return member === "gen" || member === "fn" || member === "fnUntraced"
		}
		const member = effectMember(callee)
		return member !== undefined && !TRY_MEMBERS.has(member)
	}
	// `Effect.sync({ ... })`-style option objects: `{ try, catch }` stays exempt, other keys do not.
	if (parent?.type === "Property" && parent.value === fn && parent.parent?.type === "ObjectExpression") {
		const call = parent.parent.parent
		if (call?.type !== "CallExpression" || !call.arguments.includes(parent.parent)) return false
		const member = effectMember(call.callee)
		return member !== undefined && !TRY_MEMBERS.has(member) && !fn.generator
	}
	return false
}

const FUNCTION_TYPES_FOR_THROW = new Set([
	"FunctionExpression",
	"FunctionDeclaration",
	"ArrowFunctionExpression",
])

const noThrowInEffect = {
	meta: {
		type: "problem",
		docs: { description: "Disallow `throw` inside Effect generators and Effect callbacks." },
		messages: { noThrowInEffect: NO_THROW_IN_EFFECT_MESSAGE },
	},
	create(context) {
		return {
			ThrowStatement(node) {
				for (let current = node.parent; current; current = current.parent) {
					if (!FUNCTION_TYPES_FOR_THROW.has(current.type)) continue
					if (isEffectCode(current)) context.report({ node, messageId: "noThrowInEffect" })
					return
				}
			},
		}
	},
}

const noTryCatch = {
	meta: {
		type: "problem",
		docs: {
			description: "Disallow `try`/`catch`/`finally` in favour of Effect's typed error channel.",
		},
		messages: { noTryCatch: NO_TRY_CATCH_MESSAGE },
	},
	create(context) {
		return {
			TryStatement(node) {
				context.report({ node, messageId: "noTryCatch" })
			},
		}
	},
}

const NO_EFFECT_DIE_MESSAGE =
	"Do not `Effect.die`. Killing a typed failure discards the distinction the tagged-error convention exists to preserve, and the caller loses the branch it could have handled. Keep it in the error channel — `Effect.mapError` into a failure the contract declares, or narrow the producer's channel so the impossible case is not in it. If the value genuinely is a defect (a boot-time config error, a platform binding the deploy omitted, a broken internal invariant), say so with `// oxlint-disable-next-line maple/no-effect-die` and a reason, and raise a namespaced `Schema.TaggedError` rather than a bare `Error`."

/**
 * `Effect.die` in any position.
 *
 * Reported on the member expression rather than the call, so the value form
 * (`Effect.catch(Effect.die)`) is caught alongside `Effect.die(x)`; a call's
 * callee IS that member expression, so each occurrence is still reported once.
 *
 * A bare `die(…)` from `import { die } from "effect/Effect"` is out of scope:
 * the plugin API has no scope analysis, and `die` is also the name test
 * harnesses give their own not-implemented stub.
 */
const noEffectDie = {
	meta: {
		type: "problem",
		docs: {
			description: "Disallow `Effect.die`, which converts a typed failure into a defect.",
		},
		messages: { noEffectDie: NO_EFFECT_DIE_MESSAGE },
	},
	create(context) {
		return {
			MemberExpression(node) {
				if (node.computed) return
				if (node.object.type !== "Identifier" || node.object.name !== "Effect") return
				if (node.property.type !== "Identifier" || node.property.name !== "die") return
				context.report({ node, messageId: "noEffectDie" })
			},
		}
	},
}

const NO_EFFECT_OR_DIE_MESSAGE =
	"Do not `orDie`. It is `Effect.die` for a whole error channel: every typed failure becomes a defect the caller cannot handle. `Effect.mapError` into a failure the contract declares, or narrow the producer's channel. If every failure here really is a defect (boot-time config, plain data that always encodes, a broken invariant), say why with `// oxlint-disable-next-line maple/no-effect-or-die -- <reason>`."

const OR_DIE_OBJECTS = new Set(["Effect", "Layer", "Stream"])
const OR_DIE_MEMBERS = new Set(["orDie", "orDieWith"])

/**
 * `Effect.orDie`, `Effect.orDieWith` and their `Layer`/`Stream` twins, call and value form alike:
 * the channel-wide sibling of `no-effect-die`.
 */
const noEffectOrDie = {
	meta: {
		type: "problem",
		docs: { description: "Disallow `orDie`, which converts every typed failure into a defect." },
		messages: { noEffectOrDie: NO_EFFECT_OR_DIE_MESSAGE },
	},
	create(context) {
		return {
			MemberExpression(node) {
				if (node.computed) return
				if (node.object.type !== "Identifier" || !OR_DIE_OBJECTS.has(node.object.name)) return
				if (node.property.type !== "Identifier" || !OR_DIE_MEMBERS.has(node.property.name)) return
				context.report({ node, messageId: "noEffectOrDie" })
			},
		}
	},
}

const NO_RAW_TOOL_LAYER_MESSAGE =
	"Do not register agent tool handlers with `toolkit.toLayer` directly. @yielded/agent's `execute_tool` span is content-free, so a raw registration renders in Agent Sessions as a tool call with no arguments and no result — which is how `submit_diagnosis` shipped for months. Use `toolHandlersWithContent(toolkit, handlers)` from `apps/ai/src/platform/genai-spans.ts`, which returns both the wrapped handler map and its layer."

/**
 * `<toolkit>.toLayer(...)`, which is the Effect AI `Toolkit` registration seam.
 *
 * The name matches on its own, so `.oxlintrc.json` turns the rule on only in apps/ai,
 * where the toolkits live (Effect UI's Query and Command services also have a `toLayer`).
 * `genai-spans.ts` owns the one permitted call and disables the rule on that line.
 */
const noRawToolLayer = {
	meta: {
		type: "problem",
		docs: {
			description: "Disallow registering tool handlers without their gen-AI span content.",
		},
		messages: { noRawToolLayer: NO_RAW_TOOL_LAYER_MESSAGE },
	},
	create(context) {
		return {
			MemberExpression(node) {
				if (node.computed) return
				if (node.property.type !== "Identifier" || node.property.name !== "toLayer") return
				context.report({ node, messageId: "noRawToolLayer" })
			},
		}
	},
}

const NO_DATE_PARSE_MESSAGE =
	"Do not use `Date.parse`. A timestamp without a zone (`2026-10-07 10:00:00`, `2026-10-07T10:00:00`) is read in the HOST's timezone: right in production Workers by luck, hours off on a developer machine, silently. Warehouse strings: `parseWarehouseDateTime` from `@maple/query-engine`. Anything else (API responses, headers, requests): `timestampMs` from `@maple/backend/platform/time`, or decode to a `DateTime.Utc` with `Schema.DateTimeUtcFromString` / `DateTime.make`."

/**
 * `Date.parse` in any position, the call and the value form alike. The two helpers the
 * message names read a zone-less string as UTC on every host; this keeps new code on them.
 */
const noDateParse = {
	meta: {
		type: "problem",
		docs: {
			description: "Disallow `Date.parse`, which reads zone-less timestamps in the host timezone.",
		},
		messages: { noDateParse: NO_DATE_PARSE_MESSAGE },
	},
	create(context) {
		return {
			MemberExpression(node) {
				if (node.computed) return
				if (node.object.type !== "Identifier" || node.object.name !== "Date") return
				if (node.property.type !== "Identifier" || node.property.name !== "parse") return
				context.report({ node, messageId: "noDateParse" })
			},
		}
	},
}

// Oxlint's JS plugins have syntax but no type information. A template literal
// makes a string join unambiguous when both operands are variables.
const arithmeticOperators = new Set(["+", "-", "*", "/", "%", "+=", "-=", "*=", "/=", "%="])
const isStringLiteral = (node) =>
	node.type === "TemplateLiteral" || (node.type === "Literal" && typeof node.value === "string")

const noNativeArithmetic = {
	meta: {
		type: "suggestion",
		docs: { description: "Use Effect numeric helpers for arithmetic in the Effect SDK." },
		messages: {
			arithmetic:
				"Use Number or BigInt from effect for '{{operator}}'. For string joins, use a template literal.",
		},
	},
	create(context) {
		const report = (node) =>
			context.report({ node, messageId: "arithmetic", data: { operator: node.operator } })
		const check = (node) => {
			if (!arithmeticOperators.has(node.operator)) return
			if (node.operator === "+" && isStringLiteral(node.left)) return
			if ((node.operator === "+" || node.operator === "+=") && isStringLiteral(node.right)) return
			report(node)
		}
		return { BinaryExpression: check, AssignmentExpression: check, UpdateExpression: report }
	},
}

const DIALOG_BODY_PADDING_MESSAGE =
	"This dialog body sits flush against the popup edge. `DialogContent` has no padding of its own: wrap the body in `<DialogPanel>` or give its outermost element horizontal padding (`p-*`/`px-*`). `AlertDialog` has no panel, so its bodies always pad themselves."

const HAS_H_PADDING = /\bp-\d|\bpx-\d|\bpx-\[/

const jsxName = (element) => {
	const name = element.openingElement.name
	if (name.type === "JSXIdentifier") return name.name
	if (name.type === "JSXMemberExpression") return name.property.name
	return undefined
}

/** The top-level elements a child renders: itself, a fragment's children, or `{cond && <div/>}`. */
const renderedElements = (node) => {
	if (node.type === "JSXElement") return [node]
	if (node.type === "JSXFragment") return node.children.flatMap(renderedElements)
	if (node.type !== "JSXExpressionContainer") return []
	const stack = [node.expression]
	while (stack.length > 0) {
		const current = stack.shift()
		if (!current || typeof current !== "object") continue
		if (current.type === "JSXElement" || current.type === "JSXFragment") return renderedElements(current)
		for (const key of ["left", "right", "consequent", "alternate", "body", "expression", "argument"]) {
			if (current[key]) stack.push(current[key])
		}
	}
	return []
}

/**
 * Every child between `DialogHeader` and `DialogFooter` must be a `DialogPanel` or pad itself.
 * Replaces a test that regex-scanned every tracked .tsx for the same mistake.
 */
const dialogBodyPadding = {
	meta: {
		type: "problem",
		docs: { description: "Require dialog bodies to use DialogPanel or carry horizontal padding." },
		messages: { dialogBodyPadding: DIALOG_BODY_PADDING_MESSAGE },
	},
	create(context) {
		const check = (children, prefix, panelAllowed) => {
			const meaningful = children.filter(
				(child) => child.type !== "JSXText" || child.value.trim() !== "",
			)
			const header = meaningful.findIndex(
				(child) => child.type === "JSXElement" && jsxName(child) === `${prefix}Header`,
			)
			if (header === -1) return
			const footer = meaningful.findIndex(
				(child, index) =>
					index > header && child.type === "JSXElement" && jsxName(child) === `${prefix}Footer`,
			)
			if (footer === -1 || footer === header + 1) return
			for (const body of meaningful.slice(header + 1, footer).flatMap(renderedElements)) {
				if (panelAllowed && jsxName(body) === "DialogPanel") continue
				const className = body.openingElement.attributes.find(
					(attribute) => attribute.type === "JSXAttribute" && attribute.name.name === "className",
				)
				if (className?.value && HAS_H_PADDING.test(context.sourceCode.getText(className.value)))
					continue
				context.report({ node: body.openingElement, messageId: "dialogBodyPadding" })
			}
		}
		return {
			JSXElement(node) {
				check(node.children, "Dialog", true)
				check(node.children, "AlertDialog", false)
			},
			JSXFragment(node) {
				check(node.children, "Dialog", true)
				check(node.children, "AlertDialog", false)
			},
		}
	},
}

const MCP_TRACER_MESSAGE =
	"This tracer can run MCP tools but does not spread `MCP_ANTICIPATED_ERROR_IDENTIFIERS` into its anticipated errors, so expected 4xx tool failures land in error tracking as unexpected Error spans (it shipped that way twice)."

const isMemberCall = (node, object, property) =>
	node.callee.type === "MemberExpression" &&
	node.callee.object.type === "Identifier" &&
	node.callee.object.name === object &&
	node.callee.property.name === property

/** True when the call's own arguments set `anticipatedErrorIdentifiers` from the MCP list. */
const declaresMcpIdentifiers = (call) => {
	let found = false
	const visit = (node, inProperty) => {
		if (found || !node || typeof node !== "object") return
		if (inProperty && node.type === "Identifier" && node.name === "MCP_ANTICIPATED_ERROR_IDENTIFIERS") {
			found = true
			return
		}
		const entering =
			inProperty ||
			(node.type === "Property" && !node.computed && node.key?.name === "anticipatedErrorIdentifiers")
		for (const key of Object.keys(node)) {
			if (key === "parent") continue
			const child = node[key]
			if (Array.isArray(child)) for (const item of child) visit(item, entering)
			else if (child && typeof child.type === "string") visit(child, entering)
		}
	}
	for (const argument of call.arguments) visit(argument, false)
	return found
}

/**
 * A tracer in a file that builds MCP services must set `anticipatedErrorIdentifiers` from the MCP list.
 * `WorkerTelemetry(...)` always serves the public `/mcp` transport, so it always must.
 */
const mcpTracerAnticipatedErrors = {
	meta: {
		type: "problem",
		docs: {
			description: "Require MCP-capable tracers to declare the MCP anticipated error identifiers.",
		},
		messages: { mcpTracerAnticipatedErrors: MCP_TRACER_MESSAGE },
	},
	create(context) {
		const sdkMakes = []
		const workerTelemetry = []
		let buildsMcp = false
		return {
			ImportDeclaration(node) {
				if (String(node.source.value).includes("mcp-service-graph")) buildsMcp = true
			},
			ImportExpression(node) {
				if (String(node.source.value).includes("mcp-service-graph")) buildsMcp = true
			},
			Identifier(node) {
				if (node.name === "McpServicesLive") buildsMcp = true
			},
			CallExpression(node) {
				if (isMemberCall(node, "MapleCloudflareSDK", "make")) sdkMakes.push(node)
				if (node.callee.type === "Identifier" && node.callee.name === "WorkerTelemetry")
					workerTelemetry.push(node)
			},
			"Program:exit"() {
				const offenders = [...workerTelemetry, ...(buildsMcp ? sdkMakes : [])]
				for (const node of offenders.filter((call) => !declaresMcpIdentifiers(call)))
					context.report({ node, messageId: "mcpTracerAnticipatedErrors" })
			},
		}
	},
}

const NO_THROWING_LIVE_ROW_DECODE_MESSAGE =
	"Do not decode a synced row with a call that throws. Row mappers run inside live-query callbacks, outside any Effect, so one value this build has never seen (a signal type or kind a newer server added) takes the whole page down. Decode the row with `liveRowDecoder` / `liveValueDecoder` from `collections/live-row.ts` (returns `Option` and reports the dropped row), or `Schema.decodeUnknownOption` for a field that degrades to a default."

const THROWING_DECODES = new Set(["decodeUnknownSync", "decodeSync", "decodeUnknownPromise", "decodePromise"])

/**
 * `Schema.decode*Sync` / `Schema.decode*Promise`, and `new <X>Document(...)` (a `Schema.Class`
 * constructor validates and throws), in the Electric row mappers.
 */
const noThrowingLiveRowDecode = {
	meta: {
		type: "problem",
		docs: {
			description: "Disallow throwing decodes in live-row mappers.",
		},
		messages: { noThrowingLiveRowDecode: NO_THROWING_LIVE_ROW_DECODE_MESSAGE },
	},
	create(context) {
		return {
			MemberExpression(node) {
				if (node.computed) return
				if (node.object.type !== "Identifier" || node.object.name !== "Schema") return
				if (node.property.type !== "Identifier" || !THROWING_DECODES.has(node.property.name)) return
				context.report({ node, messageId: "noThrowingLiveRowDecode" })
			},
			NewExpression(node) {
				if (node.callee.type !== "Identifier" || !node.callee.name.endsWith("Document")) return
				context.report({ node, messageId: "noThrowingLiveRowDecode" })
			},
		}
	},
}

import { designRules } from "./design-rules.mjs"
import { consistencyRules } from "./consistency-rules.mjs"
import { eventRules } from "./event-rules.mjs"
import { systomicRules } from "./systomic-rules.mjs"
import { uiKitRules } from "./ui-kit-rules.mjs"
import { conventionRules } from "./convention-rules.mjs"
import { noManualUndefinedMap } from "../../lib/oxlint-config/plugins/undefined-map.mjs"
import { undefinedMapAllowance } from "./undefined-map-baseline.mjs"

export default {
	meta: { name: "maple" },
	rules: {
		...designRules,
		...systomicRules,
		...uiKitRules,
		...consistencyRules,
		...eventRules,
		...conventionRules,
		"ch-row-number": chRowNumber,
		"dialog-body-padding": dialogBodyPadding,
		"mcp-tracer-anticipated-errors": mcpTracerAnticipatedErrors,
		"no-date-parse": noDateParse,
		"no-effect-die": noEffectDie,
		"no-effect-or-die": noEffectOrDie,
		"no-native-arithmetic": noNativeArithmetic,
		// Shared with the published preset (lib/oxlint-config); here with a per-file burndown.
		"no-manual-undefined-map": noManualUndefinedMap({
			allowanceFor: undefinedMapAllowance,
			staleHint: "Run `bun run lint:undefined-map-baseline`.",
		}),
		"no-ordie-compiled-query": noOrDieCompiledQuery,
		"no-raw-tool-layer": noRawToolLayer,
		"no-react-use-effect": noReactUseEffect,
		"no-record-string-any": noRecordStringAny,
		"no-throwing-live-row-decode": noThrowingLiveRowDecode,
		"no-throw-in-effect": noThrowInEffect,
		"no-try-catch": noTryCatch,
		"no-yield-in-loop": noYieldInLoop,
	},
}
