import type { CostLinkMatch } from "@maple/domain/cost"
import type {
	CostBreakdownResponse,
	CostBreakdownRow,
	CostBreakdownSortBy,
	CostServiceLink,
} from "@maple/domain/http"
import { EMPTY_VALUE, formatPercent } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { resolveSeriesColors } from "@maple/ui/lib/semantic-series-colors"
import { Option, Array as Arr } from "effect"
import { AsyncData } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { AppRoute, hrefOf } from "../../route"
import { button } from "@maple/views/ui/button"
import { delta } from "@maple/views/ui/delta"
import { emptyMessage } from "@maple/views/ui/empty"
import { errorState } from "@maple/views/ui/error-state"
import { panel, panelHeader } from "@maple/views/ui/panel"
import { icon } from "@maple/views/ui/icon"
import { serviceLabel } from "@maple/views/ui/service-label"
import { hstack } from "@maple/views/ui/stack"
import { swatch } from "@maple/views/ui/swatch"
import {
	ariaSort,
	numericTableCell,
	rowLink,
	sortButton,
	table,
	tableBody,
	tableHead,
	tableHeader,
	tableRow,
	truncatedTableCell,
} from "@maple/views/ui/table"
import { tableSkeleton } from "@maple/views/ui/table-skeleton"
import { truncatedText } from "@maple/views/ui/truncated-text"
import { typography } from "@maple/views/ui/typography"
import {
	DIMENSIONS,
	drilledInto,
	unsplitDimensions,
	formatMoney,
	formatMoneyChange,
	groupByOf,
	hasFilter,
	previousPeriodOf,
	keyLabel,
	seriesLabels,
	sortOf,
	type CostGroupBy,
} from "../../native/pages/cost/shared/derive"
import { keyDetail, keyMark } from "../../native/pages/cost/shared/marks"
import { Message } from "./message"
import { canManageSources, sourcesOf, type Model } from "./model"

type H = HtmlBuilder<Message>

/** The first and last columns line up with the panel header's inset. */
const FIRST = "in-data-[size=sm]:pl-4"
const LAST = "in-data-[size=sm]:pr-4"

const COLUMNS = ["Cost", "Share", "Previous period", "Change"] as const

/** The groupings whose rows can be linked to a service, and the field each link matches. */
const LINK_MATCH = {
	resource: "resource",
	cloud_service: "cloud_service",
	account: "account",
} as const satisfies Partial<Record<CostGroupBy, CostLinkMatch>>

const linkMatchOf = (dimension: CostGroupBy): CostLinkMatch | undefined =>
	dimension === "resource" || dimension === "cloud_service" || dimension === "account"
		? LINK_MATCH[dimension]
		: undefined

/**
 * The org's links when the table's rows can carry one; null when its grouping cannot, or while
 * the links are unread (a pending or failed read is not an org with no links).
 */
const rowLinksOf = (model: Model, dimension: CostGroupBy): ReadonlyArray<CostServiceLink> | null =>
	linkMatchOf(dimension) === undefined
		? null
		: Option.getOrNull(Option.map(AsyncData.getData(model.serviceLinks), (response) => response.links))

const head = (h: H, dimension: CostGroupBy, sort: CostBreakdownSortBy, isLinkable: boolean): Html => {
	const sortable = (key: CostBreakdownSortBy, label: string, className?: string) =>
		tableHead(
			h,
			[
				sortButton(
					h,
					{
						isActive: sort === key,
						direction: "desc",
						align: "right",
						onClick: Message.ClickedSort({ sort: key }),
					},
					[label],
				),
			],
			`text-right ${className ?? ""}`,
			ariaSort(h, sort === key, "desc"),
		)
	return tableHeader(h, [
		tableRow(h, [
			tableHead(h, [DIMENSIONS[dimension].label], FIRST),
			sortable("cost", "Cost"),
			tableHead(h, ["Share"], "text-right"),
			tableHead(h, ["Previous period"], "text-right"),
			sortable("change", "Change", isLinkable ? undefined : LAST),
			...(isLinkable ? [tableHead(h, ["Service"], LAST)] : []),
		]),
	])
}

