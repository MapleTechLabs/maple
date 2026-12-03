// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	listRowBodyStyles,
	listRowLeadingStyles,
	listRowMetaStyles,
	listRowMetaWrapStyles,
	listRowTitleStyles,
	listRowTrailingStyles,
	listRowVariants,
	rowSelectedClass,
} from "../ui/list-row.styles"
import { rowFocusAttributes } from "./RowFocus"

// `ListRow` (Effect UI): the standard list row (icon, title, meta, trailing) with the selection
// lane, as `../ui/list-row`. A link with `href`, a button with `as: "button"` (chain
// `.on("click", message)`), a list item with `as: "li"`, otherwise a `div`.

type Child<M> = View.Content<M> | string

export type ListRowOptions<M> = Readonly<{
	density?: "compact" | "default" | undefined
	/** Hairline between rows (the last row drops it). */
	divided?: boolean | undefined
	selected?: boolean | undefined
	/** The list page's keyboard-focused row. */
	isFocused?: boolean | undefined
	leading?: Child<M> | undefined
	title: Child<M>
	/** Secondary line under the title. */
	meta?: Child<M> | undefined
	/** The secondary line wraps instead of being cut off. */
	wrapMeta?: boolean | undefined
	/** One child, or several laid out by the trailing slot. */
	trailing?: Child<M> | ReadonlyArray<Child<M>> | undefined
	className?: string | undefined
	/** The row is a link to this URL. */
	href?: string | undefined
	as?: "li" | "button" | undefined
}>

const isChildList = <M>(value: Child<M> | ReadonlyArray<Child<M>>): value is ReadonlyArray<Child<M>> =>
	// @effect-diagnostics-next-line preferEffectArray:off -- Arr.isArray narrows to a mutable Array and loses the ReadonlyArray branch
	Array.isArray(value)

const element = <M>(h: Html.H<M>, options: ListRowOptions<M>) => {
	if (options.as === "button") return h.button.attr("type", "button")
	if (options.href !== undefined) return h.a.attr("href", options.href)
	return options.as === "li" ? h.li : h.div
}

const attrsOf = <M>(options: ListRowOptions<M>) =>
	({
		"aria-current": options.selected === true ? "true" : undefined,
		"data-selected": options.selected === true ? "" : undefined,
		...rowFocusAttributes(options.isFocused),
		class: cn(
			listRowVariants({ density: options.density, divided: options.divided ?? false }),
			options.selected !== undefined && rowSelectedClass(options.selected),
			options.className,
		),
		"data-slot": "list-row",
	}) as const

const childrenOf = <M>(h: Html.H<M>, options: ListRowOptions<M>) => [
	options.leading !== undefined &&
		h.span
			.attrs({ class: listRowLeadingStyles, "data-slot": "list-row-leading" })
			.children(options.leading),
	h.span.class(listRowBodyStyles).children(
		h.span.attrs({ class: listRowTitleStyles, "data-slot": "list-row-title" }).children(options.title),
		options.meta !== undefined &&
			h.span
				.attrs({
					class: options.wrapMeta === true ? listRowMetaWrapStyles : listRowMetaStyles,
					"data-slot": "list-row-meta",
				})
				.children(options.meta),
	),
	options.trailing !== undefined &&
		h.span
			.attrs({ class: listRowTrailingStyles, "data-slot": "list-row-trailing" })
			.children(isChildList(options.trailing) ? options.trailing : [options.trailing]),
]

export const ListRow = <M>(h: Html.H<M>, options: ListRowOptions<M>) =>
	element(h, options).attrs(attrsOf(options)).children(childrenOf(h, options))

/** The row as a list item, which a `ref` can name (a keyboard-focused row scrolled into view). */
export const ListRowItem = <M>(
	h: Html.H<M>,
	options: Omit<ListRowOptions<M>, "as" | "href"> &
		Readonly<{ ref?: ReturnType<typeof Html.ref<"li">> | undefined }>,
) =>
	(options.ref === undefined ? h.li : h.li.ref(options.ref))
		.attrs(attrsOf(options))
		.children(childrenOf(h, options))
