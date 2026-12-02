import { cn } from "@maple/ui/lib/utils"
import { statusDotVariants } from "./status-dot.styles"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { type StatusDotBaseOptions } from "./status-dot.helpers"
export { type StatusDotBaseOptions } from "./status-dot.helpers"

export type StatusDotOptions<Message = never> = StatusDotBaseOptions &
	Readonly<{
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
