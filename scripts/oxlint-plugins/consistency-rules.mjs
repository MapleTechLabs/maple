/**
 * Consistency rules: the gaps the design sweeps of 2026-11 kept finding. Most drift came from four
 * places, and each rule closes one:
 *
 * - a kit component's `className` used to restyle it (`kit-class-layout-only`);
 * - a kit look rebuilt from raw classes (`no-handrolled-kit-look`);
 * - copy rules that lived only in docs/design-rules.md (`ui-copy`, `empty-copy`);
 * - values with no token yet (`surface-translucency`, `no-arbitrary-z`, `popup-radius`).
 *
 * All are ratcheted by `ui-kit-baseline.json` so they land with their burndown.
 */
import { tokenChecks, KIT_SOURCE, isVisualIdentity, lookOwner, KIT_LOOKS } from "./style-checks.mjs"
import { classStrings, splitToken } from "./design-rules.mjs"
import { chainAfter, classArguments, classChunks, classLists, elementSites } from "./markup.mjs"
import { ratcheted } from "./ratchet.mjs"

const kitClassLayoutOnly = ratcheted("kit-class-layout-only", {
	description: "A kit component's className places it; its look comes from its options.",
	message:
		"`{{token}}` restyles the kit's `{{component}}` from outside. className is for layout (margin, width, flex, grid, position). Type, colour, radius and shadow come from the component's options: add a variant or option to the kit if it lacks one.",
	collect: (context, push) => {
		const kitNames = new Set()
		return {
			ImportDeclaration(node) {
				const source = node.source.value
				if (typeof source !== "string" || !KIT_SOURCE.test(source)) return
				for (const specifier of node.specifiers)
					if (
						specifier.type === "ImportSpecifier" &&
						lookOwner(specifier.imported.name ?? specifier.local.name)
					)
						kitNames.add(specifier.local.name)
			},
			CallExpression(node) {
				const callee = node.callee
				if (callee.type !== "Identifier" || !kitNames.has(callee.name)) return
				const chunks = node.arguments.flatMap((argument, index) => {
					if (argument.type === "Literal" || argument.type === "TemplateLiteral")
						return classChunks(context, argument)
					return index === 1 || argument.type === "ObjectExpression"
						? classChunks(context, argument, "className")
						: []
				})
				// `Badge(h, options).class("…")` restyles the builder the kit returned.
				chunks.push(
					...classArguments(chainAfter(node).calls).flatMap((value) => classChunks(context, value)),
				)
				for (const token of new Set(chunks.flatMap((chunk) => chunk.split(/\s+/))))
					if (isVisualIdentity(token)) push(node, { token, component: callee.name })
			},
		}
	},
})

const noVariant = (token) => splitToken(token).variants.length === 0

const STACKS = new Set(["VStack", "HStack"])

/**
 * `VStack(h, { as, className }).class(…)`: a stack is a raw element with a className, so it counts
 * too.
 */
const stackElement = (context, node) => {
	if (node.callee.type !== "Identifier" || !STACKS.has(node.callee.name)) return
	const options = node.arguments[1]
	const [as] = classChunks(context, options, "as")
	const classes = [{ optionsObject: options, key: "className" }, ...classArguments(chainAfter(node).calls)]
	return {
		element: as ?? "div",
		lists: classLists(context, classes).map((tokens) => tokens.filter(noVariant)),
	}
}

const noHandrolledKitLook = ratcheted("no-handrolled-kit-look", {
	description: "A kit look is drawn by the kit call, not rebuilt from classes.",
	message:
		"A `{{element}}` element rebuilds {{kit}} from raw classes, so it drifts from the kit (size, tone, edge). Call the kit; if it lacks a variant, add one there.",
	collect: (context, push) => {
		const check = (node, element, lists) => {
			const look = KIT_LOOKS.find(
				(candidate) =>
					candidate.element.test(element) && lists.some((tokens) => candidate.match(tokens)),
			)
			if (look !== undefined) push(node, { element, kit: look.kit })
		}
		return {
			...elementSites(context, (site) =>
				check(
					site.node,
					site.element,
					site.classLists().map((tokens) => tokens.filter(noVariant)),
				),
			),
			CallExpression(node) {
				const stack = stackElement(context, node)
				if (stack !== undefined) check(node, stack.element, stack.lists)
			},
		}
	},
})

