// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import type { VariantProps } from "@maple/ui/lib/variants"
import { bubbleContentStyles, bubbleGroupStyles, bubbleVariants } from "../ui/bubble.styles"

// `Bubble` (Effect UI): a chat bubble, its content and its group, as the chat thread. Each returns
// its builder: the caller adds the children.

export type BubbleVariant = NonNullable<VariantProps<typeof bubbleVariants>["variant"]>

export const BubbleGroup = <M>(h: Html.H<M>, className?: string) =>
	h.div.attrs({ "data-slot": "bubble-group", class: cn(bubbleGroupStyles, className) })

export type BubbleOptions = Readonly<{
	variant?: BubbleVariant | undefined
	align?: "start" | "end" | undefined
	className?: string | undefined
}>

/** One chat bubble: the user's turn or a quoted reply. */
export const Bubble = <M>(h: Html.H<M>, options: BubbleOptions = {}) => {
	const variant = options.variant ?? "default"
	return h.div.attrs({
		"data-slot": "bubble",
		"data-variant": variant,
		"data-align": options.align ?? "start",
		class: cn(bubbleVariants({ variant }), options.className),
	})
}

export const BubbleContent = <M>(h: Html.H<M>, className?: string) =>
	h.div.attrs({ "data-slot": "bubble-content", class: cn(bubbleContentStyles, className) })
