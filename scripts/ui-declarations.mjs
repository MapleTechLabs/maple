import list from "postcss/lib/list"

export const MASK_PROPERTIES = new Set(["mask", "mask-image", "-webkit-mask", "-webkit-mask-image"])
const MASK_BLACK = /^(?:#000(?:000)?|black|rgba?\(\s*0\s+0\s+0\s*\/[^)]*\))$/i

const NAMED =
	"black|white|red|green|blue|gray|grey|yellow|orange|purple|pink|navy|teal|silver|maroon|olive|lime|aqua|fuchsia|cyan|magenta|brown|gold|indigo|violet"
/** A hex colour, a colour function call, or a named colour as a whole word. */
const COLOR = new RegExp(
	`#[0-9a-f]{3,8}\\b|\\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\\((?:[^()]|\\([^()]*\\))*\\)|(?<![\\w-])(?:${NAMED})(?![\\w-])`,
	"gi",
)

// A URL or quoted string is opaque, even when it contains a colour name or a fragment id.
const OPAQUE =
	/(?:url\(\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:\\.|[^)\\])*)\s*\)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi

// In each transition or animation the first time is the duration. The second is the delay.
// PostCSS keeps timing functions such as cubic-bezier(...) together when splitting the list.
const tooSlow = (value) => {
	const parts = list.space(value.toLowerCase())
	const time = parts.find((part) => /^(?:\d*\.)?\d+m?s$/.test(part))
	if (time === undefined) return false
	return Number.parseFloat(time) > (time.endsWith("ms") ? 300 : 0.3)
}

// Resolve each animation longhand independently within one declaration block.
// A shorthand resets all three, including omitted iteration counts (one play).
export class AnimationTiming {
	add(decl) {
		const prop = decl.prop.toLowerCase()
		const winner = (current) => (current?.important && !decl.important ? current : decl)
		if (prop === "animation" || prop === "animation-duration") this.duration = winner(this.duration)
		if (prop === "animation" || prop === "animation-iteration-count")
			this.iterations = winner(this.iterations)
		if (prop === "animation" || prop === "animation-name") this.names = winner(this.names)
	}

	tooSlow(decl) {
		if (decl !== this.duration) return false
		const durations = list.comma(decl.value)
		const counts = list.comma(this.iterations?.value.toLowerCase() ?? "1")
		// CSS repeats shorter lists and drops extra entries after the last animation.
		const length = this.names
			? list.comma(this.names.value).length
			: Math.max(durations.length, counts.length)
		for (let i = 0; i < length; i++) {
			const count = counts[i % counts.length] ?? ""
			if (!list.space(count).includes("infinite") && tooSlow(durations[i % durations.length] ?? ""))
				return true
		}
		return false
	}
}

const WEIGHT = /^(?:bold|bolder|lighter|\d+(?:\.\d+)?)$/i
const invalidWeight = (part) => WEIGHT.test(part) && !["400", "500", "600"].includes(part)

export function checkDeclaration(decl, mask, timing, report) {
	const prop = decl.prop.toLowerCase()
	const value = decl.value
	const visible = value.replace(OPAQUE, " ")
	// A zero-sized container or missing sample can yield invalid geometry. Check
	// it before CSSOM discards the assignment and leaves a stale value behind.
	if (/(?:^|[\s,(])-?(?:NaN|Infinity|undefined)(?:%|px|em|rem|vh|vw|deg|ms|s)?(?=$|[\s,)])/i.test(visible))
		report("invalid-style-number", "Use a finite CSS value for measurements and data")
	for (const [color] of visible.matchAll(COLOR)) {
		if (mask && MASK_BLACK.test(color)) continue
		if (/^\w+\(\s*from\s/.test(color)) continue
		report("no-raw-color", `Use a colour token for ${color}`)
	}
	if (timing?.tooSlow(decl) || (/^transition(?:-duration)?$/.test(prop) && list.comma(value).some(tooSlow)))
		report("max-animation-duration", `Keep UI motion at or below 300ms (${prop}: ${value})`)
	if (prop === "box-shadow" && !/^(?:none|inherit|initial|unset|var\(--[\w-]+\))$/.test(value))
		report("no-raw-shadow", "Use a shadow token for box-shadow")
	if (/^border(?:-[a-z]+-[a-z]+)?-radius$/.test(prop) && /(?:^|\s|\/)\d*\.?\d+(?:[a-z]+\b|%)/i.test(value))
		report("no-arbitrary-radius", "Use a radius token for corners")
	if (prop === "letter-spacing" && /^-?(?:\d*\.)?\d+[a-z]+$/i.test(value))
		report("tracking-tokens", "Use a tracking token for letter-spacing")
	// A unitless number after the slash is line height, not weight.
	if (
		(prop === "font-weight" || prop === "font") &&
		list.space(value.split("/")[0] ?? "").some(invalidWeight)
	)
		report("font-weight-scale", "Use normal, medium or semibold type")
}

export function checkInline(style, report, { partial = false, libraryValue } = {}) {
	if (!style) return
	const entries = []
	if (typeof style === "string") {
		for (const text of list.split(style, [";"], false)) {
			const colon = text.indexOf(":")
			if (colon <= 0) continue
			const key = text.slice(0, colon).trim().toLowerCase()
			const value = text.slice(colon + 1).trim()
			if (partial) {
				// The static evaluator flattens object spreads into declaration lists.
				// A later field replaces the earlier value, including a reset.
				const previous = entries.findIndex((entry) => entry.prop === key)
				if (previous >= 0) entries.splice(previous, 1)
				if (text.includes("\0")) continue
			}
			if (value !== "" && !libraryValue?.(key, value)) entries.push({ prop: key, value })
		}
	} else if (typeof style === "object") {
		for (const key of Object.keys(style)) {
			const value = Object.getOwnPropertyDescriptor(style, key)?.value
			if ((typeof value === "string" && value !== "") || typeof value === "number")
				entries.push({
					prop: key.startsWith("--") ? key : key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()),
					value: String(value),
				})
		}
	}
	let timing
	for (const decl of entries) {
		if (!decl.prop.startsWith("animation")) continue
		decl.important = /!\s*important\s*$/i.test(decl.value)
		if (decl.important) decl.value = decl.value.slice(0, decl.value.lastIndexOf("!")).trim()
		timing ??= new AnimationTiming()
		timing.add(decl)
	}
	for (const decl of entries) {
		const { prop: key, value } = decl
		// Literal colour data displayed by a picker, a chart or a public page preview.
		if (
			key === "--model-brand" &&
			/^(?:#[0-9a-f]{6}|light-dark\(#[0-9a-f]{6}, #[0-9a-f]{6}\))$/i.test(value)
		)
			continue
		if (
			/^--(?:color-picker-(?:color|hue)|series-ink|series-color|preview-(?:bg|fg|line|card|primary|muted|ok|degraded))$/.test(
				key,
			) &&
			/^(?:#[0-9a-f]{3,8}|(?:oklch|rgb|rgba)\([\d.,% /]+\))$/i.test(value)
		)
			continue
		checkDeclaration(decl, MASK_PROPERTIES.has(key), timing, report)
	}
}
