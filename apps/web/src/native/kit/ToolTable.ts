// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Pressable } from "@maple/views/kit/Pressable"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { Meter } from "@maple/views/kit/Meter"
import { HStack } from "@maple/views/kit/Stack"
import { SortButton } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import type { SortState } from "../../page/kit/table-sort"

// The tools pages' table chrome (Effect UI), as `page/kit/tools/table`: open, mono, uppercase
// heads and 38px rows. Each part returns its root's builder; the caller adds the children.

/**
 * Scrolls sideways once the fixed lanes outgrow the panel. `hasShrinkingLanes`: the lanes narrow
 * to their `min-w-*` floors first (truncating), so it scrolls only once those no longer fit.
 */
export const ToolTable = <M>(
	h: Html.H<M>,
	options: Readonly<{ className?: string | undefined; hasShrinkingLanes?: boolean | undefined }> = {},
) =>
	h.div
		.class(options.hasShrinkingLanes === true ? "min-w-0" : "min-w-fit")
		.forward((lanes) => h.div.class(cn("overflow-x-auto", options.className)).children(lanes))

export const ToolTableHead = <M>(h: Html.H<M>, className?: string) =>
	h.div.class(cn("flex h-8 shrink-0 items-center gap-3 border-y border-border px-2.5", className))

export type ThOptions<M> = Readonly<{
	label: string
	width: string
	align?: "left" | "right" | undefined
	sortKey?: string | undefined
	sort?: SortState | undefined
	onSort?: ((key: string) => M) | undefined
	hidden?: string | undefined
}>

/** A column head, sortable when it has a key. */
export const Th = <M>(h: Html.H<M>, options: ThOptions<M>) => {
	const { sortKey, onSort, sort } = options
	const isActive = sortKey !== undefined && sort?.key === sortKey
	return h.div
		.class(
			cn(
				"flex items-center",
				options.align === "right" && "justify-end",
				options.width,
				options.hidden,
			),
		)
		.children(
			Eyebrow(h, { variant: "mono" }, [
				sortKey === undefined || onSort === undefined
					? options.label
					: SortButton(
							h,
							{
								isActive,
								direction: sort?.dir ?? "desc",
								align: options.align,
								className: "text-foreground-subtle",
							},
							[options.label],
						).on("click", onSort(sortKey)),
			]),
		)
}

/** The rows, at full height; the page scrolls, not the table. */
export const ToolTableBody = <M>(h: Html.H<M>, options: Readonly<{ isWaiting?: boolean | undefined }> = {}) =>
	h.div.attrs({
		class: refreshingClass(options.isWaiting ?? false),
		"aria-busy": options.isWaiting === true ? "true" : undefined,
	})

const ROW =
	"flex h-[38px] w-full shrink-0 items-center gap-3 border-b border-border-subtle px-2.5 text-left last:border-0 focus-visible:outline-none"

const rowClass = (isSelected: boolean, className?: string): string =>
	cn(
		ROW,
		!isSelected && "hover:bg-surface-sunken active:bg-surface-sunken focus-visible:bg-surface-sunken",
		className,
	)

export type ToolTableRowOptions<M> = Readonly<{
	isSelected?: boolean | undefined
	/** A button row that toggles its selection: it carries `aria-pressed`. */
	isToggle?: boolean | undefined
	className?: string | undefined
	/** A link row. */
	href?: string | undefined
	/** A button row. */
	onClick?: M | undefined
}>

/** One 38px row: a link with `href`, a button with `onClick`, else a plain row. */
export const ToolTableRow = <M>(h: Html.H<M>, options: ToolTableRowOptions<M>) => {
	const isSelected = options.isSelected ?? false
	return options.onClick === undefined
		? SelectableRow(h, {
				isSelected,
				href: options.href,
				className: rowClass(isSelected, options.className),
			})
		: Pressable(h, {
				isSelected: options.isToggle === true ? isSelected : undefined,
				selectedLane: isSelected,
				className: rowClass(isSelected, cn("focus-visible:ring-0", options.className)),
			}).on("click", options.onClick)
}

/** A bar scaled against the worst row, and the number; `tone` from `page/kit/tools/table`'s `errorTone`. */
export const ShareCell = <M>(
	h: Html.H<M>,
	options: Readonly<{
		ratio: number
		max: number
		label: string
		tone: Readonly<{ bar: string; text: string }>
	}>,
) =>
	HStack(h, {
		gap: "2.5",
		align: "center",
		justify: "end",
		as: "span",
		className: "w-36 shrink-0",
	}).children(
		Meter(h, {
			value: options.ratio,
			max: options.max,
			minVisible: 3,
			fillClassName: options.tone.bar,
			className: "hidden w-[60px] shrink-0 rounded-xs bg-muted @min-[560px]/panel:block",
		}),
		h.span
			.class(cn("w-[46px] text-right text-xs tabular-nums", options.tone.text))
			.children(options.label),
	)

export const ToolTableFooter = <M>(h: Html.H<M>, subject: string, detail: string) =>
	HStack(h, { gap: "2", align: "center", className: "h-9 px-2.5 font-mono text-xs" }).children(
		Typography(h, { tone: "muted" }).children(subject),
		Typography(h, { tone: "subtle" }).children(detail),
	)
