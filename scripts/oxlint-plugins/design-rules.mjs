/**
 * Design-system rules for the dashboard (`apps/web`) and its kit (`packages/ui`), wired into the
 * `maple` plugin. Each one turns a written rule from `docs/design-rules.md` into a check, so a
 * value that bypasses the tokens fails CI instead of review. They read class strings: every string
 * literal and template chunk, split on whitespace, each token split into variants and a utility.
 */
import {
	checkTransitions,
	checkPressed,
	unknownColorCheck,
	tokenChecks,
	splitToken,
	isRawShadow,
} from "./style-checks.mjs"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
export { splitToken } from "./style-checks.mjs"
import { chainAfter } from "./markup.mjs"
import { ratcheted } from "./ratchet.mjs"

/** Calls `check(node, tokens)` for every string literal and template chunk. */
export const classStrings = (check) => ({
	Literal(node) {
		if (typeof node.value === "string") check(node, node.value.split(/\s+/).filter(Boolean))
	},
	TemplateElement(node) {
		check(node, node.value.raw.split(/\s+/).filter(Boolean))
	},
})

const tokenRule = (description, message, isBad) => ({
	meta: { type: "problem", docs: { description }, messages: { bad: message } },
	create(context) {
		return classStrings((node, tokens) => {
			for (const token of tokens) {
				const parts = splitToken(token)
				if (isBad(parts, token)) context.report({ node, messageId: "bad", data: { token } })
			}
		})
	},
})

const noArbitraryRadius = tokenRule(
	"Corners come from the radius tokens.",
	"`{{token}}` is a hand-picked corner. Use a radius token (`rounded-lg`, a concentric `rounded-lg-inset`, `rounded-2xs` for hairline bars); a new need gets a new token in tokens.css.",
	tokenChecks.noArbitraryRadius,
)

const noRawShadow = ratcheted("no-raw-shadow", {
	description: "Depth comes from surfaces, the hairline and the shadow tokens.",
	message:
		"`{{token}}` is not a shadow token. Use `shadow-raised`, `shadow-popup`, `shadow-float`, `shadow-control`, `shadow-accent-start`, `shadow-overflow-up`, `shadow-rule-bottom`, `shadow-thumb`, `shadow-backdrop-below` or `shadow-key` (inset: `inset-shadow-highlight`, `inset-shadow-pressed`). A shadow's colour is part of its token; a new depth gets a new token in tokens.css.",
	collect: (_context, push) =>
		classStrings((node, tokens) => {
			for (const token of tokens) if (isRawShadow(splitToken(token).utility)) push(node, { token })
		}),
})

const noTransitionAll = tokenRule(
	"Name the properties that move.",
	"`{{token}}` animates every property, colours included. Name what moves: `transition-[opacity,translate]`.",
	tokenChecks.noTransitionAll,
)

const instantState = {
	meta: {
		type: "problem",
		docs: { description: "Hover and press land in the frame they happen; only movement eases." },
		messages: {
			bad: "`{{token}}` eases a colour on a string with hover or press states. State is instant: drop it, and transition only properties that move (opacity, translate, scale, rotate, size).",
			color: "`{{token}}` eases a colour. A colour changes with state (a parent's hover, selection, focus, open), and state is instant: drop it, and transition only properties that move (opacity, translate, scale, rotate, size).",
			fade: "`{{token}}` eases an opacity that hover or press sets. State is instant: drop the transition, so the reveal lands with the pointer.",
		},
	},
	create(context) {
		return classStrings((node, tokens) => {
			checkTransitions(tokens.map(splitToken), (i, messageId) =>
				context.report({ node, messageId, data: { token: tokens[i] } }),
			)
		})
	},
}

