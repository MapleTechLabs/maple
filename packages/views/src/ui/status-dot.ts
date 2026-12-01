import { cn } from "@maple/ui/lib/utils"
import { statusDotVariants } from "./status-dot.styles"
import type { VariantProps } from "@maple/ui/lib/variants"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"

// `StatusDot`: a small static status dot in one of the kit's tones, decorative beside a label.

export type StatusDotOptions<Message = never> = VariantProps<typeof statusDotVariants> &
	Readonly<{
		className?: string | undefined
		/** Props spread after the defaults (`aria-hidden={false}` with a label for a meaningful dot). */
		attributes?: ReadonlyArray<Attribute<Message>>
	}>

/** A static, decorative status dot. */
export const statusDot = <Message>(h: HtmlBuilder<Message>, options: StatusDotOptions<Message> = {}): Html =>
	h.span([
		h.AriaHidden(true),
		h.Class(cn(statusDotVariants({ tone: options.tone, size: options.size }), options.className)),
		h.DataAttribute("slot", "status-dot"),
		...(options.attributes ?? []),
	])
