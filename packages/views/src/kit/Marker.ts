// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import type { MarkerVariant } from "../ui/marker"
import { markerContentStyles, markerIconStyles, markerVariants } from "../ui/marker.styles"

// `Marker` (Effect UI): an inline event marker in a timeline or thread, as `../ui/marker`.
// Each returns its root builder: the caller adds the children.

export type { MarkerVariant } from "../ui/marker"

export type MarkerOptions = Readonly<{
	variant?: MarkerVariant | undefined
	className?: string | undefined
	/** `"status"` for a live marker ("Thinking…") a screen reader announces. */
	role?: Html.AriaRole | undefined
}>

/** The marker row. */
export const Marker = <M>(h: Html.H<M>, options: MarkerOptions = {}) => {
	const variant = options.variant ?? "default"
	return h.div.attrs({
		class: cn(markerVariants({ variant, className: options.className })),
		"data-slot": "marker",
		"data-variant": variant,
		role: options.role,
	})
}

/** The marker's leading glyph, hidden from screen readers. */
export const MarkerIcon = <M>(h: Html.H<M>, className?: string) =>
	h.span.attrs({
		"data-slot": "marker-icon",
		"aria-hidden": "true",
		class: cn(markerIconStyles, className),
	})

/** The marker's text. */
export const MarkerContent = <M>(h: Html.H<M>, className?: string) =>
	h.span.attrs({ "data-slot": "marker-content", class: cn(markerContentStyles, className) })
