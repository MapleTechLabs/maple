/**
 * Design-craft rules adapted from systomic (https://systomic.dev) for Maple's Effect UI codebase.
 *
 * systomic's upstream Oxlint plugin targets JSX attributes and `cn(...)` helpers, so most of its
 * rules never fire on Effect UI views (`h.div.class(...)`, `.attrs({ class })`, kit `{ className }`,
 * and `*.styles.ts` exports). These rules bring the non-overlapping, high-signal checks natively
 * onto Effect UI and Tailwind v4 tokens.
 */
import { classStrings, splitToken } from "./design-rules.mjs"
import { chainAfter, classArguments, classChunks, elementSites } from "./markup.mjs"

const FOCUS_VARIANT = /^((?:group|peer)-)?focus(\/.+)?$/

const focusVisible = {
	meta: {
		type: "problem",
		docs: {
			description:
				"Use `focus-visible:` instead of `focus:` so mouse clicks do not draw keyboard focus styles.",
		},
		messages: {
			bad: "`{{token}}` styles mouse focus too. Use `{{replacement}}` so focus styling shows for keyboard navigation.",
		},
	},
	create(context) {
		return classStrings((node, tokens) => {
			for (const token of tokens) {
				const { variants, utility } = splitToken(token)
				if (!variants.some((variant) => FOCUS_VARIANT.test(variant))) continue
				const replacement = [
					...variants.map((variant) =>
						variant.replace(
							FOCUS_VARIANT,
							(_, prefix = "", group = "") => `${prefix}focus-visible${group}`,
						),
					),
					utility,
				].join(":")
				context.report({ node, messageId: "bad", data: { token, replacement } })
			}
		})
	},
}

const DVH_UTILITIES = new Map([
	["h-screen", "h-dvh"],
	["min-h-screen", "min-h-dvh"],
	["max-h-screen", "max-h-dvh"],
])

const VH_HEIGHT_UTILITY = /^(?:min-|max-)?h-\[.*(?<![\w.])100vh\b.*\]$/
const VH_STYLE_PROPERTIES = new Set([
	"height",
	"minHeight",
	"maxHeight",
	"min-height",
	"max-height",
	"--available-height",
])

const propertyKeyName = (key) =>
	key.type === "Identifier"
		? key.name
		: key.type === "Literal" && typeof key.value === "string"
			? key.value
			: undefined

const preferDvh = {
	meta: {
		type: "problem",
		docs: {
			description:
				"Use `dvh` instead of `h-screen` / `100vh` so mobile browser toolbars do not clip full-height views.",
		},
		messages: {
			bad: "`{{token}}` ignores mobile browser toolbars and clips full-height layouts. Use `{{replacement}}`.",
		},
	},
	create(context) {
		return {
			...classStrings((node, tokens) => {
				for (const token of tokens) {
					const { variants, utility } = splitToken(token)
					const bare = utility.replace(/^!|!$/g, "")
					const mapped = DVH_UTILITIES.get(bare)
					if (mapped !== undefined) {
						const replacement = [...variants, utility.replace(bare, mapped)].join(":")
						context.report({ node, messageId: "bad", data: { token, replacement } })
						continue
					}
					if (VH_HEIGHT_UTILITY.test(bare)) {
						const replacement = token.replace(/(?<![\w.])100vh\b/g, "100dvh")
						context.report({ node, messageId: "bad", data: { token, replacement } })
					}
				}
			}),
			Property(node) {
				const key = propertyKeyName(node.key)
				if (key === undefined || !VH_STYLE_PROPERTIES.has(key)) return
				if (node.value.type !== "Literal" || typeof node.value.value !== "string") return
				if (!/(?<![\w.])100vh\b/.test(node.value.value)) return
				context.report({
					node: node.value,
					messageId: "bad",
					data: {
						token: node.value.value,
						replacement: node.value.value.replace(/(?<![\w.])100vh\b/g, "100dvh"),
					},
				})
			},
		}
	},
}

const MAX_BLUR_PX = 20
// Tailwind v4: blur-lg = 16px, blur-xl = 24px, blur-2xl = 40px, blur-3xl = 64px.
const NAMED_OVER_BLUR = /^(?:backdrop-)?blur-(xl|2xl|3xl)$/
const ARBITRARY_BLUR = /^(backdrop-)?blur-\[(\d*\.?\d+)(px|rem)\]$/

