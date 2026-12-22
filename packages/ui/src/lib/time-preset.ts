import { String as Str, Option } from "effect"

// Labels for relative time range shorthands ("15m", "24h", "1mo"), shared by the dashboard and Maple Local.

const UNIT_LABELS = new Map<string, readonly [string, string]>([
	["m", ["minute", "minutes"]],
	["h", ["hour", "hours"]],
	["d", ["day", "days"]],
	["w", ["week", "weeks"]],
	["mo", ["month", "months"]],
])

/**
 * "15m" is "Last 15 minutes", "1h" "Last hour", "1w" "Last 7 days" (the window "7d" names) and "1mo",
 * a calendar month, "Last month". "1d" starts at midnight, so it is "Today". Anything else is itself.
 */
export const presetLabel = (shorthand: string): string => {
	const trimmed = Str.toLowerCase(Str.trim(shorthand))
	if (trimmed === "today" || trimmed === "1d") return "Today"
	if (trimmed === "1w") return "Last 7 days"
	const matched = Str.match(/^(\d+)(mo|m|h|d|w)$/)(trimmed)
	if (Option.isNone(matched)) return shorthand
	const match = matched.value
	const amount = Number.parseInt(match[1] ?? "0", 10)
	const [singular, plural] = UNIT_LABELS.get(match[2] ?? "") ?? [match[2] ?? "", match[2] ?? ""]
	return amount === 1 ? `Last ${singular}` : `Last ${amount} ${plural}`
}

/** The span a preset names, for "vs previous …" copy: "1mo" is "month", "2w" is "2 weeks". */
export const presetSpanLabel = (shorthand: string): string => {
	const label = presetLabel(shorthand)
	if (label === "Today") return "day"
	return Str.startsWith("Last ")(label) ? Str.slice("Last ".length)(label) : label
}
