// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	emptyMessageBorderedStyles,
	emptyMessageDashedStyles,
	emptyMessageFillStyles,
	emptyMessageSizeStyles,
	emptyMessageStyles,
} from "../ui/empty.styles"

// `EmptyMessage` (Effect UI): the compact in-panel "nothing here" line, as `../ui/empty`'s
// `emptyMessage`. The builder comes back for its children.

export type EmptyMessageOptions = Readonly<{
	dashed?: boolean | undefined
	/** A solid frame, for a message in place of a whole table or chart. */
	bordered?: boolean | undefined
	/** The frame on the quieter `border-subtle` hairline. */
	edge?: "default" | "subtle" | undefined
	fill?: keyof typeof emptyMessageFillStyles | undefined
	/** The type size; `xs`, or `sm` in a frame, by default. */
	size?: keyof typeof emptyMessageSizeStyles | undefined
	/** Machine text: a tool or method name in the message. */
	mono?: boolean | undefined
	/** A message that runs to sentences: a looser line. */
	prose?: boolean | undefined
	className?: string | undefined
}>

export const EmptyMessage = <M>(h: Html.H<M>, options: EmptyMessageOptions = {}) =>
	h.div.attrs({
		class: cn(
			emptyMessageStyles,
			options.dashed === true && emptyMessageDashedStyles,
			options.bordered === true && emptyMessageBorderedStyles,
			options.edge === "subtle" && "border-border-subtle",
			options.fill === undefined ? undefined : emptyMessageFillStyles[options.fill],
			options.size === undefined ? undefined : emptyMessageSizeStyles[options.size],
			options.mono === true && "font-mono",
			options.prose === true && "leading-relaxed",
			options.className,
		),
		"data-slot": "empty-message",
	})