const maxBlur = {
	meta: {
		type: "problem",
		docs: {
			description:
				"Keep blur and backdrop-blur radii at or under 20px to avoid expensive paint passes.",
		},
		messages: {
			bad: "`{{token}}` blurs past 20px, which gets expensive to paint (especially in Safari). Cap at `blur-lg` (16px) or use a soft radial gradient.",
		},
	},
	create(context) {
		return classStrings((node, tokens) => {
			for (const token of tokens) {
				const { utility } = splitToken(token)
				const bare = utility.replace(/^!|!$/g, "")
				if (NAMED_OVER_BLUR.test(bare)) {
					context.report({ node, messageId: "bad", data: { token } })
					continue
				}
				const match = ARBITRARY_BLUR.exec(bare)
				if (match === null) continue
				const px = match[3] === "rem" ? Number(match[2]) * 16 : Number(match[2])
				if (px > MAX_BLUR_PX) context.report({ node, messageId: "bad", data: { token } })
			}
		})
	},
}

const SCROLL_LIST_FILE =
	/(?:dropdown-menu|context-menu|select|combobox|autocomplete|listbox|menu)\.(?:styles|helpers)\.ts$/
const HAS_VERTICAL_PADDING = /^(?:p|py|pt|pb)-(?!0(?:\.0)?$|px$)(?:\d|\[\S)/
const HAS_SCROLL_PADDING = /^(?:scroll-p|scroll-py|scroll-pt|scroll-pb)-/

const isListClassProperty = (node) => {
	let current = node.parent
	while (current && (current.type === "TemplateLiteral" || current.type === "CallExpression")) {
		current = current.parent
	}
	return (
		current?.type === "Property" &&
		current.key.type === "Identifier" &&
		current.key.name === "listClassName"
	)
}

const dropdownScrollPadding = {
	meta: {
		type: "problem",
		docs: {
			description:
				"Scrolling dropdowns, menus and listboxes with padding need `scroll-py-*` so keyboard navigation preserves the gap.",
		},
		messages: {
			bad: "Scrolling popup list has vertical padding without `scroll-py-*` (or `scroll-p-*`). Add matching `scroll-py-*` so keyboard navigation does not scroll items flush against the edge.",
		},
	},
	create(context) {
		const filename = (context.filename ?? context.getFilename()).replaceAll("\\", "/")
		const isPopupListFile = SCROLL_LIST_FILE.test(filename)
		const localStrings = new Map()
		const check = (node, tokens) => {
			const utilities = tokens.map((token) => splitToken(token).utility.replace(/^!|!$/g, ""))
			if (!utilities.includes("overflow-y-auto") && !utilities.includes("overflow-auto")) return
			if (!utilities.some((u) => HAS_VERTICAL_PADDING.test(u))) return
			if (utilities.some((u) => HAS_SCROLL_PADDING.test(u))) return
			const isPopupSurface =
				isPopupListFile || utilities.includes("bg-popover") || isListClassProperty(node)
			if (!isPopupSurface) return
			// Centered dialogs / modal overlays (rounded-2xl) are panels, not keyboard-navigated option lists.
			if (utilities.includes("rounded-2xl")) return
			context.report({ node, messageId: "bad" })
		}
		return {
			VariableDeclarator(node) {
				if (node.id.type !== "Identifier") return
				if (node.init?.type === "Literal" && typeof node.init.value === "string") {
					localStrings.set(node.id.name, node.init.value)
				}
			},
			Literal(node) {
				if (typeof node.value === "string") check(node, node.value.split(/\s+/).filter(Boolean))
			},
			TemplateLiteral(node) {
				const parts = node.quasis.map((quasi) => quasi.value.raw)
				for (const expr of node.expressions) {
					if (expr.type === "Identifier" && localStrings.has(expr.name)) {
						parts.push(localStrings.get(expr.name))
					}
				}
				check(node, parts.join(" ").split(/\s+/).filter(Boolean))
			},
		}
	},
}

const SCALE_ANIMATION_UTILITY =
	/^(?:scale-(?:0|50|75|90|95|96|97|98|99|\[\S+\])|zoom-in(?:-\S+)?|zoom-out(?:-\S+)?)$/
const CENTERED_OVERLAY_FILE =
	/(?:dialog|alert-dialog|confirm-dialog|form-dialog|action-bar|sheet)\.(?:styles|helpers)\.ts$/

const originAwareScale = {
	meta: {
		type: "problem",
		docs: {
			description:
				"Anchored popups and menus that scale in must set a transform origin so they grow from their trigger.",
		},
		messages: {
			bad: "Anchored popup scales in without an `origin-*` utility (such as `origin-(--transform-origin)` or `origin-top-left`), so it grows from its center instead of its trigger.",
		},
	},
	create(context) {
		const filename = (context.filename ?? context.getFilename()).replaceAll("\\", "/")
		if (CENTERED_OVERLAY_FILE.test(filename)) return {}
		return classStrings((node, tokens) => {
			const parsed = tokens.map(splitToken)
			const utilities = parsed.map(({ utility }) => utility.replace(/^!|!$/g, ""))
			if (!utilities.includes("bg-popover")) return
			// Floating pills and dialogs are centered rather than anchored to a trigger.
			if (
				utilities.includes("sticky") ||
				utilities.includes("rounded-2xl") ||
				utilities.includes("rounded-full")
			)
				return
			const scalesIn = parsed.some(
				({ variants, utility }) =>
					SCALE_ANIMATION_UTILITY.test(utility.replace(/^!|!$/g, "")) &&
					(variants.some(
						(v) => v === "starting" || v === "data-starting-style" || v === "data-ending-style",
					) ||
						utility.startsWith("zoom-in") ||
						utility.startsWith("zoom-out")),
			)
			if (!scalesIn) return
			if (utilities.some((u) => u.startsWith("origin-"))) return
			context.report({ node, messageId: "bad" })
		})
	},
}

const MAX_UI_DURATION_MS = 300
const DURATION_UTILITY = /^duration-(?:(\d+)|\[(\d*\.?\d+)(ms|s)\])$/
const UI_MOTION_SIGNAL =
	/^(?:animate-in|animate-out|transition-opacity|transition-all|transition-\[(?:.*(?:opacity|scale|translate).*)\])$/

const parseDurationMs = (utility) => {
	const match = DURATION_UTILITY.exec(utility)
	if (match === null) return undefined
	if (match[1] !== undefined) return Number(match[1])
	const value = Number(match[2])
	return match[3] === "s" ? value * 1000 : value
}

const maxAnimationDuration = {
	meta: {
		type: "problem",
		docs: {
			description: "Keep UI entrance, exit and state transitions at or under 300ms.",
		},
		messages: {
			bad: "`{{token}}` ({{ms}}ms) exceeds the 300ms ceiling for UI transitions. Keep entrances, exits and popups snappy (`duration-150`–`duration-300`).",
		},
	},
	create(context) {
		return classStrings((node, tokens) => {
			const parsed = tokens.map(splitToken)
			const isUiMotion = parsed.some(
				({ variants, utility }) =>
					UI_MOTION_SIGNAL.test(utility) ||
					variants.some(
						(v) =>
							v === "starting" ||
							v === "data-starting-style" ||
							v === "data-ending-style" ||
							v.startsWith("data-[active="),
					),
			)
			if (!isUiMotion) return
			parsed.forEach(({ utility }, i) => {
				const ms = parseDurationMs(utility.replace(/^!|!$/g, ""))
				if (ms !== undefined && ms > MAX_UI_DURATION_MS) {
					context.report({ node, messageId: "bad", data: { token: tokens[i], ms: String(ms) } })
				}
			})
		})
	},
}

const SMALL_SQUARE = /^size-(?:3|3\.5|4|4\.5|5)$/
const SMALL_H = /^h-(?:3|3\.5|4|4\.5|5)$/
const SMALL_W = /^w-(?:3|3\.5|4|4\.5|5)$/
const HIT_AREA_PSEUDO = /^(?:(?:pointer-coarse|max-sm):)*(?:after|before):/

const hasSmallFixedBox = (parsed) => {
	const base = parsed.filter(({ variants }) => variants.length === 0).map(({ utility }) => utility)
	if (base.includes("pointer-events-none")) return undefined
	const sq = base.find((u) => SMALL_SQUARE.test(u))
	if (sq !== undefined) return sq
	const h = base.find((u) => SMALL_H.test(u))
	const w = base.find((u) => SMALL_W.test(u))
	return h !== undefined && w !== undefined ? `${h} ${w}` : undefined
}

const hasHitSlop = (tokens) => tokens.some((token) => HIT_AREA_PSEUDO.test(token))

const HIT_SLOP_CALLS = new Set(["Pressable"])

const hitSlop = {
	meta: {
		type: "problem",
		docs: {
			description: "Interactive targets smaller than 24px need a pseudo-element hit area.",
		},
		messages: {
			bad: "Interactive control sized `{{size}}` (< 24px) has no expanded hit area. Add `relative after:absolute after:-inset-1` (or `pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11`) so small targets are easy to hit.",
		},
	},
	create(context) {
		const localStrings = new Map()
		const resolveChunks = (node) => {
			if (!node) return []
			if (node.type === "Identifier" && localStrings.has(node.name))
				return [localStrings.get(node.name)]
			if (
				node.type === "CallExpression" &&
				node.callee.type === "Identifier" &&
				node.callee.name === "cn"
			)
				return node.arguments.flatMap(resolveChunks)
			return classChunks(node)
		}
		const checkTokens = (node, tokens) => {
			const parsed = tokens.map(splitToken)
			const size = hasSmallFixedBox(parsed)
			if (size === undefined || hasHitSlop(tokens)) return
			context.report({ node, messageId: "bad", data: { size } })
		}
		return {
			VariableDeclarator(node) {
				if (node.id.type !== "Identifier") return
				if (node.init?.type === "Literal" && typeof node.init.value === "string") {
					localStrings.set(node.id.name, node.init.value)
				}
			},
			...classStrings((node, tokens) => {
				const parsed = tokens.map(splitToken)
				const isCursorInteractive = parsed.some(
					({ variants, utility }) => variants.length === 0 && utility === "cursor-pointer",
				)
				if (!isCursorInteractive) return
				checkTokens(node, tokens)
			}),
			...elementSites(context, (site) => {
				if (site.element !== "button") return
				const tokens = site.chunkTokens()
				if (tokens.includes("cursor-pointer")) return
				checkTokens(site.node, tokens)
			}),
			CallExpression(node) {
				if (node.callee.type !== "Identifier" || !HIT_SLOP_CALLS.has(node.callee.name)) return
				const options = node.arguments[1]
				if (options?.type !== "ObjectExpression") return
				const classProp = options.properties.find(
					(p) => p.type === "Property" && p.key.type === "Identifier" && p.key.name === "className",
				)
				const tokens = [classProp?.value, ...classArguments(chainAfter(node).calls)]
					.flatMap(resolveChunks)
					.flatMap((chunk) => chunk.split(/\s+/))
					.filter(Boolean)
				if (tokens.includes("cursor-pointer")) return
				checkTokens(node, tokens)
			},
		}
	},
}

const SUB_16_TEXT = /^text-(?:4xs|3xs|2xs|xs|ui|sm)$/
const SAFE_MOBILE_TEXT = /^text-(?:base|lg|[2-9]?xl)$/
const INPUT_CALLS = new Set(["Input", "Textarea", "ComboboxChipsInput", "FieldInput", "SearchInput"])
const INPUT_CONTROL_CALLS = new Set([
	...INPUT_CALLS,
	"WhereEditor",
	"WhereEditorFrame",
	"WhereField",
	"WhereFieldNoDeps",
	"WhereFieldWithoutLookups",
])
const INPUT_CLASS_PROPS = new Set(["textareaClassName", "inputClassName"])
const INPUT_CONST_NAME = /(?:INPUT|TEXTAREA)(?:_CLASS|_STYLES)?$|InputStyles$|TextareaStyles$/

const toTokens = (nodes, resolve) =>
	nodes
		.flatMap(resolve)
		.flatMap((chunk) => chunk.split(/\s+/))
		.filter(Boolean)

const findObjectProp = (objectExpr, name) =>
	objectExpr?.type === "ObjectExpression"
		? objectExpr.properties.find(
				(p) => p.type === "Property" && p.key.type === "Identifier" && p.key.name === name,
			)
		: undefined

const checkInputFontTokens = (context, node, tokens) => {
	const parsed = tokens.map(splitToken)
	const baseSub16 = parsed.find(
		({ variants, utility }) => variants.length === 0 && SUB_16_TEXT.test(utility.replace(/^!|!$/g, "")),
	)
	if (baseSub16 === undefined) return
	const hasMobileSafe = parsed.some(
		({ variants, utility }) =>
			variants.length === 0 && SAFE_MOBILE_TEXT.test(utility.replace(/^!|!$/g, "")),
	)
	if (hasMobileSafe) return
	context.report({
		node,
		messageId: "bad",
		data: { token: baseSub16.utility, replacement: `text-base sm:${baseSub16.utility}` },
	})
}

const inputFontSize = {
	meta: {
		type: "problem",
		docs: {
			description:
				"Text inputs must be at least 16px (`text-base`) on mobile so iOS Safari does not auto-zoom on focus.",
		},
		messages: {
			bad: "`{{token}}` sets an input below 16px on phones, causing iOS Safari to zoom in on focus. Use `{{replacement}}`.",
		},
	},
	create(context) {
		const localStrings = new Map()
		const resolveChunks = (node) => {
			if (!node) return []
			if (node.type === "Identifier") {
				const value = localStrings.get(node.name)
				return value === undefined ? [] : [value]
			}
			return classChunks(node)
		}
		return {
			...elementSites(context, (site) => {
				if (site.element !== "input" && site.element !== "textarea") return
				checkInputFontTokens(context, site.node, site.chunkTokens())
			}),
			CallExpression(node) {
				if (node.callee.type !== "Identifier") return
				const isInputCall = INPUT_CALLS.has(node.callee.name)
				const isControlCall = INPUT_CONTROL_CALLS.has(node.callee.name)
				if (!isInputCall && !isControlCall) return
				const options = node.arguments[1]
				if (options?.type !== "ObjectExpression") return
				const propsObj = findObjectProp(options, "props")?.value
				// Check wrapper (`className`), direct control (`controlClassName`), and chained classes
				// separately so a safe font on one target cannot mask an undersized font on another.
				if (isInputCall) {
					const classProp = findObjectProp(options, "className")
					if (classProp !== undefined) {
						checkInputFontTokens(
							context,
							classProp.value,
							toTokens([classProp.value], resolveChunks),
						)
					}
					const chained = classArguments(chainAfter(node).calls)
					if (chained.length > 0) {
						checkInputFontTokens(context, node, toTokens(chained, resolveChunks))
					}
				}
				const controlProp =
					findObjectProp(options, "controlClassName") ??
					findObjectProp(propsObj, "controlClassName")
				if (controlProp !== undefined) {
					checkInputFontTokens(
						context,
						controlProp.value,
						toTokens([controlProp.value], resolveChunks),
					)
				}
			},
			Property(node) {
				if (node.key.type !== "Identifier" || !INPUT_CLASS_PROPS.has(node.key.name)) return
				if (node.value.type === "Identifier" && INPUT_CONST_NAME.test(node.value.name)) return
				checkInputFontTokens(context, node.value, toTokens([node.value], resolveChunks))
			},
			VariableDeclarator(node) {
				if (node.id.type !== "Identifier") return
				if (node.init?.type === "Literal" && typeof node.init.value === "string") {
					localStrings.set(node.id.name, node.init.value)
				}
				if (!INPUT_CONST_NAME.test(node.id.name)) return
				checkInputFontTokens(context, node.init ?? node, toTokens([node.init], classChunks))
			},
		}
	},
}

export const systomicRules = {
	"dropdown-scroll-padding": dropdownScrollPadding,
	"focus-visible": focusVisible,
	"hit-slop": hitSlop,
	"input-font-size": inputFontSize,
	"max-animation-duration": maxAnimationDuration,
	"max-blur": maxBlur,
	"origin-aware-scale": originAwareScale,
	"prefer-dvh": preferDvh,
}