const hoverNeedsActive = {
	meta: {
		type: "problem",
		docs: { description: "Every hover state has its press twin." },
		messages: {
			bad: "`{{token}}` has no `active:` twin in the same string. A press shows what a hover shows (touch has no hover): add `{{twin}}`.",
		},
	},
	create(context) {
		return classStrings((node, tokens) => {
			checkPressed(tokens.map(splitToken), (i, twin) =>
				context.report({ node, messageId: "bad", data: { token: tokens[i], twin } }),
			)
		})
	},
}

const toneAlphaSteps = tokenRule(
	"Washes and edges in a tone use the tone's alpha steps.",
	"`{{token}}` is a hand-picked tone alpha. Use the tone's steps: `-a1` faint wash, `-a2` a toned box's fill, `-a3` its edge, `-a4` a strong edge. `success`, `warning` and `info` have none: write `severity-info`, `severity-warn` and `severity-debug`.",
	tokenChecks.toneAlphaSteps,
)

const couldntCopy = {
	meta: {
		type: "problem",
		docs: { description: "Failures read “Couldn't {verb} {object}”." },
		messages: {
			bad: "Write failures as “Couldn't {verb} {object}”, not “Failed to …”, “Could not …”, “Unable to …” or “… failed to load”.",
		},
	},
	create(context) {
		const filename = (context.filename ?? context.getFilename()).replaceAll("\\", "/")
		// Pages and the kit speak to people; `platform/`, `data/` and `og/` hold internal error messages.
		const isView = /\/src\/(?:pages|kit)\//.test(filename) && !filename.endsWith(".test.ts")
		const check = (node, text) => {
			if (
				(text.startsWith("Failed to ") && !text.startsWith("Failed to fetch")) ||
				(isView && (/^(?:Could not|Unable to) /.test(text) || /\bfailed to load\b/.test(text)))
			)
				context.report({ node, messageId: "bad" })
		}
		return {
			Literal(node) {
				if (typeof node.value === "string") check(node, node.value)
			},
			TemplateLiteral(node) {
				check(node, node.quasis[0].value.raw)
			},
		}
	},
}

const singleTooltipDelay = {
	meta: {
		type: "problem",
		docs: { description: "Every tooltip waits the one open delay." },
		messages: {
			bad: "Tooltips share one open delay (`Tooltip.OPEN_DELAY`, 600ms) so the whole app feels the same under the pointer. Drop `openDelayMs`.",
		},
	},
	create(context) {
		return {
			CallExpression(node) {
				const callee = node.callee
				const isFoldkitInit =
					callee.type === "MemberExpression" &&
					callee.object.type === "Identifier" &&
					callee.object.name === "Tooltip" &&
					callee.property.name === "init"
				if (isFoldkitInit) {
					for (const argument of node.arguments) {
						if (argument.type !== "ObjectExpression") continue
						for (const property of argument.properties)
							if (property.type === "Property" && property.key.name === "openDelayMs")
								context.report({ node: property, messageId: "bad" })
					}
					return
				}
				if (callee.type !== "Identifier" || callee.name !== "Tooltip") return
				const options = node.arguments[1]
				if (options?.type !== "ObjectExpression") return
				const propsProperty = options.properties.find(
					(property) => property.type === "Property" && property.key.name === "props",
				)
				if (propsProperty?.value?.type !== "ObjectExpression") return
				for (const property of propsProperty.value.properties)
					if (property.type === "Property" && property.key.name === "openDelayMs")
						context.report({ node: property, messageId: "bad" })
			},
		}
	},
}

// Every page with unsaved edits shows the same pill, built in one place.
const SAVE_BAR_HOME = "apps/web/src/kit/SaveBar.ts"

