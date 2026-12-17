import * as Arr from "effect/Array"

// Framework-free state, ids and helpers the Effect UI kit reads.

// One icon tree drawn as an `<svg>`, with no import of the icon registry: a bundle that draws a
// few named trees (the landing nav, a button's spinner) never carries every icon. `icon` (./icon)
// is the lookup by name, which does.

/** In an icon tree: the attribute value that takes the drawn `size`. */
export const ICON_SIZE_MARK = "7777"
/** In an icon tree: the attribute value that takes the call site's class. */
export const ICON_CLASS_MARK = "__icon_class__"
/** In an icon tree: where an icon's own `useId` (a gradient id) goes. */
export const ICON_ID_MARK = "__icon_id__"

export type IconTag =
	| "svg"
	| "path"
	| "g"
	| "line"
	| "circle"
	| "rect"
	| "polyline"
	| "polygon"
	| "ellipse"
	| "defs"
	| "linearGradient"
	| "stop"
	| "radialGradient"

export type IconNode = readonly [IconTag, ReadonlyArray<readonly [string, string]>, ReadonlyArray<IconNode>]

/** A 24px outline icon. Keep each stroke separate so overlapping square caps render as drawn. */
export const strokeIcon = (...paths: ReadonlyArray<string>): IconNode => [
	"svg",
	[
		["xmlns", "http://www.w3.org/2000/svg"],
		["viewBox", "0 0 24 24"],
		["width", ICON_SIZE_MARK],
		["height", ICON_SIZE_MARK],
		["class", ICON_CLASS_MARK],
		["fill", "none"],
		["aria-hidden", "true"],
	],
	Arr.map(paths, (d): IconNode => [
		"path",
		[
			["d", d],
			["stroke", "currentColor"],
			["stroke-width", "2"],
			["stroke-linecap", "square"],
		],
		[],
	]),
]
