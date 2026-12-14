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
	const parts = list.space(value)
	if (parts.includes("infinite")) return false
	const time = parts.find((part) => /^(?:\d*\.)?\d+m?s$/.test(part))
	if (time === undefined) return false
	return Number.parseFloat(time) > (time.endsWith("ms") ? 300 : 0.3)
}

const WEIGHT = /^(?:bold|bolder|lighter|\d+(?:\.\d+)?)$/i
const invalidWeight = (part) => WEIGHT.test(part) && !["400", "500", "600"].includes(part)

export function checkDeclaration(prop, value, mask, counts, report) {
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
	if (/^(?:animation|transition)(?:-duration)?$/.test(prop)) {
		const durations = list.comma(value)
		// CSS repeats the shorter list when one duration or count applies to multiple animations.
		const slow =
			counts !== undefined && counts.length > 0
				? Array.from(
						{ length: Math.max(counts.length, durations.length) },
						(_, index) =>
							counts[index % counts.length] !== "infinite" &&
							tooSlow(durations[index % durations.length] ?? ""),
					).some(Boolean)
				: durations.some(tooSlow)
		if (slow) report("max-animation-duration", `Keep UI motion at or below 300ms (${prop}: ${value})`)
	}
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
				const previous = entries.findIndex(([prop]) => prop === key)
				if (previous >= 0) entries.splice(previous, 1)
				if (text.includes("\0")) continue
			}
			if (value !== "" && !libraryValue?.(key, value)) entries.push([key, value])
		}
	} else if (typeof style === "object") {
		for (const key of Object.keys(style)) {
			const value = Object.getOwnPropertyDescriptor(style, key)?.value
			if ((typeof value === "string" && value !== "") || typeof value === "number")
				entries.push([
					key.startsWith("--") ? key : key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()),
					String(value),
				])
		}
	}
	let counts
	for (const [key, value] of entries) {
		if (key === "animation-iteration-count") counts = list.comma(value.toLowerCase())
		if (key === "animation") counts = undefined
	}
	for (const [key, value] of entries) {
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
		checkDeclaration(
			key,
			value,
			MASK_PROPERTIES.has(key),
			key === "animation-duration" ? counts : undefined,
			report,
		)
	}
}
