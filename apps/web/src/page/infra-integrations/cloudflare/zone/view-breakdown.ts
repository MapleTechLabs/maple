import type { CloudflareFilters } from "../filters"
import { errorRateClass } from "@maple/ui/lib/error-rate"
import { EMPTY_VALUE, formatBytes, formatErrorRate, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { AsyncData } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { compactSearchInput } from "@maple/views/ui/compact-search-input"
import { badge } from "@maple/views/ui/display"
import { icon } from "@maple/views/ui/icon"
import { pressable } from "@maple/views/ui/pressable"
import { textLink } from "@maple/views/ui/text-link"
import { listFooter } from "@maple/views/ui/list-footer"
import { panel, panelHeader, panelTitle } from "@maple/views/ui/panel"
import { segmentedSelect } from "@maple/views/ui/segmented-select"
import { skeleton } from "@maple/views/ui/skeleton"
import { errorState } from "@maple/views/ui/error-state"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { columnHead, dataTable, dataTableEmpty } from "../../../kit/data-table"
import { type Sort, sortRowsByField } from "../../../kit/table-sort"
import type { BreakdownTotal, ZoneBreakdown } from "../data"
import { DIMENSIONS, type DimensionDef, dimensionOf } from "./derive"
import { type BreakdownSortKey, Message, type Model } from "./model"
import { SCOPE_IDS } from "./view-sections"
import { panelScope, type Trigger } from "./view-scope"
import { typography } from "@maple/views/ui/typography"
import { hstack, hstackClass } from "@maple/views/ui/stack"
import { stripClass } from "@maple/views/ui/rule"
import { columnClass } from "@maple/views/ui/column"
import { Array as Arr, String as Str } from "effect"

// One ranked table per dimension, rows filter the page, and a live Cloudflare lookup for the long tail.

type H = HtmlBuilder<Message>

const ROW_CLASS = hstackClass({
	gap: "4",
	className: stripClass("hoverRow"),
})

const warehouseTimeToMs = (value: string) => new Date(`${Str.replace(" ", "T")(value)}Z`).getTime()

/** ISO-8601 UTC → "Jul 28" (`formatDateInTimezone` without the year). */
const formatCollectedFrom = (iso: string, timeZone: string): string | null =>
	Number.isNaN(new Date(iso).getTime())
		? null
		: new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric" }).format(new Date(iso))

/** The row's background filled to its share. */
const shareBarStyle = (share: number): Readonly<Record<string, string>> | undefined => {
	const pct = Math.min(100, share * 100)
	if (!Number.isFinite(pct) || pct < 0.5) return undefined
	const fill = "color-mix(in oklab, var(--primary) 14%, transparent)"
	return {
		"background-image": `linear-gradient(to right, ${fill} 0%, ${fill} ${pct}%, transparent ${pct}%)`,
	}
}

const compactFilterInput = (h: H, value: string, placeholder: string, label: string): Html =>
	compactSearchInput(h, {
		value,
		placeholder,
		ariaLabel: label,
		onInput: (next) => Message.ChangedBreakdownSearch({ value: next }),
		onClear: Message.ChangedBreakdownSearch({ value: "" }),
		className: "min-w-0 max-w-xs flex-1",
	})

const toolbar = (h: H, model: Model, dimension: DimensionDef, count: number, meta: Html | null): Html =>
	hstack(h, { align: "center", justify: "between", wrap: true, className: "gap-x-3 gap-y-2 px-3 pb-2" }, [
		compactFilterInput(
			h,
			model.breakdownSearch,
			`Filter ${count} ${dimension.noun}`,
			`Filter the listed ${dimension.noun}`,
		),
		...(meta === null ? [] : [meta]),
	])

const table = (
	h: H,
	options: Readonly<{
		dimension: DimensionDef
		rows: ReadonlyArray<BreakdownTotal>
		isWaiting: boolean
		emptyMessage: string
		sort: Sort<BreakdownSortKey>
		onSort: (key: BreakdownSortKey) => Message
		/** Live rows are not page filters: the warehouse has no slice for them. */
		selected: ReadonlyArray<string> | null
	}>,
): Html => {
	const sorted = sortRowsByField(options.rows, options.sort)
	const head = (label: string, key: BreakdownSortKey, width: string, hidden?: string) =>
		columnHead(h, {
			label,
			width,
			hidden,
			align: key === "key" ? "left" : "right",
			sort: { onSort: options.onSort(key), isActive: options.sort.key === key, dir: options.sort.dir },
		})
	const { dimension } = options
	return dataTable(
		h,
		{
			ariaLabel: `${dimension.column} breakdown`,
			isWaiting: options.isWaiting,
		},
		[
			head(dimension.column, "key", columnClass({ min: "56" })),
			head("Requests", "requests", "w-28"),
			head("Error rate", "errorRate", "w-24"),
			head("Bandwidth", "bytes", "w-24", "hidden md:flex"),
		],
		sorted.length === 0
			? [dataTableEmpty(h, [options.emptyMessage])]
			: Arr.map(sorted, (row) => {
					const label = row.key || EMPTY_VALUE
					const isSelected = options.selected?.includes(row.key) === true
					const style = shareBarStyle(row.share)
					return h.div(
						[
							h.Key(row.key),
							h.Class(ROW_CLASS),
							...(style === undefined ? [] : [h.Style(style)]),
						],
						[
							h.div(
								[h.Class("w-0 min-w-56 flex-1 truncate")],
								[
									options.selected === null
										? h.span(
												[
													h.Class(
														"block max-w-full truncate font-mono text-xs text-foreground",
													),
												],
												[label],
											)
										: pressable(
												h,
												{
													onClick: Message.ToggledFilter({
														key: dimension.filterKey,
														value: row.key,
													}),
													isSelected,
													className: cn(
														"max-w-full truncate rounded-xs font-mono text-xs underline-offset-2 hover:underline active:underline focus-visible:outline-1 focus-visible:outline-ring",
														isSelected ? "text-primary" : "text-foreground",
													),
													attributes: [h.Title(`Filter this page by ${label}`)],
												},
												[label],
											),
								],
							),
							h.div(
								[
									h.Class(
										"w-28 text-right font-mono text-xs tabular-nums text-foreground-soft",
									),
									h.Title(`${formatPercent(row.share)} of listed requests`),
								],
								[formatNumber(row.requests)],
							),
							h.div(
								[
									h.Class(
										cn(
											"w-24 text-right font-mono text-xs tabular-nums",
											errorRateClass(row.errorRate),
										),
									),
								],
								[formatErrorRate(row.errorRate)],
							),
							h.div(
								[
									h.Class(
										"hidden w-24 text-right font-mono text-xs tabular-nums text-foreground-soft md:block",
									),
								],
								[formatBytes(row.bytes)],
							),
						],
					)
				}),
	)
}

/** The page filter a row click toggles, as the selected values. */
const selectedOf = (filters: CloudflareFilters, dimension: DimensionDef): ReadonlyArray<string> => {
	const value = filters[dimension.filterKey]
	return value === undefined || typeof value === "string" ? [] : value
}

const storedSkeleton = (h: H): Html =>
	h.div(
		[h.Class("space-y-2 px-3 pb-3")],
		[skeleton(h, "h-40 w-full"), skeleton(h, "h-4 w-5/6"), skeleton(h, "h-4 w-2/3")],
	)

const stored = (
	h: H,
	model: Model,
	dimension: DimensionDef,
	filters: CloudflareFilters,
	startTime: string,
	timeZone: string,
): Html => {
	const body = (data: ZoneBreakdown, isWaiting: boolean): Html => {
		const query = Str.toLowerCase(Str.trim(model.breakdownSearch))
		const collectedFrom =
			data.coverageStart !== null &&
			warehouseTimeToMs(startTime) < new Date(data.coverageStart).getTime() - 60_000
				? formatCollectedFrom(data.coverageStart, timeZone)
				: null
		const notCollected = data.coverageStart === null && data.totals.length === 0
		const matches =
			query === ""
				? data.totals
				: Arr.filter(data.totals, (row) => Str.includes(query)(Str.toLowerCase(row.key)))
		const canSearchLive = dimension.liveDimension !== undefined && Str.trim(model.breakdownSearch) !== ""
		const footerExtras = [
			...(collectedFrom === null ? [] : [h.span([], ["collected from ", collectedFrom])]),
			...(canSearchLive
				? [
						textLink(
							h,
							{
								tone: "muted",
								isMono: true,
								size: "3xs",
								className: "ml-auto",
								onClick: Message.ClickedSearchLive(),
							},
							["Search all ", dimension.noun, " in Cloudflare"],
						),
					]
				: []),
		]
		const footer =
			data.totals.length === 0 && !canSearchLive
				? null
				: listFooter(h, {
						shown: matches.length,
						total: data.totals.length,
						noun: dimension.noun,
						align: "start",
						className: "justify-start gap-x-3 gap-y-1 px-3 py-2 font-mono text-3xs",
						children: footerExtras,
					})
		return h.div(
			[h.Class(refreshingClass(isWaiting)), ...(isWaiting ? [h.AriaBusy(true)] : [])],
			[
				toolbar(
					h,
					model,
					dimension,
					data.totals.length,
					// Below 99.5% the fold is actually hiding something; above it, saying so is noise.
					data.coverage < 0.995 && data.totals.length > 0
						? typography(h, { size: "3xs", tone: "muted", mono: true }, [
								formatPercent(data.coverage),
								" of zone requests",
							])
						: null,
				),
				table(h, {
					dimension,
					rows: matches,
					isWaiting,
					emptyMessage:
						query !== ""
							? `No listed ${dimension.noun} match "${Str.trim(model.breakdownSearch)}".`
							: notCollected
								? `Not collected for this period. ${dimension.column} data starts once the poller has run.`
								: "No traffic in this window",
					sort: model.breakdownSort,
					onSort: (key) => Message.ClickedBreakdownSort({ key }),
					selected: selectedOf(filters, dimension),
				}),
				...(footer === null ? [] : [footer]),
			],
		)
	}
	return AsyncData.match(model.breakdown.data, {
		onIdle: () => storedSkeleton(h),
		onLoading: () => storedSkeleton(h),
		onFailure: (failure) => breakdownError(h, dimension, failure),
		onStale: ({ error }) => breakdownError(h, dimension, error),
		onSuccess: (data) => body(data, false),
		onRefreshing: (data) => body(data, true),
	})
}

const breakdownError = (h: H, dimension: DimensionDef, failure: LoadFailure): Html =>
	errorState(h, {
		failure,
		title: `Couldn't load the ${Str.toLowerCase(dimension.column)} breakdown`,
		variant: "quiet",
		onRetry: Message.ClickedRetryBreakdown(),
		className: "px-3 pb-3",
	})

const liveError = (h: H, model: Model, dimension: DimensionDef, liveMeta: Html, failure: LoadFailure): Html =>
	h.div(
		[],
		[
			toolbar(h, model, dimension, 0, liveMeta),
			errorState(h, {
				failure,
				title: "Couldn't reach Cloudflare's analytics API for this zone",
				variant: "quiet",
				onRetry: Message.ClickedRetryLiveTraffic(),
				className: "px-3 pb-3",
			}),
		],
	)

const live = (h: H, model: Model, dimension: DimensionDef): Html => {
	const query = model.liveQuery ?? ""
	const liveMeta = typography(h, { size: "3xs", tone: "muted", mono: true }, [
		"Live from Cloudflare · no history",
	])
	return AsyncData.match(model.liveTraffic.data, {
		onIdle: () => liveLoading(h, model, dimension, liveMeta),
		onLoading: () => liveLoading(h, model, dimension, liveMeta),
		onFailure: (failure) => liveError(h, model, dimension, liveMeta, failure),
		onStale: ({ error }) => liveError(h, model, dimension, liveMeta, error),
		onSuccess: (data) => liveBody(h, model, dimension, data, false, query, liveMeta),
		onRefreshing: (data) => liveBody(h, model, dimension, data, true, query, liveMeta),
	})
}

const liveLoading = (h: H, model: Model, dimension: DimensionDef, meta: Html): Html =>
	h.div(
		[],
		[
			toolbar(h, model, dimension, 0, meta),
			h.div(
				[h.Class("space-y-2 px-3 pb-3")],
				[skeleton(h, "h-4 w-full"), skeleton(h, "h-4 w-5/6"), skeleton(h, "h-4 w-2/3")],
			),
		],
	)

const liveBody = (
	h: H,
	model: Model,
	dimension: DimensionDef,
	data: Readonly<{ unavailableReason: string | null; rows: ReadonlyArray<Omit<BreakdownTotal, "share">> }>,
	isWaiting: boolean,
	query: string,
	meta: Html,
): Html => {
	if (data.unavailableReason !== null) {
		return h.div(
			[],
			[
				toolbar(h, model, dimension, 0, meta),
				h.p(
					[h.Class("px-3 pb-3 font-mono text-2xs text-muted-foreground")],
					["Cloudflare can't serve this breakdown: ", data.unavailableReason],
				),
			],
		)
	}
	const attributed = Arr.reduce(data.rows, 0, (sum, row) => sum + row.requests)
	const rows = Arr.map(data.rows, (row) => ({
		key: row.key,
		requests: row.requests,
		errors5xx: 0,
		bytes: row.bytes,
		errorRate: row.errorRate,
		share: attributed > 0 ? row.requests / attributed : 0,
	}))
	return h.div(
		[h.Class(refreshingClass(isWaiting)), ...(isWaiting ? [h.AriaBusy(true)] : [])],
		[
			toolbar(h, model, dimension, rows.length, meta),
			table(h, {
				dimension,
				rows,
				isWaiting,
				emptyMessage: `No ${dimension.noun} match "${query}" in this window`,
				sort: model.liveSort,
				onSort: (key) => Message.ClickedLiveSort({ key }),
				selected: null,
			}),
			h.p(
				[h.Class("px-3 py-2 font-mono text-3xs text-muted-foreground")],
				[
					"Cloudflare's top ",
					String(rows.length),
					' for "',
					query,
					'" · clear the filter to return to stored data',
				],
			),
		],
	)
}

export const breakdownPanel = (
	h: H,
	model: Model,
	options: Readonly<{ filters: CloudflareFilters; startTime: string; timeZone: string; trigger: Trigger }>,
): Html => {
	const dimension = dimensionOf(model)
	const isLive = model.liveQuery !== null
	const ignoredFilters = AsyncData.isSuccess(model.breakdown.data)
		? model.breakdown.data.data.ignoredFilters
		: undefined
	const scope = panelScope(h, {
		filters: options.filters,
		ignoredFilters,
		reason: breakdownReason(dimension),
		id: SCOPE_IDS.breakdown,
		trigger: options.trigger,
	})
	return panel(h, { className: "overflow-visible" }, [
		panelHeader(h, {
			divided: false,
			className: "gap-y-2 px-3 pt-2.5 pb-2",
			action: segmentedSelect(h, {
				size: "xs",
				ariaLabel: "Breakdown dimension",
				options: Arr.map(DIMENSIONS, (d) => ({ value: d.id, label: d.tab })),
				value: model.dimension,
				onChange: (next) => Message.ClickedDimension({ dimension: next }),
			}),
			children: [
				hstack(h, { gap: "2", wrap: true }, [
					panelTitle(h, ["Breakdown"]),
					...(isLive
						? [
								badge(
									h,
									{
										variant: "meta",
										size: "xs",
										mono: true,
										weight: "normal",
										onClick: Message.ClickedLeaveLive(),
									},
									["live", icon(h, "XmarkIcon")],
								),
							]
						: scope === undefined
							? []
							: [scope]),
				]),
			],
		}),
		isLive
			? live(h, model, dimension)
			: stored(h, model, dimension, options.filters, options.startTime, options.timeZone),
	])
}

export const breakdownReason = (dimension: DimensionDef) =>
	`This breakdown is grouped by ${Str.toLowerCase(dimension.column)}`
