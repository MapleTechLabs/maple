import { cx, type ClassValue } from "./variants"
import { extendTailwindMerge } from "tailwind-merge"

// Custom tokens (tokens.css) the merge can't guess: text-ui would merge as a color, and a
// rounded-md-inset would survive the radius a caller overrides it with.
const twMerge = extendTailwindMerge({
	extend: {
		theme: {
			text: ["ui", "title", "figure", "code"],
			tracking: ["overline", "caption", "figure"],
			radius: [
				"2xl-inset",
				"2xs",
				"cell",
				"dot",
				"lg-inset",
				"md-inset",
				"sm-inset",
				"thumb-press",
				"xl-inset",
			],
		},
	},
})

export function cn(...inputs: ClassValue[]) {
	return twMerge(cx(inputs))
}