const oneSaveBar = {
	meta: {
		type: "problem",
		docs: { description: "An unsaved-changes bar is the kit `saveBar`." },
		messages: {
			bad: "Show unsaved edits with `SaveBar` (`apps/web/src/kit/SaveBar.ts`), not an `actionBar` of your own: `changeCount`, `context` and `saveLabel` cover the variations, so every page shows the same pill.",
		},
	},
	create(context) {
		if ((context.filename ?? context.getFilename()).replaceAll("\\", "/").endsWith(SAVE_BAR_HOME))
			return {}
		return {
			CallExpression(node) {
				if (
					node.callee.type !== "Identifier" ||
					(node.callee.name !== "actionBar" && node.callee.name !== "ActionBar")
				)
					return
				const options = node.arguments[1]
				if (options?.type !== "ObjectExpression") return
				for (const property of options.properties)
					if (
						property.type === "Property" &&
						property.key.name === "label" &&
						property.value.type === "Literal" &&
						property.value.value === "Unsaved changes"
					)
						context.report({ node, messageId: "bad" })
			},
		}
	},
}

const noDimmedIcon = {
	meta: {
		type: "problem",
		docs: { description: "Icons draw in a solid ink, never an opacity." },
		messages: {
			bad: "`{{token}}` fades an icon. Icons inside neutral text already draw a step under it (tokens.css, icon ink); for a quieter icon give it a quieter text colour (`text-muted-foreground`, `text-foreground-subtle`). Only a reveal (`opacity-0` → `opacity-100`) may set opacity.",
		},
	},
	create(context) {
		return {
			...classStrings((node, tokens) => {
				for (const token of tokens) {
					const { variants, utility } = splitToken(token)
					if (
						variants.some((v) => v.includes("_svg")) &&
						/^opacity-\d+$/.test(utility) &&
						!/^opacity-(0|100)$/.test(utility)
					)
						context.report({ node, messageId: "bad", data: { token } })
				}
			}),
			CallExpression(node) {
				if (
					node.callee.type !== "Identifier" ||
					(node.callee.name !== "icon" && node.callee.name !== "Icon")
				)
					return
				const options = node.arguments[2]
				if (options?.type !== "ObjectExpression") return
				for (const property of options.properties) {
					if (property.type !== "Property" || property.key.name !== "className") continue
					const strings =
						property.value.type === "Literal"
							? [property.value.value]
							: property.value.type === "TemplateLiteral"
								? property.value.quasis.map((quasi) => quasi.value.raw)
								: []
					for (const text of strings) {
						if (typeof text !== "string") continue
						for (const token of text.split(/\s+/)) {
							const { variants, utility } = splitToken(token)
							if (
								variants.length === 0 &&
								/^opacity-(\d+)$/.test(utility) &&
								!/^opacity-(0|100)$/.test(utility)
							)
								context.report({ node: property, messageId: "bad", data: { token } })
						}
					}
				}
			},
		}
	},
}

/** Every `--color-*` the theme defines, read from the token stylesheets. */
const STYLES = resolve(dirname(fileURLToPath(import.meta.url)), "../../packages/ui/src/styles")
export const unknownColor = unknownColorCheck(
	readdirSync(STYLES)
		.filter((file) => file.endsWith(".css"))
		.map((file) => readFileSync(resolve(STYLES, file), "utf8"))
		.join("\n"),
)
const noUnknownColorToken = tokenRule(
	"Colour utilities name a colour token that exists.",
	"`{{token}}` names a colour token that tokens.css does not define, so it draws nothing. Use an existing token (`text-success`, `bg-surface-sunken`) or add the colour to packages/ui/src/styles/tokens.css.",
	unknownColor,
)

const trackingTokens = tokenRule(
	"Letter spacing comes from the tracking tokens.",
	"`{{token}}` is Tailwind's stock tracking. An uppercase label is the `eyebrow` kit, or `tracking-caption` (0.08em) / `tracking-overline` (0.12em); other text keeps its natural spacing (`tracking-tight` for display type).",
	tokenChecks.trackingTokens,
)

const MONO_NUMBERS_MESSAGE =
	"Numbers are Geist + tabular-nums; mono is for machine text. A count, duration, percentage, byte size or money value drops `font-mono` (`mono`); an id, version, hash or log timestamp keeps mono and drops `tabular-nums` (`numeric`), which mono digits never need."
