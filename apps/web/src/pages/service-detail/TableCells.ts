// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { cn } from "@maple/ui/lib/utils"
import { eyebrowVariants } from "@maple/views/kit/eyebrow.helpers"
import { ServiceDetailMessage as Message } from "./messages"
import type { SortTable } from "./data"
import type { SortState } from "../../kit/table-sort"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { BackdropBar } from "@maple/views/kit/Meter"
import { PanelHeader } from "@maple/views/kit/Panel"
import { SortButton, TableCell, TableHead, ariaSort } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { Option } from "effect"

// The shared cells of the tab tables.

type H = Html.H<Message>

/** A non-sortable column header styled as an eyebrow. */
export const headLabel = (
	h: H,
	children: ReadonlyArray<View.Content<Message> | string>,
	className?: string,
) => TableHead(h, children, cn(eyebrowVariants(), "h-8", className))

/** Right-aligned by default, `aria-sort` on the active column. */
export const sortColumnHead = (
	h: H,
	options: Readonly<{
		table: SortTable
		sortKey: string
		label: string
		sort: SortState
		/** Forwarded from each table's column helper, which may leave them unset. */
		align?: "left" | "right" | undefined
		className?: string | undefined
		title?: string | undefined
	}>,
) => {
	const isRight = (options.align ?? "right") === "right"
	const isActive = options.sort.key === options.sortKey
	return headLabel(
		h,
		[
			SortButton(
				h,
				{
					isActive,
					direction: options.sort.dir,
					align: isRight ? "right" : "left",
					className: cn(isRight && "w-full justify-start"),
				},
				[options.label],
			).on("click", Message.ClickedSort({ table: options.table, key: options.sortKey })),
		],
		cn(isRight && "text-right", options.className),
	).attrs({ ...ariaSort(isActive, options.sort.dir), title: options.title })
}

// Volume and latency bars stay neutral; only errors carry a colour.
const BAR_TONE = {
	calls: "bg-muted",
	errors: "bg-severity-error-a3",
	latency: "bg-muted",
} as const

/** `BarCell`: a numeric cell over a column-tinted distribution bar. */
export const barCell = (
	h: H,
	options: Readonly<{ value: number; max: number; tone: keyof typeof BAR_TONE; className?: string }>,
	child: View.Content<Message>,
) =>
	TableCell(h, cn("relative py-2 text-right align-middle tabular-nums", options.className)).children(
		BackdropBar(h, {
			value: options.value,
			max: options.max,
			align: "right",
			className: BAR_TONE[options.tone],
		}),
		h.span.class("relative pr-1.5").children(child),
	)

/**
 * The title row every tab table opens with: its name, the row count, and optional controls.
 * Loading skeletons pass no count.
 */
export const tableTitle = (
	h: H,
	options: Readonly<{ title: string; count?: number; action?: View.Content<Message> }>,
) =>
	PanelHeader(h, {
		title: options.title,
		scope: Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(options.count), (count) =>
				Typography(h, { size: "2xs", tone: "subtle", numeric: true }).children(String(count)),
			),
		),
		action: options.action,
	})

/** Past 30 days a tab's summaries outlive the raw spans its drill-downs read. */
export const rangeNote = (h: H, subject: string) =>
	Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
		`${subject} summaries cover this window; trace drill-downs show the latest 30 days.`,
	)

/** A loading table's title and column-header rows, sized like the loaded ones. */
export const tableSkeletonHead = (h: H, title: string): ReadonlyArray<View.Content<Message>> => [
	tableTitle(h, { title }),
	h.div.class("h-8 border-b"),
]