/** The chart's colour of each key it draws on its own, so a row reads against its bars. */
const seriesColors = (model: Model, dimension: CostGroupBy): ReadonlyMap<string, string> => {
	const series = Option.getOrUndefined(AsyncData.getData(model.timeseries.data))?.series ?? []
	// The same name set the bar chart resolves, "Other" included: a colour depends on the whole set.
	const labels = seriesLabels(dimension, series, sourcesOf(model))
	const colors = resolveSeriesColors(labels)
	return new Map(
		Arr.flatMap(series, (entry, index) => {
			const color = colors.get(labels[index] ?? entry.key)
			return entry.other || color === undefined ? [] : [[entry.key, color] as const]
		}),
	)
}

const row = (
	h: H,
	model: Model,
	dimension: CostGroupBy,
	entry: CostBreakdownRow,
	colors: ReadonlyMap<string, string>,
	// The breakdown's own: the rows keep their currency when the totals read failed.
	currency: string,
	links: ReadonlyArray<CostServiceLink> | null,
): Html => {
	const totals = Option.getOrUndefined(AsyncData.getData(model.totals.data))
	// A period a source lacks history for is too cheap to compare with; the totals carry the
	// window's days, so nothing is compared until they answer.
	const previousSynced =
		totals !== undefined &&
		previousPeriodOf(
			Option.match(AsyncData.getData(model.sources.data), {
				onNone: () => [],
				onSome: (response) => response.sources,
			}),
			model.window,
			totals.days,
			model.search,
		) === "synced"
	const sources = sourcesOf(model)
	const label = keyLabel(dimension, entry.key, sources)
	const filter = { dimension, value: entry.key }
	const color = colors.get(entry.key)
	const mark = keyMark(dimension, entry.key, sources)
	const detail = keyDetail(dimension, entry.key, sources)
	const next = drilledInto(
		model.search,
		filter,
		unsplitDimensions(Option.getOrUndefined(AsyncData.getData(model.facets.data))),
	)
	const name = hstack(h, { gap: "2", shrink: true }, [
		...(mark === null
			? []
			: [icon(h, mark.icon, { size: 14, className: cn("shrink-0", mark.className) })]),
		truncatedText(h, { text: label, className: "text-xs" }),
		...(detail === null
			? []
			: [
					typography(h, { size: "xs", tone: "muted", truncate: true, className: "shrink-[2]" }, [
						detail,
					]),
				]),
	])
	return tableRow(
		h,
		[
			truncatedTableCell(
				h,
				[
					hstack(h, { gap: "2", shrink: true }, [
						color === undefined
							? swatch(h, { className: "bg-transparent" })
							: swatch(h, { color }),
						// A row already filtered to has nothing to add: its name is plain text.
						hasFilter(model.search, filter)
							? name
							: rowLink(
									h,
									{
										href: hrefOf(AppRoute.Cost({ search: next })),
										className: "block min-w-0",
										attributes: [
											h.Title(
												next.groupBy === dimension
													? `Filter to ${DIMENSIONS[dimension].label}: ${label}`
													: `${label} by ${DIMENSIONS[next.groupBy ?? dimension].noun}`,
											),
										],
									},
									[name],
								),
					]),
				],
				`min-w-48 ${FIRST}`,
			),
			numericTableCell(h, [formatMoney(entry.cost, currency)]),
			numericTableCell(h, [
				totals !== undefined && totals.cost > 0
					? formatPercent(entry.cost / totals.cost, { floor: 0.001 })
					: EMPTY_VALUE,
			]),
			numericTableCell(h, [
				typography(h, { tone: "muted" }, [
					previousSynced ? formatMoney(entry.previousCost, currency) : EMPTY_VALUE,
				]),
			]),
			numericTableCell(
				h,
				previousSynced
					? [
							hstack(h, { gap: "2", justify: "end" }, [
								formatMoneyChange(entry.cost - entry.previousCost, currency),
								delta(h, {
									current: entry.cost,
									previous: entry.previousCost,
									invert: true,
									className: "w-16 justify-end",
								}),
							]),
						]
					: [EMPTY_VALUE],
				links === null ? LAST : undefined,
			),
			...(links === null ? [] : [linkCell(h, model, dimension, entry.key, label, links)]),
		],
		undefined,
		[h.Key(entry.key)],
	)
}

