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
import type { Html, HtmlBuilder } from "foldkit/html"

// The Empty state: a centred media, title, description and content stack.

type Children = ReadonlyArray<Html | string>

const part =
	(styles: string, slot: string) =>
	<M>(h: HtmlBuilder<M>, children: Children, className?: string): Html =>
		h.div([h.Class(cn(styles, className)), h.DataAttribute("slot", slot)], children)

export const empty = part(emptyStyles, "empty")
export const emptyHeader = part(emptyHeaderStyles, "empty-header")
export const emptyTitle = part(cn(emptyTitleStyles, "font-prose"), "empty-title")
export const emptyDescription = part(cn(emptyDescriptionStyles, "font-prose"), "empty-description")
export const emptyContent = part(emptyContentStyles, "empty-content")

/** `EmptyMedia`; the `icon` variant stacks two tilted frames behind the icon tile. */
export const emptyMedia = <M>(
	h: HtmlBuilder<M>,
	options: { readonly variant?: "default" | "icon"; readonly className?: string },
	children: Children,
): Html => {
	const variant = options.variant ?? "default"
	const media = cn(emptyMediaVariants({ className: options.className, variant }))
	const stacked =
		variant === "icon"
			? [
					h.div([h.AriaHidden(true), h.Class(cn(media, emptyMediaStackLeftStyles))]),
					h.div([h.AriaHidden(true), h.Class(cn(media, emptyMediaStackRightStyles))]),
				]
			: []
	return h.div(
		[
			h.Class(cn(emptyMediaStyles, options.className)),
			h.DataAttribute("slot", "empty-media"),
			h.DataAttribute("variant", variant),
		],
		[...stacked, h.div([h.Class(media)], children)],
	)
}

/** The compact in-panel "nothing here" line; `dashed` frames it as a placeholder box. */
export const emptyMessage = <M>(
	h: HtmlBuilder<M>,
	options: {
		readonly dashed?: boolean
		/** A solid frame, for a message in place of a whole table or chart. */
		readonly bordered?: boolean
		/** The frame on the quieter `border-subtle` hairline. */
		readonly edge?: "default" | "subtle"
		readonly fill?: keyof typeof emptyMessageFillStyles
		/** The type size; `xs`, or `sm` in a frame, by default. */
		readonly size?: keyof typeof emptyMessageSizeStyles
		/** Machine text: a tool or method name in the message. */
		readonly mono?: boolean
		/** A message that runs to sentences: a looser line. */
		readonly prose?: boolean
		readonly className?: string
	},
	children: Children,
): Html =>
	h.div(
		[
			h.Class(
				cn(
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
			),
			h.DataAttribute("slot", "empty-message"),
		],
		children,
	)

/** The frame a page body's empty or filtered-empty state sits in: a dashed placeholder box, or a solid one
 * for a first-run explainer. Pass it as `empty`'s or `filteredEmpty`'s className. */
export const emptyFrameClass = (variant: "dashed" | "solid", className?: string): string =>
	cn("rounded-md border", variant === "dashed" ? "border-dashed md:py-14" : "md:py-16", className)
