// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Vercel tables' rows (Effect UI), as `page/infra-integrations/vercel/view-parts`' `pickableRow`. */
import { HStack } from "@maple/views/kit/Stack"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Pressable } from "@maple/views/kit/Pressable"
import { ROW_CLASS } from "../model/vercel/view-parts"
import { ROW_LINK_CLASS } from "../../../kit/DataTable"

/** A row that narrows the page to its value when clicked: whether it is the picked one, and its Message. */
export type RowPick<M> = Readonly<{ isSelected: boolean; onClick: M }>

/**
 * A table row; with `pick`, a toggle that narrows the page's charts to it (the web analytics
 * breakdowns' behaviour), marked with the selection lane while picked.
 */
export const PickableRow = <M>(
	h: Html.H<M>,
	options: Readonly<{ key: string; pick?: RowPick<M> | undefined; className?: string | undefined }>,
	children: ReadonlyArray<View.Content<M> | null>,
) =>
	options.pick === undefined
		? HStack(h, { gap: "4", className: cn(ROW_CLASS, options.className) })
				.key(options.key)
				.children(...children)
		: Pressable(h, {
				isSelected: options.pick.isSelected,
				selectedLane: options.pick.isSelected,
				className: cn(ROW_LINK_CLASS, "w-full text-left", options.className),
			})
				.key(options.key)
				.on("click", options.pick.onClick)
				.children(...children)