/**
 * The service a row's cost counts toward through its link, and the action that sets it. A row
 * with no key (charges that name no resource) cannot be linked; a viewer who cannot manage
 * sources sees the service only.
 */
const linkCell = (
	h: H,
	model: Model,
	dimension: CostGroupBy,
	key: string,
	label: string,
	links: ReadonlyArray<CostServiceLink>,
): Html => {
	const match = linkMatchOf(dimension)
	const link = Option.getOrNull(
		Arr.findFirst(links, (entry) => entry.match === match && entry.value === key),
	)
	if (match === undefined || key === "") return truncatedTableCell(h, [EMPTY_VALUE], `max-w-40 ${LAST}`)
	if (!canManageSources(model)) {
		return truncatedTableCell(
			h,
			[link === null ? EMPTY_VALUE : serviceLabel(h, { serviceName: link.serviceName, size: "xs" })],
			`max-w-40 ${LAST}`,
		)
	}
	return truncatedTableCell(
		h,
		[
			button(
				h,
				{
					variant: link === null ? "ghost" : "outline",
					size: "xs",
					className: "max-w-full",
					attributes: [
						// Every row's button reads alike: its name says which row it links.
						h.AriaLabel(
							link === null
								? `Link ${label} to a service`
								: `Change the service of ${label}: ${link.serviceName}`,
						),
						h.Title(
							link === null ? `Link ${label} to a service` : `Change the service of ${label}`,
						),
						h.OnClick(Message.ClickedLinkRow({ target: { match, value: key, label, link } })),
					],
				},
				link === null
					? [icon(h, "LinkIcon", { size: 12 }), "Link"]
					: [serviceLabel(h, { serviceName: link.serviceName })],
			),
		],
		`max-w-40 ${LAST}`,
	)
}

const rowsTable = (h: H, model: Model, response: CostBreakdownResponse, isStale: boolean): Html => {
	const dimension = groupByOf(model.search)
	const colors = seriesColors(model, dimension)
	const links = rowLinksOf(model, dimension)
	return table(
		h,
		{
			size: "sm",
			ariaLabel: `Cost by ${DIMENSIONS[dimension].noun}`,
			className: refreshingClass(isStale),
		},
		[
			head(h, dimension, sortOf(model.search), links !== null),
			tableBody(
				h,
				Arr.map(response.rows, (entry) =>
					row(h, model, dimension, entry, colors, response.currency, links),
				),
			),
		],
	)
}

const loading = (h: H, dimension: CostGroupBy): Html =>
	tableSkeleton(h, {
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

/** The window's cost per key of the grouping; a row's name filters the page to it. */
export const breakdownTable = (h: H, model: Model): Html => {
	const dimension = groupByOf(model.search)
	return panel(h, {}, [
		panelHeader(h, {
			title: `Cost by ${DIMENSIONS[dimension].noun}`,
			action: typography(h, { size: "2xs", tone: "subtle" }, ["Select a row to break it down"]),
		}),
		AsyncData.matchData(model.breakdown.data, {
			onEmpty: () => loading(h, dimension),
			onFailure: (failure) =>
				errorState(h, {
					failure,
					title: "Couldn't load the cost breakdown",
					onRetry: Message.ClickedRetry(),
				}),
			onData: (response) =>
				response.rows.length === 0
					? emptyMessage(h, { className: "py-10" }, ["No cost in this window"])
					: rowsTable(h, model, response, AsyncData.isRefreshing(model.breakdown.data)),
		}),
	])
}
