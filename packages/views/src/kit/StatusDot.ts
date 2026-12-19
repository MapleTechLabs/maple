import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { statusDotVariants } from "./status-dot.styles"
import type { VariantProps } from "@maple/ui/lib/variants"
// `StatusDot` (Effect UI): a small static status dot in one of the kit's tones, decorative beside a
// label, as `../ui/status-dot` draws it.

// `StatusDot`: a small static status dot in one of the kit's tones, decorative beside a label.

type StatusDotBaseOptions = VariantProps<typeof statusDotVariants> &
	Readonly<{
		className?: string | undefined
	}>

export type StatusDotOptions = StatusDotBaseOptions

/** A decorative dot; chain `.attrs({ "aria-hidden": "false", "aria-label": ... })` for a meaningful one. */
export const StatusDot = <M>(h: Html.H<M>, options: StatusDotOptions = {}) =>
	h.span.attrs({
		"aria-hidden": "true",
		class: cn(statusDotVariants({ tone: options.tone, size: options.size }), options.className),
		"data-slot": "status-dot",
	})
