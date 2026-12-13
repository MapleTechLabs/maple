// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The breakdown panel (Effect UI): stored rows per dimension, or Cloudflare's live long tail. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatPercent } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { BadgeButton } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { Panel, PanelHeader, PanelTitle } from "@maple/views/kit/Panel"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { DateTime, Option, Number as Num, Array as Arr, String as Str } from "effect"
import type { BreakdownDimension, TopTraffic, ZoneBreakdown } from "../model/cloudflare/data"
import type { CloudflareFilters } from "../model/cloudflare/filters"
import type { Sort } from "../../../kit/table-sort"
import { BreakdownTable, Toolbar } from "./BreakdownTable"
import {
	type BreakdownSortKey,
	breakdownReason,
	DIMENSIONS,
	type DimensionDef,
	dimensionOf,
	warehouseTimeToMs,
} from "./derive"
import { PanelScope } from "./Scope"

/** A read as the panel draws it: the value (with its refresh flag) or the failure; neither is loading. */
export type Read<A> = Readonly<{ value: A | null; isWaiting: boolean; failure: LoadFailure | null }>

export type BreakdownMessages<M> = Readonly<{
	onDimension: (dimension: BreakdownDimension) => M
	onSearch: (value: string) => M
	onSearchLive: M
	onLeaveLive: M
	onSort: (key: BreakdownSortKey) => M
	onLiveSort: (key: BreakdownSortKey) => M
	onToggle: (dimension: DimensionDef, value: string) => M
	onRetry: M
	onRetryLive: M
}>

export type BreakdownInputs<M> = Readonly<{
	dimension: BreakdownDimension
	search: string
	sort: Sort<BreakdownSortKey>
	liveQuery: string | null
	liveSort: Sort<BreakdownSortKey>
	breakdown: Read<ZoneBreakdown>
	liveTraffic: Read<TopTraffic>
	filters: CloudflareFilters
	startTime: string
	timeZone: string
	messages: BreakdownMessages<M>
}>

/** ISO-8601 UTC to "Jul 28" (`formatDateInTimezone` without the year). */
const formatCollectedFrom = (iso: string, timeZone: string): string | null =>
	Option.match(DateTime.make(iso), {
		onNone: () => null,
		onSome: (date) =>
			new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric" }).format(
				date.epochMilliseconds,
			),
	})

/** The page filter a row click toggles, as the selected values. */
const selectedOf = (filters: CloudflareFilters, dimension: DimensionDef): ReadonlyArray<string> => {
	const value = filters[dimension.filterKey]
	return value === undefined || typeof value === "string" ? [] : value
}

const Busy = <M>(h: Html.H<M>, isWaiting: boolean) =>
	h.div.attrs({ class: refreshingClass(isWaiting), "aria-busy": isWaiting ? "true" : undefined })

const toolbarOf = <M>(
	h: Html.H<M>,
	inputs: BreakdownInputs<M>,
	count: number,
	meta: View.Content<M> | null,
) =>
	Toolbar(h, {
		search: inputs.search,
		dimension: dimensionOf(inputs.dimension),
		count,
		meta,
		onSearch: inputs.messages.onSearch,
	})

const StoredBody = <M>(h: Html.H<M>, inputs: BreakdownInputs<M>, data: ZoneBreakdown, isWaiting: boolean) => {
	const dimension = dimensionOf(inputs.dimension)
	const trimmed = Str.trim(inputs.search)
	const query = Str.toLowerCase(trimmed)
	const collectedFrom =
		data.coverageStart !== null &&
		warehouseTimeToMs(inputs.startTime) <
			Num.subtract(
				Option.getOrUndefined(DateTime.make(data.coverageStart))?.epochMilliseconds ?? Number.NaN,
				60_000,
			)
			? formatCollectedFrom(data.coverageStart, inputs.timeZone)
			: null
	const notCollected = data.coverageStart === null && data.totals.length === 0
	const matches =
		query === ""
			? data.totals
			: Arr.filter(data.totals, (row) => Str.includes(query)(Str.toLowerCase(row.key)))
	const canSearchLive = dimension.liveDimension !== undefined && trimmed !== ""
	const footer =
		data.totals.length === 0 && !canSearchLive
			? null
			: ListFooter(h, {
					shown: matches.length,
					total: data.totals.length,
					noun: dimension.noun,
					align: "start",
					className: "justify-start gap-x-3 gap-y-1 px-3 py-2 font-mono text-3xs",
					children: [
						...(collectedFrom === null
							? []
							: [h.span.children("collected from ", collectedFrom)]),
						...(canSearchLive
							? [
									TextLinkButton(h, {
										tone: "muted",
										isMono: true,
										size: "3xs",
										className: "ml-auto",
									})
										.on("click", inputs.messages.onSearchLive)
										.children("Search all ", dimension.noun, " in Cloudflare"),
								]
							: []),
					],
				})
	return Busy(h, isWaiting).children(
		toolbarOf(
			h,
			inputs,
			data.totals.length,
			// Below 99.5% the fold is actually hiding something; above it, saying so is noise.
			data.coverage < 0.995 && data.totals.length > 0
				? Typography(h, { size: "3xs", tone: "muted", mono: true }).children(
						formatPercent(data.coverage),
						" of zone requests",
					)
				: null,
		),
		BreakdownTable(h, {
			dimension,
			rows: matches,
			isWaiting,
			emptyMessage:
				query !== ""
					? `No listed ${dimension.noun} match "${trimmed}".`
					: notCollected
						? `Not collected for this period. ${dimension.column} data starts once the poller has run.`
						: "No traffic in this window",
			sort: inputs.sort,
			onSort: inputs.messages.onSort,
			selected: selectedOf(inputs.filters, dimension),
			onToggle: (value) => inputs.messages.onToggle(dimension, value),
		}),
		footer,
	)
}

