import * as AsyncData from "@maple/views/data/async-data"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { styleText } from "@maple/views/kit/style-text"
import { formatNumber, formatPercent, pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { ColumnHead, DataTable, DataTableEmpty } from "../../kit/DataTable"
import { ExpandTableFooter } from "../../kit/ExpandTableFooter"
import { sortRowsByField } from "../../kit/table-sort"
import { filtersOf } from "./reads"
import { AnalyticsMessage as Message, type FilterKey } from "./messages"
import type { PanelState } from "./rows"
import type { Model } from "./Parts"
import { panelOf } from "./Parts"
import { analyticsRowIcon, dimensionHasIcons } from "./RowIcons"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { columnClass } from "@maple/views/kit/column.helpers"
import { Number as Num, Array as Arr, String as Str, Option, Struct } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { LinkButton } from "@maple/views/kit/Button"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { ControlledToggleGroup } from "@maple/views/kit/ToggleGroup"

type H = Html.H<Message>
type SortKey = "name" | "count" | "views"

export type BreakdownRow = Readonly<{
	name: string
	count: number
	views?: number
	secondary?: string
	host?: string
}>

export type UnreadRows = "loading" | Readonly<{ failure: LoadFailure; onRetry: Message }>

/** What a card says for a read without data; nothing once it has some. */
export const unreadRows = <A>(
	slot: { readonly data: AsyncData.AsyncData<A, LoadFailure> },
	onRetry: Message,
): UnreadRows | undefined =>
	AsyncData.matchData(slot.data, {
		onEmpty: (): UnreadRows | undefined => "loading",
		onFailure: (failure) => ({ failure, onRetry }),
		onData: () => undefined,
	})

const isCapped = (dimension: BreakdownDimension): boolean =>
	dimension.limit !== undefined && dimension.rows.length >= dimension.limit

export type BreakdownDimension = Readonly<{
	tab: string
	rows: ReadonlyArray<BreakdownRow>
	filterKey: FilterKey
	noun: string
	nounPlural: string
	emptyMessage?: (h: H) => ReadonlyArray<View.Content<Message> | string>
	formatValue?: (name: string) => string
	renderIcon?: (h: H, row: BreakdownRow) => View.Content<Message>
	viewsLabel?: string
	countLabel?: string
	/** The read's row limit: at it, the rows are the top of a longer list. */
	limit?: number
	/** Set while the rows' own read has no answer, so the card does not claim there are none. */
	unread?: UnreadRows | undefined
	/** A line under the table that leads on from these rows (the referrers' way to the Search tab). */
	note?: ((h: H) => View.Content<Message>) | undefined
}>

export type BreakdownCard = Readonly<{
	id: string
	dimensions: ReadonlyArray<BreakdownDimension>
	/** A page that goes further with this card's data, beside its filter. */
	link?: Readonly<{ label: string; href: string }>
}>

type ShareRow = BreakdownRow & Readonly<{ share: number }>

/**
 * The row's background filled to its share. `quiet` is for a full-width table, where the fill
 * runs under every figure and the card tint would read as a block.
 */
export const shareBarStyle = (
	share: number,
	strength: "card" | "quiet" = "card",
): Readonly<Record<string, string>> => {
	const pct = Num.ReducerMin.combine(100, Num.multiply(share, 100))
	if (!Number.isFinite(pct) || pct < 0.5) return {}
	const fill = `color-mix(in oklab, var(--primary) ${strength === "quiet" ? 8 : 14}%, transparent)`
	return {
		"background-image": `linear-gradient(to right, ${fill} 0%, ${fill} ${pct}%, transparent ${pct}%)`,
	}
}

/** A noun as a column head: "query" heads its column as "Query". */
export const columnLabel = (noun: string): string =>
	`${Str.toUpperCase(Str.slice(0, 1)(noun))}${Str.slice(1)(noun)}`

/** The panel's resolved view: tab, rows filtered and shared, the sort in effect. */
export const panelView = (state: PanelState, dimensions: ReadonlyArray<BreakdownDimension>) => {
	const firstPopulated = Option.getOrElse(
		Arr.findFirstIndex(
			dimensions,
			(dimension) => dimension.rows.length > 0 || dimension.unread !== undefined,
		),
		() => 0,
	)
	const activeTab = state.pickedTab ?? firstPopulated
	const dimension = dimensions[activeTab] ?? dimensions[0]
	if (dimension === undefined) return null
	const label = dimension.formatValue ?? ((name: string) => name)
	const hasViews = Arr.some(dimension.rows, (row) => row.views !== undefined)
	const total = Arr.reduce(dimension.rows, 0, (sum, row) =>
		Num.sum(sum, hasViews ? (row.views ?? 0) : row.count),
	)
	const needle = Str.toLowerCase(Str.trim(state.query))
	const rows: ReadonlyArray<ShareRow> = Arr.map(
		Arr.filter(dimension.rows, (row) =>
			needle
				? Str.includes(needle)(Str.toLowerCase(label(row.name))) ||
					(row.secondary !== undefined && Str.includes(needle)(Str.toLowerCase(row.secondary)))
				: true,
		),
		(row) => ({
			...row,
			share: total > 0 ? Num.divideUnsafe(hasViews ? (row.views ?? 0) : row.count, total) : 0,
		}),
	)
	const sort = { key: state.sortKey ?? (hasViews ? "views" : "count"), dir: state.sortDir } as const
	return { activeTab, dimension, label, hasViews, sort, rows: sortRowsByField(rows, sort) }
}

type PanelView = NonNullable<ReturnType<typeof panelView>>

export const dimensionTabs = (
	h: H,
	cardId: string,
	dimensions: ReadonlyArray<BreakdownDimension>,
	activeTab: number,
) =>
	ControlledToggleGroup(h, {
		label: "Breakdown dimension",
		size: "sm",
		className: "flex-wrap gap-1",
		itemClassName:
			"h-auto min-w-0 rounded-sm px-2 py-0.5 text-2xs font-normal text-muted-foreground hover:bg-transparent active:bg-transparent hover:text-foreground active:text-foreground data-pressed:bg-muted data-pressed:font-medium data-pressed:text-foreground sm:h-auto sm:min-w-0 sm:text-2xs",
		items: Arr.map(dimensions, (dimension, index) => ({
			isPressed: index === activeTab,
			onClick: Message.PickedPanelTab({ panel: cardId, index }),
			children: [dimension.tab],
		})),
	})

export const panelFilterInput = (
	h: H,
	cardId: string,
	value: string,
	nounPlural: string,
	className: string,
	idSuffix = "",
	isAutoFocus = false,
) =>
	SearchInput(h, {
		id: `analytics-${cardId}-filter${idSuffix}`,
		size: "sm",
		value,
		placeholder: `Filter ${nounPlural}…`,
		onInput: (next) => Message.ChangedPanelQuery({ panel: cardId, value: next }),
		onClear: Message.ChangedPanelQuery({ panel: cardId, value: "" }),
		className,
		ariaLabel: `Filter ${nounPlural}`,
		autoFocus: isAutoFocus,
	})

const sortHead = (cardId: string, view: PanelView, key: SortKey) => ({
	isActive: view.sort.key === key,
	dir: view.sort.dir,
	onSort: Message.ClickedPanelSort({ panel: cardId, key, current: view.sort }),
})

/** The card's capped table, or the dialog's ranked one. */
export const breakdownTable = (
	h: H,
	model: Model,
	cardId: string,
	view: PanelView,
	options: Readonly<{
		maxHeight: string
		surfaceClass: string
		isRanked: boolean
		selected: string | undefined
		isWaiting: boolean
	}>,
) => {
	const { dimension, hasViews, label } = view
	const isRanked = options.isRanked
	const pickedHost = filtersOf(model.search).host
	const showShare = isRanked || !hasViews
	const hasIcons = dimension.renderIcon !== undefined || dimensionHasIcons(dimension.filterKey)
	const onSelect = (row: BreakdownRow) => {
		const filter = { key: dimension.filterKey, value: row.name, ...Struct.pick(row, ["host"]) }
		return isRanked ? Message.ClickedExpandedRow(filter) : Message.ToggledFilter(filter)
	}
	const head = [
		...(isRanked
			? [ColumnHead(h, { label: "#", width: "w-6", align: "right", hidden: "max-sm:hidden" })]
			: []),
		ColumnHead(h, {
			label: columnLabel(dimension.noun),
			width: columnClass({ min: "0" }),
			sort: sortHead(cardId, view, "name"),
		}),
		...(hasViews
			? [
					ColumnHead(h, {
						label: dimension.viewsLabel ?? "Views",
						width: isRanked ? "w-16 sm:w-24" : "w-16",
						align: "right",
						sort: sortHead(cardId, view, "views"),
					}),
				]
			: []),
		ColumnHead(h, {
			label: dimension.countLabel ?? "Sessions",
			width: isRanked ? "w-16 sm:w-24" : hasViews ? "w-20" : "w-24",
			align: "right",
			sort: sortHead(cardId, view, "count"),
			hidden: !isRanked && hasViews ? "hidden @min-[380px]/panel:flex" : undefined,
		}),
		...(showShare
			? [
					ColumnHead(h, {
						label: "Share",
						width: "w-16",
						align: "right",
						tooltip: isCapped(dimension)
							? `Share of the top ${dimension.rows.length} ${dimension.nounPlural}`
							: undefined,
						hidden: isRanked ? "max-sm:hidden" : "hidden @min-[380px]/panel:flex",
					}),
				]
			: []),
	]
	const rows =
		view.rows.length === 0
			? [DataTableEmpty(h, [`No ${dimension.noun} matches that filter`])]
			: Arr.map(view.rows, (row, index) => {
					// The same path on another site is another page, unless no site is picked.
					const isSelected =
						options.selected === row.name &&
						(row.host === undefined || pickedHost === undefined || row.host === pickedHost)
					const rowIcon =
						dimension.renderIcon !== undefined
							? dimension.renderIcon(h, row)
							: hasIcons
								? analyticsRowIcon(h, model, dimension.filterKey, row.name)
								: undefined
					return Pressable(h, {
						isSelected,
						selectedLane: isSelected,
						className: cn(
							stripClass(
								"row",
								"group flex w-full items-center gap-3 px-3 text-left @min-[420px]/panel:gap-4 @min-[420px]/panel:px-4",
							),
							"hover:bg-foreground/[0.06] active:bg-foreground/[0.06] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
						),
					})
						.key(row.secondary ? `${row.secondary}${row.name}` : row.name)
						.attr("style", styleText(shareBarStyle(row.share)))
						.on("click", onSelect(row))
						.children(
							isRanked
								? [
										h.span
											.class(
												"w-6 text-right text-2xs tabular-nums text-foreground-subtle max-sm:hidden",
											)
											.children(String(Num.increment(index))),
									]
								: [],
							HStack(h, {
								gap: "2",
								shrink: true,
								grow: true,
								as: "span",
								className: "w-0",
							}).children(
								rowIcon !== undefined
									? [rowIcon]
									: hasIcons
										? [h.span.class("size-4 shrink-0").attr("aria-hidden", "true")]
										: [],
								h.span
									.class(
										cn(
											"min-w-0 truncate text-xs",
											isSelected
												? typographyClass({
														tone: "foreground",
														weight: "medium",
													})
												: "text-foreground-soft group-hover:text-foreground",
										),
									)
									.attr(
										"title",
										row.secondary ? `${row.secondary}${row.name}` : label(row.name),
									)
									.children(label(row.name)),
							),
							hasViews
								? [
										h.span
											.class(
												cn(
													"text-right text-2xs tabular-nums",
													isRanked ? "w-16 sm:w-24" : "w-16",
												),
											)
											.children(formatNumber(row.views ?? 0)),
									]
								: [],
							h.span
								.class(
									cn(
										"text-right text-2xs tabular-nums",
										isRanked ? "w-16 sm:w-24" : hasViews ? "w-20" : "w-24",
										hasViews && !isRanked && "text-muted-foreground",
										!isRanked && hasViews && "hidden @min-[380px]/panel:inline-block",
									),
								)
								.children(formatNumber(row.count)),
							showShare
								? [
										h.span
											.class(
												cn(
													"w-16 text-right text-2xs tabular-nums text-muted-foreground",
													isRanked
														? "max-sm:hidden"
														: "hidden @min-[380px]/panel:inline-block",
												),
											)
											.children(formatPercent(row.share)),
									]
								: [],
						)
				})
	return DataTable(
		h,
		{
			ariaLabel: `${dimension.tab} breakdown`,
			isWaiting: options.isWaiting,
			maxHeight: options.maxHeight,
			stickySurfaceClass: options.surfaceClass,
		},
		head,
		rows,
	)
}

const emptyRows = (h: H, dimension: BreakdownDimension): View.Content<Message> => {
	if (dimension.unread === "loading") return Skeleton(h, { className: "mx-3 mb-3 h-40" })
	if (dimension.unread !== undefined)
		return ErrorState(h, {
			failure: dimension.unread.failure,
			title: `Couldn't load ${dimension.nounPlural}`,
			onRetry: dimension.unread.onRetry,
			className: "border-0",
		})
	return EmptyMessage(h, { className: "py-10" }).children(
		dimension.emptyMessage?.(h) ?? [`No ${dimension.noun} data in this window`],
	)
}

/** The card: tabs and filter, the table and its Expand button, or the empty line. */
export const breakdownPanel = (
	h: H,
	model: Model,
	card: BreakdownCard,
	options: Readonly<{ selectedOf: (key: FilterKey) => string | undefined; isWaiting: boolean }>,
) => {
	const state = panelOf(model, card.id)
	const view = panelView(state, card.dimensions)
	if (view === null) return null
	const { dimension } = view
	return Panel(h, { className: "@container/panel" }).children(
		HStack(h, {
			align: "center",
			justify: "between",
			wrap: true,
			className: "gap-x-3 gap-y-2 px-3 pt-2.5 pb-2",
		}).children(
			dimensionTabs(h, card.id, card.dimensions, view.activeTab),
			HStack(h, { gap: "2", className: "min-w-24 flex-1 justify-end" }).children(
				card.link === undefined
					? []
					: [
							LinkButton(h, { variant: "ghost", size: "xs", href: card.link.href }, [
								card.link.label,
								Icon(h, "ArrowRightIcon"),
							]),
						],
				panelFilterInput(h, card.id, state.query, dimension.nounPlural, "min-w-24 max-w-40 flex-1"),
			),
		),
		dimension.rows.length === 0
			? [emptyRows(h, dimension)]
			: [
					breakdownTable(h, model, card.id, view, {
						maxHeight: "360px",
						surfaceClass: "bg-card",
						isRanked: false,
						selected: options.selectedOf(dimension.filterKey),
						isWaiting: options.isWaiting,
					}),
					...(dimension.note === undefined ? [] : [dimension.note(h)]),
					ExpandTableFooter(h, {
						onClick: Message.ClickedExpandPanel({ panel: card.id }),
						count: `${isCapped(dimension) ? "Top " : ""}${formatNumber(dimension.rows.length)} ${pluralize(dimension.rows.length, dimension.noun, dimension.nounPlural)}`,
					}),
				],
	)
}
