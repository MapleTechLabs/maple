// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { spinnerStyles } from "../ui/spinner.styles"
import { Icon } from "./Icon"

// `Spinner` (Effect UI): the loader glyph, spinning, as a status, as `../ui/spinner` draws it.

export const Spinner = <M>(
	h: Html.H<M>,
	className?: string,
	size?: number,
	/** Leave it in the accessibility tree: the only loading cue in a menu that has no other status. */
	isAnnounced = false,
) => {
	const glyph = Icon(h, "LoaderIcon", { size, className: cn(spinnerStyles, className) }).attrs({
		"aria-label": "Loading",
		role: "status",
	})
	return isAnnounced ? glyph : glyph.attr("aria-hidden", "true")
}