const isTrue = (property, name) =>
	property.type === "Property" &&
	!property.computed &&
	(property.key.type === "Identifier" ? property.key.name === name : property.key.value === name) &&
	property.value.type === "Literal" &&
	property.value.value === true

/** Kit formatters whose result is a number with its unit; clock and date formatters are not here. */
const NUMBER_FORMATTER =
	/^format(?:Number|Percent|PercentColumn|Latency|Duration|Bytes|BytesPerSecond|StorageBytes|Throughput|Rate|RatePerHour|ErrorRate|Load|Uptime|Money|Cost|Tokens)$/
/** `formatNumber(…)`, or a list's size: `String(rows.length)`. */
const isNumberText = (node) =>
	node?.type === "CallExpression" &&
	node.callee.type === "Identifier" &&
	(NUMBER_FORMATTER.test(node.callee.name) ||
		(node.callee.name === "String" &&
			node.arguments[0]?.type === "MemberExpression" &&
			["length", "size"].includes(node.arguments[0].property.name)))
/** A builder call whose own text opens with a number. */
const opensWithNumber = (call) =>
	chainAfter(call).calls.some(({ method, args }) => method === "children" && isNumberText(args[0]))

/**
 * `font-mono` with `tabular-nums` (or `mono` with `numeric` on `typography`), and either one around
 * a formatted number, sets a number in mono.
 */
const noMonoNumbers = {
	meta: {
		type: "problem",
		docs: { description: "Numbers are set in Geist." },
		messages: { bad: MONO_NUMBERS_MESSAGE },
	},
	create(context) {
		const utilities = (tokens) => new Set(tokens.map((token) => splitToken(token).utility))
		return {
			...classStrings((node, tokens) => {
				const found = utilities(tokens)
				const call = node.parent
				if (
					found.has("font-mono") &&
					(found.has("tabular-nums") || (call?.type === "CallExpression" && opensWithNumber(call)))
				)
					context.report({ node, messageId: "bad" })
			}),
			ObjectExpression(node) {
				const has = (name) => node.properties.some((property) => isTrue(property, name))
				const call = node.parent
				if (
					has("mono") &&
					(has("numeric") || (call?.type === "CallExpression" && opensWithNumber(call)))
				)
					context.report({ node, messageId: "bad" })
			},
		}
	},
}

const fontWeightScale = tokenRule(
	"Weights come from the type scale: normal, medium, semibold.",
	"`{{token}}` is off the weight scale. Use `font-normal`, `font-medium` or `font-semibold` (the `typography` `weight` option).",
	tokenChecks.fontWeightScale,
)

const noOffGridSpacing = tokenRule(
	"Spacing sits on the 2px grid.",
	"`{{token}}` is a quarter step (an odd pixel). Spacing moves in half steps (2px): round to the neighbour, or write an offset from a scale value as `calc(--spacing(n)-1px)`.",
	tokenChecks.noOffGridSpacing,
)

const LEGACY = new Map([
	["rounded", "`rounded-sm`"],
	["flex-grow", "`grow`"],
	["flex-shrink", "`shrink`"],
	["flex-shrink-0", "`shrink-0`"],
])
const noLegacyUtility = {
	meta: {
		type: "problem",
		docs: { description: "Tailwind 4 spellings, one per look." },
		messages: { bad: "`{{token}}` is a Tailwind 3 spelling. Write {{replacement}}." },
	},
	create(context) {
		return classStrings((node, tokens) => {
			// `flex-grow` as a style object's key is a CSS property, not a class.
			if (node.parent?.type === "Property" && node.parent.key === node) return
			for (const token of tokens) {
				const { utility } = splitToken(token)
				const gradient = /^bg-gradient-to-([a-z]{1,2})$/.exec(utility)
				const replacement =
					gradient !== null ? `\`bg-linear-to-${gradient[1]}\`` : LEGACY.get(utility)
				if (replacement !== undefined)
					context.report({ node, messageId: "bad", data: { token, replacement } })
			}
		})
	},
}

