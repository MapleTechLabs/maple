import { Number as Num, Option, Schema, Array as Arr, String as Str } from "effect"

// Log stream navigation, virtual rows and pinned column labels.

const GENERIC_SEGMENTS = new Set(["name", "id", "value", "type"])

/** A pinned key split around its naming segment: the last one that is not generic, so `deployment.environment.name` names "environment". */
export const pinnedColumnParts = (
	key: string,
): Readonly<{ prefix: string; label: string; suffix: string }> => {
	const segments = Arr.filter(Str.split(".")(key), (segment) => segment !== "")
	const at = Option.getOrElse(
		Arr.findLastIndex(segments, (segment) => !GENERIC_SEGMENTS.has(Str.toLowerCase(segment))),
		() => Num.decrement(segments.length),
	)
	if (at < 0) return { prefix: "", label: key, suffix: "" }
	const prefix = Arr.join(segments.slice(0, at), ".")
	const suffix = Arr.join(segments.slice(Num.increment(at)), ".")
	return {
		prefix: prefix === "" ? "" : `${prefix}.`,
		label: segments[at] ?? key,
		suffix: suffix === "" ? "" : `.${suffix}`,
	}
}

/** A row of the virtual window: its index and offset. */
export const VirtualRow = Schema.Struct({ index: Schema.Number, start: Schema.Number })
export type VirtualRow = typeof VirtualRow.Type

export const NavigationKey = Schema.Literals(["Next", "Previous", "Open", "Expand", "Collapse", "Clear"])
export type NavigationKey = typeof NavigationKey.Type
