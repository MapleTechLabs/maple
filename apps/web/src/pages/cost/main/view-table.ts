/** The Cost page's breakdown table (a row's name drills into it) and its service links panel. */
import type { CostLinkMatch } from "@maple/domain/cost"
import type {
	CostBreakdownResponse,
	CostBreakdownRow,
	CostBreakdownSortBy,
	CostServiceLink,
} from "@maple/domain/http"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { resolveSeriesColors } from "@maple/ui/lib/semantic-series-colors"
import { cn } from "@maple/ui/lib/utils"
import * as Chart from "@maple/views/charts/chart"
import { currentLegendFocus } from "@maple/views/charts/timeseries-legend"
import { Button } from "@maple/views/kit/Button"
import { Delta } from "@maple/views/kit/Delta"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { HStack } from "@maple/views/kit/Stack"
import { Swatch } from "@maple/views/kit/Swatch"
import {
	ariaSort,
	NumericTableCell,
	RowLink,
	SortButton,
	Table,
	TableBody,
	TableHead,
	TableHeader,
	TableRow,
	TruncatedTableCell,
} from "@maple/views/kit/Table"
import { TableSkeleton } from "@maple/views/kit/TableSkeleton"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../../route"
import {
	type CostGroupBy,
	DIMENSIONS,
	drilledInto,
	formatMoney,
	formatMoneyChange,
	groupByOf,
	hasFilter,
	keyLabel,
	seriesLabels,
	shareOfSpend,
	sortOf,
	unsplitDimensions,
} from "../shared/derive"
import { keyDetail, keyMark } from "../shared/marks"
import { BREAKDOWN_LIMIT, canManageSources, failureOf, valueOf } from "./def"
import { CostMessage as Msg } from "./messages"
import type { CostView, H } from "./view-state"
import { previousOf } from "./view-summary"

/** The first and last columns line up with the panel header's inset. */
const FIRST = "in-data-[size=sm]:pl-4"
const LAST = "in-data-[size=sm]:pr-4"

const COLUMNS = ["Cost", "Share", "Previous period", "Change"] as const

/** The field a row's link matches, for the groupings whose rows can be linked to a service. */
const linkMatchOf = (dimension: CostGroupBy): CostLinkMatch | undefined =>
	dimension === "resource" || dimension === "cloud_service" || dimension === "account"
		? dimension
		: undefined

/**
 * The org's links when the table's rows can carry one; null when its grouping cannot, or while the
 * links are unread (a pending or failed read is not an org with no links).
 */
const rowLinksOf = (v: CostView, dimension: CostGroupBy): ReadonlyArray<CostServiceLink> | null =>
	linkMatchOf(dimension) === undefined ? null : (valueOf(v.links)?.links ?? null)

const Head = (h: H, dimension: CostGroupBy, sort: CostBreakdownSortBy, isLinkable: boolean) => {
	const sortable = (key: CostBreakdownSortBy, label: string, className?: string) =>
		TableHead(
			h,
			[
				SortButton(h, { isActive: sort === key, direction: "desc", align: "right" }, [label]).on(
					"click",
					Msg.ClickedSort({ sort: key }),
				),
			],
			`text-right ${className ?? ""}`,
		).attrs(ariaSort(sort === key, "desc"))
	return TableHeader(h).children(
		TableRow(h).children(
			TableHead(h, [DIMENSIONS[dimension].label], FIRST),
			sortable("cost", "Cost"),
			TableHead(h, ["Share"], "text-right"),
			TableHead(h, ["Previous period"], "text-right"),
			sortable("change", "Change", isLinkable ? undefined : LAST),
			isLinkable && TableHead(h, ["Service"], LAST),
		),
	)
}

/** Resolve focus over every chart label. Only individually plotted keys link back to the chart. */
const seriesInfo = (v: CostView, dimension: CostGroupBy) => {
	const series = valueOf(v.timeseries)?.series ?? []
	// The same name set the bar chart resolves, "Other" included: a colour depends on the whole set.
	const labels = seriesLabels(dimension, series, v.sources)
	const colors = resolveSeriesColors(labels)
	const seriesByKey = new Map(
		Arr.flatMap(series, (entry, index) => {
			const chartLabel = labels[index] ?? entry.key
			return entry.other ? [] : [[entry.key, { color: colors.get(chartLabel), chartLabel }] as const]
		}),
	)
	const focusedLabel = Option.getOrNull(currentLegendFocus(v.model.chart, labels))
	const otherLabel = Option.getOrUndefined(
		Arr.findFirst(labels, (_, index) => series[index]?.other === true),
	)
	return { seriesByKey, focusedLabel, otherLabel }
}

/**
 * The service a row's cost counts toward through its link, and the action that sets it. A row with
 * no key (charges that name no resource) cannot be linked; a viewer who cannot manage sources sees
 * the service only.
 */
