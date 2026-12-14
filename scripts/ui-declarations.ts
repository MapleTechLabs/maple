import list from "postcss/lib/list"
import { Array as Arr, Number as Num, String as Str } from "effect"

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
const tooSlow = (value: string) => {
	const parts = list.space(value)
	if (parts.includes("infinite")) return false
	const duration = Arr.findFirst(parts, (part) => /^(?:\d*\.)?\d+m?s$/.test(part))
	if (duration._tag === "None") return false
	const time = duration.value
	return Number.parseFloat(time) > (Str.endsWith("ms")(time) ? 300 : 0.3)
}

const WEIGHT = /^(?:bold|bolder|lighter|\d+(?:\.\d+)?)$/i
const invalidWeight = (part: string) => WEIGHT.test(part) && !["400", "500", "600"].includes(part)

export function checkDeclaration(
	prop: string,
	value: string,
	mask: boolean,
	counts: string[] | undefined,
	report: (rule: string, message: string) => void,
) {
	for (const [color] of value.replace(OPAQUE, " ").matchAll(COLOR)) {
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
						{ length: Num.ReducerMax.combine(counts.length, durations.length) },
						(_, index) =>
							counts[Num.remainder(index, counts.length)] !== "infinite" &&
							tooSlow(durations[Num.remainder(index, durations.length)] ?? ""),
					).some(Boolean)
				: Arr.some(durations, tooSlow)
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
		Arr.some(list.space(value.split("/")[0] ?? ""), invalidWeight)
	)
		report("font-weight-scale", "Use normal, medium or semibold type")
}
