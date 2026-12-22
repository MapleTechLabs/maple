// Browser-safe predicates shared by oxlint and the rendered style checks.
/** `dark:hover:bg-x` → `{ variants: ["dark", "hover"], utility: "bg-x" }`, ignoring colons in brackets. */
export const splitToken = (token) => {
	const parts = []
	let depth = 0
	let start = 0
	for (let i = 0; i < token.length; i++) {
		const c = token[i]
		if (c === "[" || c === "(") depth++
		else if (c === "]" || c === ")") depth--
		else if (c === ":" && depth === 0) {
			parts.push(token.slice(start, i))
			start = i + 1
		}
	}
	parts.push(token.slice(start))
	return { variants: parts.slice(0, -1), utility: parts.at(-1) }
}

const SHADOW_TOKENS = new Set([
	"map-selected",
	"air-control",
	"air-hud",
	"air-card",
	"boot-scan",
	"raised",
	"popup",
	"control",
	"accent-start",
	"overflow-up",
	"rule-bottom",
	"backdrop-below",
	"float",
	"key",
	"thumb",
	"none",
])
const INSET_SHADOW_TOKENS = new Set(["highlight", "pressed", "none"])

/** A shadow utility that is not one of the shadow tokens: a size, an arbitrary value or a colour. */
export const isRawShadow = (token) => {
	const utility = token.replace(/^!|!$/g, "")
	if (/^(inset-)?shadow(\/\d+)?$/.test(utility)) return true
	const inset = /^inset-shadow-(.+)$/.exec(utility)
	if (inset !== null) return !INSET_SHADOW_TOKENS.has(inset[1])
	const shadow = /^shadow-(.+)$/.exec(utility)
	return shadow !== null && !SHADOW_TOKENS.has(shadow[1])
}

export const isLinkLook = (tokens) =>
	tokens.some((token) => {
		const { variants, utility } = splitToken(token)
		return (
			utility === "underline" ||
			(variants.length === 0 && utility === "text-primary") ||
			(variants.includes("hover") && utility.startsWith("text-"))
		)
	})

export const isRowLook = (tokens) =>
	tokens.some((token) => {
		const { variants, utility } = splitToken(token)
		return variants.includes("hover") && utility.startsWith("bg-")
	})