const LinkCell = (
	h: H,
	v: CostView,
	dimension: CostGroupBy,
	key: string,
	label: string,
	links: ReadonlyArray<CostServiceLink>,
) => {
	const match = linkMatchOf(dimension)
	const link = Option.getOrNull(
		Arr.findFirst(links, (entry) => entry.match === match && entry.value === key),
	)
	const cell = TruncatedTableCell(h, `max-w-40 ${LAST}`)
	if (match === undefined || key === "") return cell.children(EMPTY_VALUE)
	if (!canManageSources(v.grants)) {
		return cell.children(
			link === null ? EMPTY_VALUE : ServiceLabel(h, { serviceName: link.serviceName, size: "xs" }),
		)
	}
	return cell.children(
		Button(
			h,
			{ variant: link === null ? "ghost" : "outline", size: "xs", className: "max-w-full" },
			link === null
				? [Icon(h, "LinkIcon", { size: 12 }), "Link"]
				: [ServiceLabel(h, { serviceName: link.serviceName })],
		)
			.attrs({
				// Every row's button reads alike: its name says which row it links.
				"aria-label":
					link === null
						? `Link ${label} to a service`
						: `Change the service of ${label}: ${link.serviceName}`,
				title: link === null ? `Link ${label} to a service` : `Change the service of ${label}`,
			})
			.on("click", Msg.ClickedLinkRow({ target: { match, value: key, label, link } })),
	)
}

const Row = (
	h: H,
	v: CostView,
	dimension: CostGroupBy,
	entry: CostBreakdownRow,
	share: string,
	{ seriesByKey, focusedLabel, otherLabel }: ReturnType<typeof seriesInfo>,
	// The breakdown's own: the rows keep their currency when the totals read failed.
	currency: string,
	links: ReadonlyArray<CostServiceLink> | null,
) => {
	const totals = valueOf(v.totals)
	// A period a source lacks history for is too cheap to compare with; the totals carry the
	// window's days, so nothing is compared until they answer.
	const previousSynced = totals !== null && previousOf(v, totals) === "synced"
	const label = keyLabel(dimension, entry.key, v.sources)
	const filter = { dimension, value: entry.key }
	const series = seriesByKey.get(entry.key)
	const color = series?.color
	const chartLabel = series?.chartLabel
	const isFocused = focusedLabel !== null && (chartLabel ?? otherLabel) === focusedLabel
	const isDimmed = focusedLabel !== null && !isFocused
	const mark = keyMark(dimension, entry.key, v.sources)
	const detail = keyDetail(dimension, entry.key, v.sources)
	const next = drilledInto(v.search, filter, unsplitDimensions(valueOf(v.facets) ?? undefined))
	const name = HStack(h, { gap: "2", shrink: true }).children(
		mark !== null && Icon(h, mark.icon, { size: 14, className: cn("shrink-0", mark.className) }),
		TruncatedText(h, { text: label, className: "text-xs" }),
		detail !== null &&
			Typography(h, { size: "xs", tone: "muted", truncate: true, className: "shrink-[2]" }).children(
				detail,
			),
	)
	const baseRow = TableRow(h, cn(isFocused && "bg-foreground/[0.045]", isDimmed && "opacity-50")).key(
		entry.key,
	)
	const interactiveRow =
		chartLabel === undefined
			? baseRow
			: baseRow
					.on(
						"pointerenter",
						Msg.GotChartMessage({
							message: Chart.Message.ChangedActiveGroup({
								maybeGroup: Option.some(chartLabel),
							}),
						}),
					)
					.on(
						"pointerleave",
						Msg.GotChartMessage({
							message: Chart.Message.ChangedActiveGroup({ maybeGroup: Option.none() }),
						}),
					)
	return interactiveRow.children(
		TruncatedTableCell(h, `min-w-48 ${FIRST}`).children(
			HStack(h, { gap: "2", shrink: true }).children(
				color === undefined
					? Swatch(h, { round: true, className: "size-1.5 bg-transparent" })
					: Swatch(h, { color, round: true, className: "size-1.5" }),
				// A row already filtered to has nothing to add: its name is plain text.
				hasFilter(v.search, filter)
					? name
					: RowLink(h, {
							href: hrefOf(AppRoute.Cost({ search: next })),
							className: "block min-w-0",
						})
							.attr(
								"title",
								next.groupBy === dimension
									? `Filter to ${DIMENSIONS[dimension].label}: ${label}`
									: `${label} by ${DIMENSIONS[next.groupBy ?? dimension].noun}`,
							)
							.children(name),
			),
		),
		NumericTableCell(h).children(formatMoney(entry.cost, currency)),
		NumericTableCell(h).children(share),
		NumericTableCell(h).children(
			Typography(h, { tone: "muted" }).children(
				previousSynced ? formatMoney(entry.previousCost, currency) : EMPTY_VALUE,
			),
		),
		NumericTableCell(h, links === null ? LAST : undefined).children(
			previousSynced
				? HStack(h, { gap: "2", justify: "end" }).children(
						formatMoneyChange(Num.subtract(entry.cost, entry.previousCost), currency),
						Delta(h, {
							current: entry.cost,
							previous: entry.previousCost,
							invert: true,
							className: "w-16 justify-end",
						}),
					)
				: EMPTY_VALUE,
		),
		links !== null && LinkCell(h, v, dimension, entry.key, label, links),
	)
}

