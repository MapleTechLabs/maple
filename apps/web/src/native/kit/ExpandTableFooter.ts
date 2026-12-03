// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

/**
 * The foot of a capped table card (Effect UI), as `page/kit/expand-table-footer`: "Expand table"
 * and the row count, one click target that opens the whole table in a dialog.
 */
export const ExpandTableFooter = <M>(
	h: Html.H<M>,
	options: Readonly<{
		onClick: M
		/** The rows the dialog will show, with their noun: "42 queries". */
		count: string
	}>,
) =>
	Pressable(h, {
		className:
			"flex w-full items-center justify-between gap-2 rounded-b-md px-4 py-2 text-2xs text-muted-foreground hover:bg-surface-sunken active:bg-surface-sunken hover:text-foreground active:text-foreground focus-visible:bg-surface-sunken focus-visible:outline-none",
	})
		.on("click", options.onClick)
		.children(
			HStack(h, { gap: "1.5", as: "span" }).children(
				Icon(h, "MaximizeIcon", { size: 12 }),
				"Expand table",
			),
			Typography(h, { numeric: true }).children(options.count),
		)
