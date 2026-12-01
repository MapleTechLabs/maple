// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import type { StatusDotOptions as FoldkitStatusDotOptions } from "../ui/status-dot"
import { statusDotVariants } from "../ui/status-dot.styles"

// `StatusDot` (Effect UI): a small static status dot in one of the kit's tones, decorative beside a
// label, as `../ui/status-dot` draws it.

export type StatusDotOptions = Omit<FoldkitStatusDotOptions, "attributes">

/** A decorative dot; chain `.attrs({ "aria-hidden": "false", "aria-label": ... })` for a meaningful one. */
export const StatusDot = <M>(h: Html.H<M>, options: StatusDotOptions = {}) =>
	h.span.attrs({
		"aria-hidden": "true",
		class: cn(statusDotVariants({ tone: options.tone, size: options.size }), options.className),
		"data-slot": "status-dot",
	})