const STATE_VARIANT = /^(?:\[[^\]]*\]|group-|peer-|in-)?(hover|active|focus-visible|focus-within)$/
/**
 * Hover fills: a row, list item or chip takes `surface-sunken` (`surface-strong` on an already
 * sunken chip); a control (ghost button, toggle, tab, menu trigger) takes `accent`, and only the
 * kit (`allowControlHover`) draws controls. `muted` is never a hover, and neither wash takes a `/NN`.
 */
const surfaceWashes = {
	meta: {
		type: "problem",
		docs: { description: "Neutral washes and hover fills are the surface tokens." },
		messages: {
			alpha: "`{{token}}` hand-picks a neutral wash. Use `bg-surface-faint`, `bg-surface-sunken` or `bg-surface-strong`; they read the same on any surface.",
			hover: "`{{token}}` is not a hover fill. A row, list item or chip hovers `bg-surface-sunken` (`bg-surface-strong` on an already sunken chip); a control's hover belongs to its kit component (`button` ghost).",
		},
		schema: [
			{
				type: "object",
				properties: { allowControlHover: { type: "boolean" } },
				additionalProperties: false,
			},
		],
	},
	create(context) {
		const allowControlHover = context.options[0]?.allowControlHover === true
		return classStrings((node, tokens) => {
			for (const token of tokens) {
				const { variants, utility } = splitToken(token)
				if (/^bg-(muted|accent)\/\d+$/.test(utility))
					context.report({ node, messageId: "alpha", data: { token } })
				else if (
					(utility === "bg-muted" || (utility === "bg-accent" && !allowControlHover)) &&
					variants.some((v) => STATE_VARIANT.test(v) || /:(hover|active)\]$/.test(v))
				)
					context.report({ node, messageId: "hover", data: { token } })
			}
		})
	},
}

/**
 * Focus draws one ring: solid `ring-ring`, or an input's soft halo `ring-ring/24`, which is too
 * faint alone and is carried by a `border-ring` in the same class string.
 */
const focusRing = {
	meta: {
		type: "problem",
		docs: { description: "Focus draws one ring: solid `ring-ring`, or the input halo." },
		messages: {
			alpha: "`{{token}}` hand-picks a focus ring alpha. A focus ring is solid `ring-ring` (`ring-1`/`ring-2`); an input's soft halo is `ring-[3px] ring-ring/24` with `border-ring`.",
			halo: "`{{token}}` is the input halo, which is too faint to show focus alone. Add `{{border}}` (a bordered input), or use the solid `ring-2 ring-ring` (anything else).",
		},
	},
	create(context) {
		return classStrings((node, tokens) => {
			const parsed = tokens.map(splitToken)
			const hasBorderRing = parsed.some(({ utility }) => utility === "border-ring")
			parsed.forEach(({ variants, utility }, i) => {
				const match = /^ring-ring\/(\d+)$/.exec(utility)
				if (match === null) return
				if (match[1] !== "24") {
					context.report({ node, messageId: "alpha", data: { token: tokens[i] } })
					return
				}
				if (!hasBorderRing)
					context.report({
						node,
						messageId: "halo",
						data: { token: tokens[i], border: [...variants, "border-ring"].join(":") },
					})
			})
		})
	},
}

/** Every disabled control dims the same: `opacity-64` (`opacity-100` undoes it while loading). */
const disabledOpacity = tokenRule(
	"A disabled control dims to one opacity.",
	"`{{token}}` dims a disabled state by a hand-picked amount. Disabled is `opacity-64` everywhere, the same as the kit's inputs and buttons.",
	tokenChecks.disabledOpacity,
)

/**
 * A hover outline is not a focus ring: a pickable card or chip hovers `border-border-strong`, a
 * toned one its tone's strong edge `-a4`. `ring` is focus only, so hover never borrows it.
 */
