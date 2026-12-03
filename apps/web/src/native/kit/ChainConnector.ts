// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { HStack } from "@maple/views/kit/Stack"
import { typographyClass } from "@maple/views/ui/typography.helpers"

// `page/kit/chain-connector` and `page/kit/row-warning` (Effect UI), same markup.

/**
 * The line between two cards of a vertical chain, with a + on it that adds a card there. The +
 * shows while the gap is hovered or holds focus, and always on a touch screen or when `isPinned`.
 */
export const ChainConnector = <M>(
	h: Html.H<M>,
	options: Readonly<{
		/** The + button's id (a focus target) and accessible name; `null` draws the line alone. */
		insert: Readonly<{ id: string; label: string; onClick: M; isPinned?: boolean | undefined }> | null
	}>,
) =>
	h.div.class("group/connector relative flex h-6 justify-center").children(
		h.div.attrs({ class: "h-full w-px bg-border", "aria-hidden": "true" }),
		options.insert !== null &&
			IconButton(
				h,
				{
					label: options.insert.label,
					variant: "outline",
					size: "icon-xs",
					className: cn(
						"absolute top-1/2 -translate-y-1/2",
						options.insert.isPinned !== true &&
							"opacity-0 group-hover/connector:opacity-100 group-active/connector:opacity-100 group-focus-within/connector:opacity-100 pointer-coarse:opacity-100",
					),
				},
				[Icon(h, "PlusIcon")],
			)
				.attr("id", options.insert.id)
				.on("click", options.insert.onClick),
	)

/** A list row's warning: a small glyph and a few words in the warning tone, under the row's name. */
export const RowWarning = <M>(h: Html.H<M>, options: Readonly<{ icon: IconName; text: string }>) =>
	HStack(h, {
		gap: "1.5",
		align: "start",
		shrink: true,
		className: typographyClass({ size: "xs", tone: "warning" }),
	}).children(
		// The glyph sits on the first line when the words wrap.
		Icon(h, options.icon, { size: 14, className: "h-lh shrink-0" }),
		options.text,
	)

/** A row's warnings side by side, wrapping under each other, as `page/kit/row-warning`'s `rowWarnings`. */
export const RowWarnings = <M>(h: Html.H<M>, warnings: ReadonlyArray<View.Content<M>>) =>
	HStack(h, { gap: "3", align: "start", wrap: true, shrink: true, className: "gap-y-0.5" }).children(
		...warnings,
	)
