/**
 * `no-late-event-cancel`: a DOM event cancelled or inspected in a Stream stage.
 *
 * `Stream.fromEventListener` (and any queued listener) hands each event over after the browser
 * has finished dispatching it, so a `preventDefault()`, `stopPropagation()` or `returnValue` write
 * in `Stream.map`/`filterMap`/`tap`/... is too late: links did a full page load, Mod+S opened the
 * browser's Save dialog, the unload prompt never showed. A `defaultPrevented` read there sees the
 * final state, not what ran before. Decide inside the dispatch with `eventsFilterMap` from
 * `@maple/views/lib/dom-events` (or a listener in `Stream.callback`).
 *
 * The rule follows a callback passed inline as a call argument up through ordinary calls (such
 * as `Effect.sync(() => ...)`) to the first `Stream.<stage>` it is an argument of. It stops at a
 * sync boundary: a listener passed to `addEventListener`, a `Stream.callback` body, an
 * `eventsFilterMap*` mapper, or a function stored in a variable or property (a handler defined
 * for a listener to call). A named function of the same file that touches the event counts where
 * a stage calls it or is handed it (`Stream.filterMap(keys, shortcutOf)`).
 */

const LATE_EVENT_CANCEL_MESSAGE =
	"This event is cancelled or inspected in a Stream stage, which runs after the browser finished dispatching it: `preventDefault`, `stopPropagation` and `returnValue` do nothing there and `defaultPrevented` reads the final state. Decide inside the dispatch with `eventsFilterMap` / `eventsFilterMapPreventDefault` from `@maple/views/lib/dom-events`."

const EVENT_MEMBERS = new Set([
	"preventDefault",
	"stopPropagation",
	"stopImmediatePropagation",
	"defaultPrevented",
	"returnValue",
])

/** Stream combinators whose callbacks run in the consumer, after the dispatch. */
const LATE_STAGES = new Set([
	"map",
	"mapEffect",
	"mapAccum",
	"mapAccumEffect",
	"filter",
	"filterEffect",
	"filterMap",
	"filterMapEffect",
	"flatMap",
	"switchMap",
	"tap",
	"tapEffect",
	"scan",
	"scanEffect",
	"takeWhile",
	"dropWhile",
	"runForEach",
	"runForEachWhile",
	"mapArray",
])

/** Calls whose callback runs inside a dispatch: the decision there is on time. */
const isSyncBoundary = (callee) => {
	if (callee.type === "Identifier") return callee.name.startsWith("eventsFilterMap")
	if (callee.type !== "MemberExpression" || callee.computed) return false
	const name = callee.property.type === "Identifier" ? callee.property.name : ""
	if (name === "addEventListener" || name.startsWith("eventsFilterMap")) return true
	return callee.object.type === "Identifier" && callee.object.name === "Stream" && name === "callback"
}

const isLateStage = (callee) =>
	callee.type === "MemberExpression" &&
	!callee.computed &&
	callee.object.type === "Identifier" &&
	callee.object.name === "Stream" &&
	callee.property.type === "Identifier" &&
	LATE_STAGES.has(callee.property.name)

const isFunction = (node) => node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression"

/** The Stream stage whose callback holds `node`, or `undefined` when a sync boundary comes first. */
const lateStageOf = (node) => {
	let current = node
	while (current.parent) {
		const parent = current.parent
		if (isFunction(current)) {
			// A handler stored for later (`const onKey = ...`, `{ onClick: ... }`) is not traced.
			if (parent.type !== "CallExpression" || !parent.arguments.includes(current)) return undefined
			if (isSyncBoundary(parent.callee)) return undefined
			if (isLateStage(parent.callee)) return parent
		}
		if (current.type === "FunctionDeclaration") return undefined
		current = parent
	}
	return undefined
}

/** The name of the named function `node` sits in (`function f`, `const f = () => ...`). */
const namedFunctionOf = (node) => {
	let current = node.parent
	while (current) {
		if (current.type === "FunctionDeclaration" && current.id) return current.id.name
		if (
			isFunction(current) &&
			current.parent?.type === "VariableDeclarator" &&
			current.parent.id.type === "Identifier"
		)
			return current.parent.id.name
		current = current.parent
	}
	return undefined
}

const noLateEventCancel = {
	meta: {
		type: "problem",
		docs: { description: "Disallow cancelling or inspecting a DOM event in a Stream stage." },
		messages: { noLateEventCancel: LATE_EVENT_CANCEL_MESSAGE },
	},
	create(context) {
		// Named functions that touch an event, and the identifiers a late stage reaches.
		const touching = new Set()
		const reached = []
		return {
			MemberExpression(node) {
				if (node.computed || node.property.type !== "Identifier") return
				if (!EVENT_MEMBERS.has(node.property.name)) return
				if (lateStageOf(node) !== undefined) {
					context.report({ node, messageId: "noLateEventCancel" })
					return
				}
				const name = namedFunctionOf(node)
				if (name !== undefined) touching.add(name)
			},
			CallExpression(node) {
				if (node.callee.type === "Identifier" && lateStageOf(node.callee) !== undefined)
					reached.push(node.callee)
				if (!isLateStage(node.callee)) return
				node.arguments.forEach((argument) => {
					if (argument.type === "Identifier") reached.push(argument)
				})
			},
			"Program:exit"() {
				reached
					.filter((identifier) => touching.has(identifier.name))
					.forEach((node) => context.report({ node, messageId: "noLateEventCancel" }))
			},
		}
	},
}

export const eventRules = { "no-late-event-cancel": noLateEventCancel }