/** Copy that docs/design-rules.md settles. */
const COPY = [
	{ pattern: /’/, fix: "a straight apostrophe `'`" },
	{
		pattern:
			/\b(?:in the window|in window|in this (?:time )?range|(?:in|over) the selected (?:time )?(?:range|window))\b/i,
		fix: '"in this window"',
	},
	{ pattern: /^Retry$/, fix: '"Try again", the kit error-state\'s label' },
	{ pattern: /\bLoading\.\.\.$/, fix: '"Loading…"' },
	{
		pattern: /\bNo matching \w|\bNo matches found\b/,
		fix: '"No {noun} match" ("No matches" without a noun)',
	},
	// A lone "—" is the empty value; one beside words, or spaced as a join, is punctuation.
	{ pattern: /\S\s*—|—\s*\S|\s—\s/, fix: "a comma, a colon or two sentences, with no em dash" },
	// The word in a phrase, not a key, a path, a domain or code (`org`, `org.id`, `per-org`, `w3.org`).
	{
		pattern: /^(?=[\s\S]*\S\s\S)[\s\S]*(?<![\w./@-])orgs?(?![\w./:=(-])/i,
		fix: '"organization"',
	},
]

/** Calls whose children are a control's label. */
const LABEL_CALLS = new Set([
	"button",
	"Button",
	"linkButton",
	"LinkButton",
	"menuItem",
	"MenuItem",
	"textLink",
	"TextLink",
])
/** Option keys that hold a control's label. */
const isLabelKey = (name) => name === "label" || name.endsWith("Label")

const rootCallOf = (call) => {
	let cur = call
	while (
		cur?.type === "CallExpression" &&
		cur.callee.type === "MemberExpression" &&
		!cur.callee.computed &&
		cur.callee.object.type === "CallExpression"
	)
		cur = cur.callee.object
	return cur
}

/** A string that is a control's label: a label call's child, or a `label`-style option. */
const isControlLabel = (node) => {
	const expr = node.type === "TemplateElement" ? node.parent : node
	const parent = expr?.parent
	if (parent?.type === "Property" && parent.value === expr && parent.key.type === "Identifier")
		return isLabelKey(parent.key.name)
	const call = parent?.type === "ArrayExpression" ? parent.parent : parent
	if (call?.type !== "CallExpression") return false
	if (call.callee.type === "Identifier")
		return parent?.type === "ArrayExpression" && LABEL_CALLS.has(call.callee.name)
	if (
		call.callee.type === "MemberExpression" &&
		!call.callee.computed &&
		call.callee.property.name === "children"
	) {
		const root = rootCallOf(call)
		return root.callee.type === "Identifier" && LABEL_CALLS.has(root.callee.name)
	}
	return false
}

/** A control labelled with the word Retry ("Retry sync"); field names like "Retry policy" are text, not controls. */
const RETRY_LABEL = /\bRetry\b(?!ing)/

const uiCopy = ratcheted("ui-copy", {
	description: "UI copy follows docs/design-rules.md.",
	message: '"{{text}}" breaks a copy rule. Write {{fix}} (docs/design-rules.md, Copy).',
	collect: (context, push) => {
		const check = (node, text) => {
			const rule = COPY.find(({ pattern }) => pattern.test(text))
			if (rule !== undefined) push(node, { text: text.slice(0, 60), fix: rule.fix })
			else if (RETRY_LABEL.test(text) && isControlLabel(node))
				push(node, {
					text: text.slice(0, 60),
					fix: '"Try again" (or "{verb} again"), the kit error-state\'s label',
				})
		}
		return {
			Literal(node) {
				if (typeof node.value !== "string") return
				if (
					node.parent?.type === "ImportDeclaration" ||
					node.parent?.type === "ExportNamedDeclaration"
				)
					return
				check(node, node.value)
			},
			TemplateElement(node) {
				check(node, node.value.cooked ?? node.value.raw)
			},
			Property(node) {
				if (node.key.type !== "Identifier" || node.key.name !== "placeholder") return
				const chunks = classChunks(context, node.value)
				const last = chunks.at(-1)
				// Prose ("Search services...") only; a format hint (`sk_live_...`) keeps its dots.
				if (last !== undefined && last.endsWith("...") && /\s/.test(last))
					push(node, { text: last.slice(-40), fix: 'a closing "…" on the placeholder' })
			},
		}
	},
})

/** Kit calls and option keys that hold a one-line empty message. */
const EMPTY_CALLS = new Set([
	"emptyTitle",
	"EmptyTitle",
	"emptyMessage",
	"EmptyMessage",
	"dataTableEmpty",
	"DataTableEmpty",
])
const EMPTY_KEYS = new Set(["emptyText", "emptyMessage", "emptyTitle"])
const isOneLineSentence = (text) => /[^.]\.$/.test(text.trim()) && !/[.?!]\s/.test(text.trim())

const emptyCopy = ratcheted("empty-copy", {
	description: "A one-line empty message has no trailing period.",
	message: '"{{text}}" is a one-line empty message: drop its trailing period (docs/design-rules.md, Copy).',
	collect: (_context, push) => {
		/** Whole texts: a template reads as one string, its holes as a word. */
		const strings = (node) => {
			if (node?.type === "ArrayExpression") return node.elements.flatMap(strings)
			if (node?.type === "TemplateLiteral")
				return [node.quasis.map((quasi) => quasi.value.cooked ?? "").join("x")]
			if (node?.type === "ConditionalExpression")
				return [...strings(node.consequent), ...strings(node.alternate)]
			if (node?.type === "LogicalExpression") return strings(node.right)
			return node?.type === "Literal" && typeof node.value === "string" ? [node.value] : []
		}
		// A slot whose branches include a multi-sentence text is a description: periods stay.
		const report = (node, values) => {
			if (values.some((text) => /[.?!]\s/.test(text.trim()))) return
			for (const text of values)
				if (isOneLineSentence(text)) push(node, { text: text.trim().slice(-50) })
		}
		return {
			CallExpression(node) {
				if (node.callee.type !== "Identifier" || !EMPTY_CALLS.has(node.callee.name)) return
				for (const argument of node.arguments) {
					// Text that runs into an inline control ("Couldn't load. [Try again]") is a sentence, not a one-liner.
					if (
						argument?.type === "ArrayExpression" &&
						argument.elements.some((element) => element?.type === "CallExpression")
					)
						continue
					report(node, strings(argument))
				}
				for (const { method, args } of chainAfter(node).calls) {
					if (method !== "children") continue
					if (
						args.some(
							(argument) =>
								argument?.type === "CallExpression" ||
								(argument?.type === "ArrayExpression" &&
									argument.elements.some((element) => element?.type === "CallExpression")),
						)
					)
						continue
					report(node, args.flatMap(strings))
				}
			},
			Property(node) {
				if (node.key.type === "Identifier" && EMPTY_KEYS.has(node.key.name))
					report(node, strings(node.value))
			},
		}
	},
})

const firstString = (node) => {
	if (node?.type === "Literal" && typeof node.value === "string") return node.value
	if (node?.type === "TemplateLiteral") return node.quasis[0]?.value.cooked ?? ""
	return undefined
}

/** The text a call's children array starts with, when its first child is a string. */
const leadingText = (node) => firstString(node?.type === "ArrayExpression" ? node.elements[0] : undefined)

const failureNotEmpty = ratcheted("failure-not-empty", {
	description: "A failed load is an error state, not an empty message.",
	message:
		'"{{text}}" is a failure drawn as an empty message, with no Try again. Use `errorState` (ui/error-state), `variant: "quiet"` for one line, with the page\'s retry Message.',
	collect: (_context, push) => ({
		CallExpression(node) {
			if (
				node.callee.type !== "Identifier" ||
				(node.callee.name !== "emptyMessage" && node.callee.name !== "EmptyMessage")
			)
				return
			const chainedText = chainAfter(node)
				.calls.filter(({ method }) => method === "children")
				.flatMap(({ args }) => args)
				.map((argument) =>
					argument?.type === "ArrayExpression" ? leadingText(argument) : firstString(argument),
				)
				.find((value) => value !== undefined)
			const text = node.arguments.map(leadingText).find((value) => value !== undefined) ?? chainedText
			if (text !== undefined && /^Couldn['’]t\b/.test(text)) push(node, { text: text.slice(0, 60) })
		},
	}),
})

const LOADING_NAME = /(?:skeleton|loading)$/i

/** The last name of `ChartSkeleton`, `AsyncData.Loading` or `options.loading`. */
const nameOf = (node) =>
	node?.type === "Identifier"
		? node.name
		: node?.type === "MemberExpression" && !node.computed
			? node.property.name
			: undefined

/** A loading state on every path: a condition that still draws the failure on one is fine. */
const isLoadingView = (node) => {
	if (node?.type === "ConditionalExpression")
		return isLoadingView(node.consequent) && isLoadingView(node.alternate)
	if (node?.type === "ArrayExpression")
		return node.elements.length > 0 && node.elements.every(isLoadingView)
	if (node?.type === "ObjectExpression")
		return node.properties.some(
			(property) =>
				property.type === "Property" &&
				property.key.name === "_tag" &&
				property.value.value === "Loading",
		)
	if (node?.type !== "CallExpression") return LOADING_NAME.test(nameOf(node) ?? "")
	if (node.callee.property?.name === "children")
		return (
			(node.arguments.length > 0 && node.arguments.every(isLoadingView)) ||
			isLoadingView(node.callee.object)
		)
	if (LOADING_NAME.test(nameOf(node.callee) ?? "")) return true
	return node.callee.type === "MemberExpression" && isLoadingView(node.callee.object)
}

const defectNotLoading = {
	meta: {
		type: "problem",
		docs: { description: "A crashed read draws its failure, never a loading state." },
		messages: {
			bad: "`onDefect` draws a loading state, so a read that crashed looks like one that never ends. Draw what `onError` draws, from `toLoadFailure(defect)`.",
		},
	},
	create(context) {
		return {
			Property(node) {
				if (nameOf(node.key) !== "onDefect") return
				const value = node.value
				const returned =
					value.type !== "ArrowFunctionExpression" && value.type !== "FunctionExpression"
						? value
						: value.body.type === "BlockStatement"
							? value.body.body.at(-1)?.argument
							: value.body
				if (isLoadingView(returned)) context.report({ node, messageId: "bad" })
			},
		}
	},
}

const tokenRatchet = (name, description, message, isBad) =>
	ratcheted(name, {
		description,
		message,
		collect: (_context, push) =>
			classStrings((node, tokens) => {
				for (const token of tokens) if (isBad(splitToken(token), token, tokens)) push(node, { token })
			}),
	})

const surfaceTranslucency = tokenRatchet(
	"surface-translucency",
	"A translucent surface is a surface token.",
	"`{{token}}` hand-picks a see-through surface. Use `bg-surface-well` (an inset well on a card), `bg-surface-float` with `backdrop-blur-sm` (a label over a chart, map or media) `bg-scrim` (behind a dialog) or `bg-scrim-panel` (beside a side panel); a new role gets a new token in tokens.css.",
	tokenChecks.surfaceTranslucency,
)

const noArbitraryZ = tokenRatchet(
	"no-arbitrary-z",
	"Layers come from the z scale.",
	"`{{token}}` is a hand-picked layer. Use the scale: `z-1`..`z-10` inside a surface, `z-50` dialogs and sheets, `z-55` popovers and tooltips, `z-60` toasts and nested lists.",
	tokenChecks.noArbitraryZ,
)

const popupRadius = ratcheted("popup-radius", {
	description: "A popup takes a popup radius.",
	message:
		"A `bg-popover shadow-popup` surface without a popup radius. Tooltips are `rounded-md`, listboxes and popovers `rounded-lg`, menus `rounded-xl`, dialogs `rounded-2xl`, floating pills `rounded-full`.",
	collect: (_context, push) =>
		classStrings((node, tokens) => {
			const utilities = tokens.map((token) => splitToken(token).utility)
			if (
				utilities.includes("bg-popover") &&
				utilities.includes("shadow-popup") &&
				!utilities.some((utility) => /^rounded-(md|lg|xl|2xl|full)$/.test(utility))
			)
				push(node)
		}),
})

/** A side sheet's className, read where a dialog view is given `side: "left" | "right"`. */
/** Any width utility, whatever its variants (`w-96`, `2xl:max-w-[700px]`). */
const SHEET_WIDTH = /^!?(?:min-w|max-w|w)-.+$/

const sheetSize = ratcheted("sheet-size", {
	description: "A side sheet's width is its `size`.",
	message:
		"`{{token}}` sizes a side sheet by hand. Pass `size`: `default` (filters or a few fields), `detail` (a peek at one item), `form` (a create or edit form), `wide` (a log, a review, a guide) or `full` (a trace waterfall).",
	collect: (context, push) => ({
		ObjectExpression(node) {
			const property = (key) =>
				node.properties.find(
					(entry) =>
						entry.type === "Property" &&
						entry.key.type === "Identifier" &&
						entry.key.name === key,
				)?.value
			const side = property("side")
			if (side?.type !== "Literal" || (side.value !== "left" && side.value !== "right")) return
			// Only a dialog view's inputs (`toContent`) make a sheet; a menu's or popup's `side` is placement.
			if (property("toContent") === undefined || property("entries") !== undefined) return
			for (const chunk of classChunks(context, property("className")))
				for (const token of chunk.split(/\s+/).filter(Boolean))
					// A variant aimed at a descendant (`[&_[data-slot=…]]:max-w-xl`) sizes that part, not the sheet.
					if (
						SHEET_WIDTH.test(splitToken(token).utility) &&
						!splitToken(token).variants.some((v) => v.startsWith("["))
					)
						push(node, { token })
		},
	}),
})

/**
 * Every step flow shows its progress with the kit's `answerTrail`: one look for connect pages,
 * setup dialogs and onboarding. A flow that marks its own `aria-current="step"` is a second trail.
 */
const oneStepTrail = {
	meta: {
		type: "problem",
		docs: { description: "Step progress is drawn by the kit's answerTrail, never hand-rolled." },
		messages: {
			oneStepTrail:
				"A hand-rolled step trail. Use `AnswerTrail` from `@maple/views/kit/AnswerTrail` so every wizard shows progress the same way: done steps as answer chips, the current one underlined.",
		},
	},
	create(context) {
		const filename = (context.filename ?? context.getFilename()).replaceAll("\\", "/")
		if (
			filename.endsWith("packages/views/src/kit/AnswerTrail.ts") ||
			filename.endsWith("packages/views/src/kit/answer-trail.helpers.ts")
		)
			return {}
		const isStep = (node) => node?.type === "Literal" && node.value === "step"
		return {
			CallExpression(node) {
				const callee = node.callee
				const name =
					callee.type === "MemberExpression" && !callee.computed
						? callee.property.name
						: callee.type === "Identifier"
							? callee.name
							: null
				if (name === "AriaCurrent" && isStep(node.arguments[0]))
					context.report({ node, messageId: "oneStepTrail" })
			},
			Property(node) {
				const key =
					node.key.type === "Literal"
						? node.key.value
						: node.key.type === "Identifier"
							? node.key.name
							: null
				if ((key === "aria-current" || key === "ariaCurrent") && isStep(node.value))
					context.report({ node, messageId: "oneStepTrail" })
			},
		}
	},
}

export const consistencyRules = {
	"defect-not-loading": defectNotLoading,
	"empty-copy": emptyCopy,
	"failure-not-empty": failureNotEmpty,
	"kit-class-layout-only": kitClassLayoutOnly,
	"no-arbitrary-z": noArbitraryZ,
	"no-handrolled-kit-look": noHandrolledKitLook,
	"one-step-trail": oneStepTrail,
	"popup-radius": popupRadius,
	"sheet-size": sheetSize,
	"surface-translucency": surfaceTranslucency,
	"ui-copy": uiCopy,
}
