// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

// A table's empty row content (Effect UI), as `page/kit/data-table`'s `dataTableEmpty`: the line,
// an optional description, and a Clear button when filters emptied it.

export type DataTableEmptyOptions<M> = Readonly<{
	description?: string | undefined
	onClear?: M | undefined
	clearLabel?: string | undefined
}>

export const DataTableEmpty = <M>(
	h: Html.H<M>,
	children: ReadonlyArray<View.Content<M> | string>,
	options: DataTableEmptyOptions<M> = {},
) =>
	options.onClear === undefined && options.description === undefined
		? EmptyMessage(h, { className: "py-12" }).children(children)
		: EmptyMessage(h, { className: "py-12" }).children(
				VStack(h, { gap: "3", align: "center" }).children(
					VStack(h, { gap: "1", align: "center" }).children(
						Typography(h, { tone: "soft", as: "p" }).children(children),
						options.description !== undefined && h.p.children(options.description),
					),
					options.onClear !== undefined &&
						Button(h, { variant: "outline", size: "sm" }, [
							options.clearLabel ?? "Clear filters",
						]).on("click", options.onClear),
				),
			)