const RowsSkeleton = <M>(h: Html.H<M>, first: string) =>
	h.div
		.class("space-y-2 px-3 pb-3")
		.children(
			Skeleton(h, { className: first }),
			Skeleton(h, { className: "h-4 w-5/6" }),
			Skeleton(h, { className: "h-4 w-2/3" }),
		)

const Stored = <M>(h: Html.H<M>, inputs: BreakdownInputs<M>) => {
	const read = inputs.breakdown
	if (read.value !== null) return StoredBody(h, inputs, read.value, read.isWaiting)
	if (read.failure !== null)
		return ErrorState(h, {
			failure: read.failure,
			title: `Couldn't load the ${Str.toLowerCase(dimensionOf(inputs.dimension).column)} breakdown`,
			variant: "quiet",
			onRetry: inputs.messages.onRetry,
			className: "px-3 pb-3",
		})
	return RowsSkeleton(h, "h-40 w-full")
}

const Live = <M>(h: Html.H<M>, inputs: BreakdownInputs<M>) => {
	const dimension = dimensionOf(inputs.dimension)
	const query = inputs.liveQuery ?? ""
	const meta = Typography(h, { size: "3xs", tone: "muted", mono: true }).children(
		"Live from Cloudflare · no history",
	)
	const read = inputs.liveTraffic
	const data = read.value
	if (data === null)
		return h.div.children(
			toolbarOf(h, inputs, 0, meta),
			read.failure === null
				? RowsSkeleton(h, "h-4 w-full")
				: ErrorState(h, {
						failure: read.failure,
						title: "Couldn't reach Cloudflare's analytics API for this zone",
						variant: "quiet",
						onRetry: inputs.messages.onRetryLive,
						className: "px-3 pb-3",
					}),
		)
	if (data.unavailableReason !== null)
		return h.div.children(
			toolbarOf(h, inputs, 0, meta),
			h.p
				.class("px-3 pb-3 font-mono text-2xs text-muted-foreground")
				.children("Cloudflare can't serve this breakdown: ", data.unavailableReason),
		)
	const attributed = Arr.reduce(data.rows, 0, (sum, row) => Num.sum(sum, row.requests))
	const rows = Arr.map(data.rows, (row) => ({
		key: row.key,
		requests: row.requests,
		errors5xx: 0,
		bytes: row.bytes,
		errorRate: row.errorRate,
		share: attributed > 0 ? Num.divideUnsafe(row.requests, attributed) : 0,
	}))
	return Busy(h, read.isWaiting).children(
		toolbarOf(h, inputs, rows.length, meta),
		BreakdownTable(h, {
			dimension,
			rows,
			isWaiting: read.isWaiting,
			emptyMessage: `No ${dimension.noun} match "${query}" in this window`,
			sort: inputs.liveSort,
			onSort: inputs.messages.onLiveSort,
			selected: null,
			onToggle: (value) => inputs.messages.onToggle(dimension, value),
		}),
		h.p
			.class("px-3 py-2 font-mono text-3xs text-muted-foreground")
			.children(
				"Cloudflare's top ",
				String(rows.length),
				' for "',
				query,
				'" · clear the filter to return to stored data',
			),
	)
}

/** One ranked table per dimension; rows filter the page; a live Cloudflare lookup for the long tail. */
export const BreakdownPanel = <M>(h: Html.H<M>, inputs: BreakdownInputs<M>) => {
	const dimension = dimensionOf(inputs.dimension)
	const isLive = inputs.liveQuery !== null
	const scope = PanelScope(h, {
		filters: inputs.filters,
		ignoredFilters: inputs.breakdown.value?.ignoredFilters,
		reason: breakdownReason(dimension),
		id: "cf-scope-breakdown",
	})
	return Panel(h, { className: "overflow-visible" }).children(
		PanelHeader(h, {
			divided: false,
			className: "gap-y-2 px-3 pt-2.5 pb-2",
			action: SegmentedSelect(h, {
				size: "xs",
				ariaLabel: "Breakdown dimension",
				options: Arr.map(DIMENSIONS, (d) => ({ value: d.id, label: d.tab })),
				value: inputs.dimension,
				onChange: inputs.messages.onDimension,
			}),
			content: HStack(h, { gap: "2", wrap: true }).children(
				PanelTitle(h).children("Breakdown"),
				isLive
					? BadgeButton(h, { variant: "meta", size: "xs", mono: true, weight: "normal" })
							.on("click", inputs.messages.onLeaveLive)
							.children("live", Icon(h, "XmarkIcon"))
					: (scope ?? null),
			),
		}),
		isLive ? Live(h, inputs) : Stored(h, inputs),
	)
}
