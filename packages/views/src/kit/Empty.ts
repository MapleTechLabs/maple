// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	emptyContentStyles,
	emptyDescriptionStyles,
	emptyHeaderStyles,
	emptyMediaStackLeftStyles,
	emptyMediaStackRightStyles,
	emptyMediaStyles,
	emptyMediaVariants,
	emptyMessageBorderedStyles,
	emptyMessageDashedStyles,
	emptyMessageFillStyles,
	emptyMessageSizeStyles,
	emptyMessageStyles,
	emptyStyles,
	emptyTitleStyles,
} from "./empty.styles"
import { Option } from "effect"

// The Empty state (Effect UI): a centred media, title, description and content stack, as
// `../ui/empty`. Each part returns its builder: the caller adds the children.

const part =
	(styles: string, slot: string) =>
	<M>(h: Html.H<M>, className?: string) =>
		h.div.attrs({ class: cn(styles, className), "data-slot": slot })

export const Empty = part(emptyStyles, "empty")
export const EmptyHeader = part(emptyHeaderStyles, "empty-header")
export const EmptyTitle = part(cn(emptyTitleStyles, "font-prose"), "empty-title")
export const EmptyDescription = part(cn(emptyDescriptionStyles, "font-prose"), "empty-description")
export const EmptyContent = part(emptyContentStyles, "empty-content")

/** `EmptyMedia`; the `icon` variant stacks two tilted frames behind the icon tile. The tile is the hole. */
export const EmptyMedia = <M>(
	h: Html.H<M>,
	options: Readonly<{ variant?: "default" | "icon" | undefined; className?: string | undefined }> = {},
) => {
	const variant = options.variant ?? "default"
	const media = cn(emptyMediaVariants({ className: options.className, variant }))
	return h.div.class(media).forward((tile) =>
		h.div
			.attrs({
				class: cn(emptyMediaStyles, options.className),
				"data-slot": "empty-media",
				"data-variant": variant,
			})
			.children(
				variant === "icon" &&
					h.div.attrs({ "aria-hidden": "true", class: cn(media, emptyMediaStackLeftStyles) }),
				variant === "icon" &&
					h.div.attrs({ "aria-hidden": "true", class: cn(media, emptyMediaStackRightStyles) }),
				tile,
			),
	)
}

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

/** `EmptyMessage`: one quiet line in place of a list or a section's rows. The caller adds the text. */
export const EmptyMessage = <M>(h: Html.H<M>, options: EmptyMessageOptions = {}) =>
	h.div.attrs({
		class: cn(
			emptyMessageStyles,
			options.dashed === true && emptyMessageDashedStyles,
			options.bordered === true && emptyMessageBorderedStyles,
			options.edge === "subtle" && "border-border-subtle",
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(options.fill), (fill) => emptyMessageFillStyles[fill]),
			),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(options.size), (size) => emptyMessageSizeStyles[size]),
			),
			options.mono === true && "font-mono",
			options.prose === true && "leading-relaxed",
			options.className,
		),
		"data-slot": "empty-message",
	})