const RowsTable = (h: H, v: CostView, response: CostBreakdownResponse, isStale: boolean) => {
	const dimension = groupByOf(v.search)
	const chart = seriesInfo(v, dimension)
	const share =
		!isStale &&
		AsyncResult.isSuccess(v.timeseries) &&
		!v.timeseries.waiting &&
		v.timeseries.value.currency === response.currency
			? shareOfSpend(v.timeseries.value)
			: null
	const links = rowLinksOf(v, dimension)
	return Table(h, {
		size: "sm",
		ariaLabel: `Cost by ${DIMENSIONS[dimension].noun}`,
		className: refreshingClass(isStale),
	}).children(
		Head(h, dimension, sortOf(v.search), links !== null),
		TableBody(h).children(
			Arr.map(response.rows, (entry) => {
				const percent =
					share === null ? EMPTY_VALUE : Option.getOrElse(share(entry.cost), () => EMPTY_VALUE)
				return Row(h, v, dimension, entry, percent, chart, response.currency, links)
			}),
		),
	)
}

const Loading = (h: H, dimension: CostGroupBy) =>
	TableSkeleton(h, {
		columns: [
			{
				header: DIMENSIONS[dimension].label,
				skeleton: "w-40",
				headClassName: FIRST,
				cellClassName: FIRST,
			},
			...Arr.map(COLUMNS, (header) => ({
				header,
				skeleton: "ml-auto w-16",
				headClassName: "text-right",
			})),
		],
		rows: 8,
	})

/** Said once the rows reach the read's limit: past it, a key's cost is only in the totals. */
const listedNote = (rows: number, sort: CostBreakdownSortBy): string | undefined =>
	rows < BREAKDOWN_LIMIT
		? undefined
		: `Only the ${BREAKDOWN_LIMIT} ${
				sort === "change" ? "that changed the most" : "that cost the most"
			} are listed. Filter the page to see others.`

/** The window's cost per key of the grouping; a row's name filters the page to it. */
export const BreakdownTable = (h: H, v: CostView) => {
	const dimension = groupByOf(v.search)
	const response = valueOf(v.breakdown)
	const failure = failureOf(v.breakdown)
	return Panel(h).children(
		PanelHeader(h, {
			title: `Cost by ${DIMENSIONS[dimension].noun}`,
			description: listedNote(response?.rows.length ?? 0, sortOf(v.search)),
			action: Typography(h, { size: "2xs", tone: "subtle" }).children("Select a row to break it down"),
		}),
		response !== null
			? response.rows.length === 0
				? EmptyMessage(h, { className: "py-10" }).children("No cost in this window")
				: RowsTable(h, v, response, AsyncResult.isSuccess(v.breakdown) && v.breakdown.waiting)
			: failure !== null
				? ErrorState(h, {
						failure,
						title: "Couldn't load the cost breakdown",
						onRetry: Msg.ClickedRetry(),
					})
				: Loading(h, dimension),
	)
}

/**
 * Every link the org holds, so one can be changed or removed even when the table no longer shows
 * its row (its source was removed, or the window has no cost for it). Left out while there is none.
 */
export const LinksPanel = (h: H, v: CostView) => {
	const links = valueOf(v.links)?.links ?? []
	if (links.length === 0) return null
	const canManage = canManageSources(v.grants)
	const row = (link: CostServiceLink) => {
		const label = keyLabel(link.match, link.value, v.sources)
		return TableRow(h)
			.key(link.id)
			.children(
				TruncatedTableCell(h, `min-w-48 ${FIRST}`).children(
					Typography(h, { size: "xs", tone: "muted" }).children(DIMENSIONS[link.match].label),
					" ",
					TruncatedText(h, { text: label, className: "text-xs" }),
				),
				TruncatedTableCell(h, `max-w-48 ${LAST}`).children(
					canManage
						? Button(h, { variant: "outline", size: "xs", className: "max-w-full" }, [
								Icon(h, "ServerIcon", { size: 12 }),
								TruncatedText(h, { text: link.serviceName }),
							])
								.attrs({
									"aria-label": `Change the service of ${label}: ${link.serviceName}`,
									title: `Change the service of ${label}`,
								})
								.on(
									"click",
									Msg.ClickedLinkRow({
										target: { match: link.match, value: link.value, label, link },
									}),
								)
						: TruncatedText(h, { text: link.serviceName, className: "text-xs" }),
				),
			)
	}
	return Panel(h).children(
		PanelHeader(h, {
			title: "Service links",
			action: Typography(h, { size: "2xs", tone: "subtle" }).children(
				"Cost with no service of its own counts toward its link",
			),
		}),
		Table(h, { size: "sm", ariaLabel: "Service links" }).children(
			TableHeader(h).children(
				TableRow(h).children(TableHead(h, ["Linked"], FIRST), TableHead(h, ["Service"], LAST)),
			),
			TableBody(h).children(Arr.map(links, row)),
		),
	)
}
