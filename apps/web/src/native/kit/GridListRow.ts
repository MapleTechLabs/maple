// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { ROW_FOCUSED_CLASS, rowFocusAttributes } from "@maple/views/kit/RowFocus"

/**
 * One `<li>` of a bordered grid list (Effect UI), as `page/kit/grid-list-row`: padded, tinted on
 * hover and press, positioned so a stretched row link covers it. `isFocused` marks the list
 * page's keyboard-focused row. Chain the row's own attributes on what it returns.
 */
export const GridListRow = <M>(
	h: Html.H<M>,
	options: Readonly<{ key: string; grid: string; isFocused?: boolean | undefined }>,
	children: ReadonlyArray<View.Content<M>>,
) =>
	h.li
		.key(options.key)
		.class(
			cn(
				options.grid,
				ROW_FOCUSED_CLASS,
				"relative px-4 py-3 hover:bg-surface-sunken active:bg-surface-sunken",
			),
		)
		.attrs(rowFocusAttributes(options.isFocused))
		.children(...children)