const hoverEdge = tokenRule(
	"A hover outline is `border-border-strong` or a tone's `-a4` edge.",
	"`{{token}}` outlines a hover with a focus or ad-hoc colour. A neutral card or chip hovers `border-border-strong`; a toned one hovers its tone's `-a4` step (`border-primary-a4`). `ring` is for focus only.",
	tokenChecks.hoverEdge,
)

const FAINT_CALLS = new Set(["Typography", "typography"])
/** Text a person has to read, as far as the source shows it: a word, a digit, a field or a formatted value. */
const isReadText = (node) => {
	if (node?.type === "Literal")
		return (
			typeof node.value === "number" ||
			(typeof node.value === "string" && /[\p{L}\p{N}]/u.test(node.value))
		)
	if (node?.type === "TemplateLiteral")
		return (
			node.expressions.length > 0 ||
			node.quasis.some((quasi) => /[\p{L}\p{N}]/u.test(quasi.value.cooked ?? ""))
		)
	if (node?.type === "ArrayExpression") return node.elements.some(isReadText)
	if (node?.type === "ConditionalExpression")
		return isReadText(node.consequent) || isReadText(node.alternate)
	if (node?.type === "LogicalExpression") return isReadText(node.right)
	if (node?.type === "MemberExpression") return true
	return (
		node?.type === "CallExpression" &&
		node.callee.type === "Identifier" &&
		/^(?:String|pluralize|format[A-Z]\w*)$/.test(node.callee.name)
	)
}

/** `foreground-faint` is near 2:1: a separator or an empty cell, never a value, a label or a sentence. */
const noFaintText = {
	meta: {
		type: "problem",
		docs: { description: "Text people read is never the faint grey." },
		messages: {
			bad: "This text is set in `foreground-faint`, near 2:1, which is for separators (`·`, `→`) and `EMPTY_VALUE`. Use the `subtle` tone (`text-foreground-subtle`), the last grey that carries information.",
		},
	},
	create(context) {
		const check = (call) => {
			const reads = chainAfter(call).calls.some(
				({ method, args }) => method === "children" && args.some(isReadText),
			)
			if (reads) context.report({ node: call, messageId: "bad" })
		}
		return {
			CallExpression(node) {
				const { callee } = node
				if (callee.type === "Identifier" && FAINT_CALLS.has(callee.name)) {
					const options = node.arguments[1]
					const isFaint =
						options?.type === "ObjectExpression" &&
						options.properties.some(
							(property) =>
								property.type === "Property" &&
								property.key.name === "tone" &&
								property.value.type === "Literal" &&
								property.value.value === "faint",
						)
					if (isFaint) check(node)
					return
				}
				const [classes] = node.arguments
				if (
					callee.type === "MemberExpression" &&
					callee.property.name === "class" &&
					classes?.type === "Literal" &&
					typeof classes.value === "string" &&
					classes.value.split(/\s+/).includes("text-foreground-faint")
				)
					check(node)
			},
		}
	},
}

export const designRules = {
	"no-faint-text": noFaintText,
	"couldnt-copy": couldntCopy,
	"disabled-opacity": disabledOpacity,
	"focus-ring": focusRing,
	"hover-edge": hoverEdge,
	"font-weight-scale": fontWeightScale,
	"no-legacy-utility": noLegacyUtility,
	"no-mono-numbers": noMonoNumbers,
	"no-off-grid-spacing": noOffGridSpacing,
	"no-unknown-color-token": noUnknownColorToken,
	"surface-washes": surfaceWashes,
	"tracking-tokens": trackingTokens,
	"hover-needs-active": hoverNeedsActive,
	"instant-state": instantState,
	"no-arbitrary-radius": noArbitraryRadius,
	"no-dimmed-icon": noDimmedIcon,
	"no-raw-shadow": noRawShadow,
	"no-transition-all": noTransitionAll,
	"one-save-bar": oneSaveBar,
	"single-tooltip-delay": singleTooltipDelay,
	"tone-alpha-steps": toneAlphaSteps,
}