const RAW_COLOR_PATTERN = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(/
/** A hand-written colour; `url(#id)` points at an SVG definition and is not one. */
export const isRawColor = (text) => RAW_COLOR_PATTERN.test(text.replace(/url\(#[^)]*\)/g, ""))
export const PALETTE =
	/^-?(?:bg|text|border(?:-[xytrblse])?|ring(?:-offset)?|outline|divide|fill|stroke|from|via|to|decoration|caret|accent|placeholder)-(?:(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}|white|black)(?:\/\S+)?$/

/** Text greys and tones that must draw solid. */
export const FADED_TEXT =
	/^text-(?:foreground|foreground-soft|muted-foreground|foreground-subtle|foreground-faint|primary|destructive|destructive-foreground|success|warning|info|severity-(?:trace|debug|info|warn|error|fatal))\/\d+$/

export const rawColorUtility = (utility) => {
	const bracket = utility.indexOf("-[")
	return (bracket !== -1 && isRawColor(utility.slice(bracket))) || PALETTE.test(utility)
}
export const arbitraryType = (utility) =>
	/^text-\[(?:length:)?\d*\.?\d+(?:px|rem|em)\]/.test(utility) ||
	/^(?:leading|tracking)-\[(?!var\()/.test(utility)
export const ARBITRARY_SPACE =
	/^(-?(?:p[xytrblse]?|m[xytrblse]?|gap(?:-[xy])?|space-[xy]))-\[(\d*\.?\d+)(px|rem)\]$/
/** Where kit components come from: the shared Effect UI kit and each app's kit. */
export const KIT_SOURCE = /(?:@maple\/views\/kit\/|^\.\.?\/(?:\.\.\/)*kit\/)/
/**
 * Kit components that own their whole look, by name with a lowercase first letter (`Badge` is
 * `badge`). Wrappers that draw none (`Pressable`, `TruncatedText`, `HStack`, `Typography`) are not
 * checked yet; their className is still layout only.
 */
const LOOK_OWNERS = new Set([
	"avatarFallback",
	"badge",
	"button",
	"card",
	"emptyMessage",
	"emptyTitle",
	"eyebrow",
	"heading",
	"iconButton",
	"inlineCode",
	"linkButton",
	"meter",
	"pageTitle",
	"panel",
	"sectionHeading",
	"separator",
	"sortButton",
	"tableHead",
	"textLink",
])

const TYPE_UTILITY =
	/^(?:text-(?:4xs|3xs|2xs|xs|sm|base|lg|[2-9]?xl)|font-(?:normal|medium|semibold|bold|mono|sans|prose)|tracking-.+|leading-.+|uppercase|lowercase|normal-case|capitalize)$/
const RADIUS_SHADOW_UTILITY = /^(?:rounded(?:-.+)?|shadow-.+)$/
/** `bg-x`, `text-x`, `border-x`, `divide-x`, `ring-x` naming a colour, not a size or side. */
const COLOR_UTILITY =
	/^(?:bg-(?!none$|clip-|origin-|repeat|no-repeat|cover$|contain$|fixed$|local$|scroll$|center$|top$|bottom$|left$|right$|linear-|radial-|conic-|\[)|text-(?!left$|right$|center$|start$|end$|justify$|wrap$|nowrap$|balance$|pretty$|ellipsis$|clip$|\[)|border-(?!\d|[trblxyse]$|[trblxyse]-\d|dashed$|dotted$|solid$|double$|none$|hidden$|collapse$|separate$|spacing)|divide-(?!x$|y$|[xy]-|dashed$|dotted$|solid$)|ring-(?!\d|inset$|offset))[a-z]/

export const isVisualIdentity = (token) => {
	const { utility } = splitToken(token)
	const bare = utility.replace(/^!|!$/g, "")
	return TYPE_UTILITY.test(bare) || RADIUS_SHADOW_UTILITY.test(bare) || COLOR_UTILITY.test(bare)
}

export const lookOwner = (name) =>
	LOOK_OWNERS.has(name) || LOOK_OWNERS.has(`${name.charAt(0).toLowerCase()}${name.slice(1)}`)

/** A raw element whose classes rebuild a kit look → the kit call that draws it. */
export const KIT_LOOKS = [
	{
		kit: "`StatusDot` (kit/StatusDot)",
		element: /^(span|div)$/,
		match: (t) =>
			t.some((x) => /^rounded-(full|dot)$/.test(x)) &&
			t.some((x) => /^size-(1|1\.5|2|2\.5)$/.test(x)) &&
			t.some((x) => x.startsWith("bg-")) &&
			!t.some((x) => /^(absolute|animate-)/.test(x)),
	},
	{
		kit: "`Badge` (kit/Display)",
		element: /^span$/,
		match: (t) =>
			t.some((x) => /^rounded(-|$)/.test(x)) &&
			t.some((x) => x.startsWith("px-")) &&
			t.some((x) => /^text-(3xs|2xs)$/.test(x)) &&
			t.some((x) => /^(bg-|border$)/.test(x)) &&
			// A label floating over a map or chart, or a dashed placeholder, is not a chip.
			!t.some((x) => x === "bg-surface-float" || x === "border-dashed"),
	},
	{
		kit: "`ActionBar` (kit/ActionBar)",
		element: /./,
		match: (t) =>
			t.includes("sticky") &&
			t.some((x) => /^-?bottom-/.test(x)) &&
			t.some((x) => x === "border-t" || x === "shadow-popup"),
	},
	{
		kit: "`DividedList` (kit/Rule)",
		element: /./,
		match: (t) =>
			t.includes("divide-y") && t.includes("border") && t.some((x) => x.startsWith("rounded")),
	},
]

export const MAX_UI_DURATION_MS = 300
const DURATION_UTILITY = /^duration-(?:(\d+)|\[(\d*\.?\d+)(ms|s)\])$/
export const UI_MOTION_SIGNAL =
	/^(?:animate-in|animate-out|transition(?:-(?:opacity|all|transform))?|transition-\[(?:.*(?:opacity|scale|translate|rotate|transform).*)\])$/

export const parseDurationMs = (utility) => {
	const match = DURATION_UTILITY.exec(utility)
	if (match === null) return undefined
	if (match[1] !== undefined) return Number(match[1])
	const value = Number(match[2])
	return match[3] === "s" ? value * 1000 : value
}

const TONES = "primary|destructive|success|warning|info|severity-(?:trace|debug|info|warn|error|fatal)"
const TONE_ALPHA = new RegExp(
	`^-?(?:bg|border(?:-[lrtbxyse])?|ring|outline|divide|fill|stroke|from|via|to|decoration|caret|accent)-(?:${TONES})/(\\d+)$`,
)

const DISABLED_VARIANT = /^(?:group-|peer-|in-|has-)?(?:data-|aria-)?(?:\[)?disabled\]?$/
const HOVER_VARIANT = /^(?:group-|peer-)?(?:hover|active)(?:\/\w+)?$/
const HOVER_EDGE = new RegExp(`^border-(?:ring|foreground|${TONES})(?:\\/\\d+)?$`)
export const tokenChecks = {
	noArbitraryRadius: ({ utility }) =>
		/^rounded(-[a-z]{1,2})?-\[/.test(utility) &&
		utility !== "rounded-[inherit]" &&
		!utility.endsWith("-[inherit]"),
	noTransitionAll: ({ utility }) => utility === "transition-all",
	toneAlphaSteps: ({ utility }) => {
		const match = TONE_ALPHA.exec(utility)
		return match !== null && Number(match[1]) < 50
	},
	trackingTokens: ({ utility }) => /^tracking-(wide|wider|widest)$/.test(utility),
	fontWeightScale: ({ utility }) =>
		/^font-(thin|extralight|light|bold|extrabold|black|\[\d+\])$/.test(utility),
	noOffGridSpacing: ({ utility }) => {
		const match =
			/^-?(?:p[xytrblse]?|m[xytrblse]?|gap(?:-[xy])?|space-[xy]|inset(?:-[xy])?|top|left|right|bottom|start|end)-(\d+\.\d+)$/.exec(
				utility,
			)
		return match !== null && !Number.isInteger(Number(match[1]) * 2)
	},
	disabledOpacity: ({ variants, utility }) => {
		const match = /^opacity-(\d+)$/.exec(utility)
		return (
			match !== null &&
			match[1] !== "64" &&
			match[1] !== "100" &&
			variants.some((v) => DISABLED_VARIANT.test(v))
		)
	},
	hoverEdge: ({ variants, utility }) =>
		HOVER_EDGE.test(utility) && variants.some((v) => HOVER_VARIANT.test(v)),
	surfaceTranslucency: ({ utility }) => /^bg-(background|card|popover|sidebar)\/\d+$/.test(utility),
	noArbitraryZ: ({ utility }) => /^-?z-\[(?!calc\()/.test(utility),
}

export function unknownColorCheck(css) {
	const COLOR_TOKENS = new Set([...css.matchAll(/--color-([a-z0-9-]+)\s*:/g)].map((match) => match[1]))
	for (const keyword of ["transparent", "current", "inherit"]) COLOR_TOKENS.add(keyword)
	/** First segments of the colour tokens (`severity`, `surface`, `chart`): a value starting with one is a colour. */
	const COLOR_ROOTS = new Set([...COLOR_TOKENS].map((name) => name.split("-")[0]))
	const NAME_UTILITY =
		/^-?(?:bg|text|border(?:-[xytblrse])?|ring|outline|divide|fill|stroke|from|via|to|decoration|caret|accent|placeholder)-([a-z][a-z0-9-]*[a-z0-9])(?:\/[\w.[\]]+)?$/

	return ({ utility }) => {
		const match = NAME_UTILITY.exec(utility)
		if (match === null) return false
		const name = match[1]
		return COLOR_ROOTS.has(name.split("-")[0]) && !COLOR_TOKENS.has(name)
	}
}
const COLOR_PROPS = new Set([
	"color",
	"colors",
	"background",
	"background-color",
	"border-color",
	"outline-color",
	"box-shadow",
	"fill",
	"stroke",
	"text-decoration-color",
])

const isInteractive = ({ variants }) => variants.includes("hover") || variants.includes("active")

/** Colour-only properties: a colour never eases, wherever its change comes from. */
const EASED_COLOR_PROPS = new Set([...COLOR_PROPS].filter((prop) => prop !== "box-shadow"))

/** Properties that change a look and move nothing; `opacity` beside a `scale` is a movement. */
const FADED_PROPS = new Set(["opacity", "filter"])
const isHoverFade = ({ variants, utility }) =>
	utility.startsWith("opacity-") && variants.some((v) => HOVER_VARIANT.test(v))

export function checkTransitions(parsed, report) {
	const interactive = parsed.some(isInteractive)
	const hoverFades = parsed.some(isHoverFade)
	parsed.forEach(({ variants, utility }, i) => {
		const list = /^transition-\[([^\]]+)\]$/.exec(utility)
		const props = list === null ? [] : list[1].split(",")
		if (utility === "transition-colors" || props.some((prop) => EASED_COLOR_PROPS.has(prop)))
			report(i, "color")
		else if (
			hoverFades &&
			(utility === "transition-opacity" ||
				(props.length > 0 && props.every((prop) => FADED_PROPS.has(prop))))
		)
			report(i, "fade")
		else if (
			variants.length === 0 &&
			interactive &&
			(utility === "transition" ||
				utility === "transition-shadow" ||
				props.some((prop) => COLOR_PROPS.has(prop)))
		)
			report(i, "bad")
	})
}
export function checkPressed(parsed, report) {
	const root = (utility) => utility.replace(/^-/, "").split("-")[0]
	const roots = new Set(parsed.map(({ variants, utility }) => `${variants.join(":")}|${root(utility)}`))
	// A pressed state written as an arbitrary variant (`[:active,[data-pressed]]:bg-x`) counts.
	const pressedRoots = new Set(
		parsed
			.filter(({ variants }) => variants.some((v) => v.startsWith("[") && v.includes(":active")))
			.map(({ utility }) => root(utility)),
	)
	parsed.forEach(({ variants, utility }, i) => {
		const at = variants.indexOf("hover")
		if (at === -1) return
		const twinVariants = variants.map((v, j) => (j === at ? "active" : v))
		if (roots.has(`${twinVariants.join(":")}|${root(utility)}`) || pressedRoots.has(root(utility))) return
		report(i, [...twinVariants, utility].join(":"))
	})
}
const MAX_BLUR_PX = 20
// Tailwind v4: blur-lg = 16px, blur-xl = 24px, blur-2xl = 40px, blur-3xl = 64px.
const NAMED_OVER_BLUR = /^(?:backdrop-)?blur-(xl|2xl|3xl)$/
const ARBITRARY_BLUR = /^(backdrop-)?blur-\[(\d*\.?\d+)(px|rem)\]$/

export function overBlur(bare) {
	if (NAMED_OVER_BLUR.test(bare)) return true
	const match = ARBITRARY_BLUR.exec(bare)
	if (match === null) return false
	return (match[3] === "rem" ? Number(match[2]) * 16 : Number(match[2])) > MAX_BLUR_PX
}
export const hasUiMotion = (parsed) =>
	parsed.some(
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

const checks = Object.entries(tokenChecks).map(([name, check]) => [
	name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()),
	check,
])
export function checkClasses(value, target, report, unknownColor) {
	if (typeof value !== "string" || !value) return
	const tokens = value.split(/\s+/).filter(Boolean)
	const parts = tokens.map((token) => {
		const { variants, utility } = splitToken(token)
		return { variants, utility: utility.replace(/^!|!$/g, "") }
	})
	const motion = hasUiMotion(parts)
	if (value.includes("transition")) checkTransitions(parts, () => report("instant-state"))
	if (value.includes("hover:")) checkPressed(parts, () => report("hover-needs-active"))
	for (const part of parts) {
		const { utility } = part
		if (unknownColor(part)) report("no-unknown-color-token")
		if (overBlur(utility)) report("max-blur")
		if (rawColorUtility(utility)) report("no-raw-color")
		if (isRawShadow(utility)) report("no-raw-shadow")
		if (FADED_TEXT.test(utility)) report("no-faded-text")
		if (arbitraryType(utility)) report("no-arbitrary-text-size")
		if (ARBITRARY_SPACE.test(utility)) report("no-arbitrary-spacing")
		if (motion && parseDurationMs(utility) > MAX_UI_DURATION_MS) report("max-animation-duration")
		for (const [rule, check] of checks) if (check(part)) report(rule)
	}
	if (!target) return
	if (target === "kit") {
		if (tokens.some(isVisualIdentity)) report("kit-class-layout-only")
		return
	}
	if (target === "a" && (isLinkLook(tokens) || isRowLook(tokens))) report("no-raw-link")
	const plain = tokens.filter((_, i) => parts[i].variants.length === 0)
	if (KIT_LOOKS.some((look) => look.element.test(target) && look.match(plain)))
		report("no-handrolled-kit-look")
}
