import { cn } from "@maple/ui/lib/utils"
import { Option } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { icon } from "./icon"
import {
	COMPACT_SEARCH_INPUT,
	COMPACT_SEARCH_FRAME,
	COMPACT_SEARCH_CLEAR,
} from "./compact-search-input.helpers"
export {
	COMPACT_SEARCH_INPUT,
	COMPACT_SEARCH_FRAME,
	COMPACT_SEARCH_CLEAR,
} from "./compact-search-input.helpers"

// `CompactSearchInput`: a 24px mono filter field (magnifier, search input, clear button) for a
// panel toolbar. `searchInput` is the full-size control; this one sits beside table tabs.

export type CompactSearchInputOptions<M> = Readonly<{
	value: string
	placeholder?: string
	ariaLabel: string
	onInput: (value: string) => M
	onClear: M
	/** Enter in the field: for a field that applies its value rather than filtering as you type. */
	onEnter?: M
	clearLabel?: string
	className?: string
}>

export const compactSearchInput = <M>(h: HtmlBuilder<M>, options: CompactSearchInputOptions<M>): Html =>
	h.label(
		[h.Class(cn(COMPACT_SEARCH_FRAME, options.className))],
		[
			icon(h, "MagnifierIcon", { size: 12, className: "shrink-0 text-muted-foreground" }),
			h.input([
				h.Type("search"),
				h.Value(options.value),
				h.OnInput(options.onInput),
				...(options.onEnter === undefined
					? []
					: [
							h.OnKeyDownPreventDefault((key) =>
								key === "Enter" && options.onEnter !== undefined
									? Option.some(options.onEnter)
									: Option.none(),
							),
						]),
				...(options.placeholder === undefined ? [] : [h.Placeholder(options.placeholder)]),
				h.AriaLabel(options.ariaLabel),
				h.Class(COMPACT_SEARCH_INPUT),
			]),
			...(options.value === ""
				? []
				: [
						h.button(
							[
								h.Type("button"),
								h.AriaLabel(options.clearLabel ?? "Clear filter"),
								h.OnClick(options.onClear),
								h.Class(COMPACT_SEARCH_CLEAR),
							],
							[icon(h, "XmarkIcon")],
						),
					]),
		],
	)
