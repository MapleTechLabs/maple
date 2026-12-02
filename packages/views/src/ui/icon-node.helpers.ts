// The framework-free part of `./icon-node`: what Effect UI code takes from it.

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
