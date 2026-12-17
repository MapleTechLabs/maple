// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The traffic tab's tables (Effect UI): the breakdown by one log attribute and the top error logs. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { VercelInfraBreakdownRow, VercelInfraProjectDetailResponse } from "@maple/domain/http"
import { errorRateClass } from "@maple/ui/lib/error-rate"
import { EMPTY_VALUE, formatBytes, formatErrorRate, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { FilterChip } from "@maple/views/kit/FilterChip"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { BackdropBar } from "@maple/views/kit/Meter"
import { Panel, PanelHeader, PanelTitle } from "@maple/views/kit/Panel"
import { RemovableChip } from "@maple/views/kit/RemovableChip"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Order } from "effect"
import { AsyncResult } from "effect/reactivity"
import { vercelProjectLogAttrs } from "../model/vercel/list-model"
import { type Clock, LEAD_COLUMN, ROW_CLASS } from "../model/vercel/view-parts"
import type { TimeSearch } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import { VercelBreakdownBy } from "../../../route/search"
import { ColumnHead, DataTable, DataTableEmpty, NUMERIC_CELL } from "../../../kit/DataTable"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SectionHeading } from "../../../kit/SectionHeading"
import { PickableRow } from "../vercel-kit/Rows"
import { type Dimension, DIMENSIONS } from "./dimensions"
import { type RequestFilter, RequestFilterChip } from "./TrafficSignals"

type H<M> = Html.H<M>

// Breakdown

const BREAKDOWN_ROWS = 10

const BreakdownRow = <M>(
	h: H<M>,
	row: VercelInfraBreakdownRow,
	options: Readonly<{ total: number; hasBytes: boolean; isSelected: boolean; onClick: M }>,
) => {
	const { total } = options
	const errorRate = row.requests > 0 ? Num.divideUnsafe(row.requests5xx, row.requests) : 0
	return PickableRow(
		h,
		{
			key: row.key,
			className: "relative",
			pick: { isSelected: options.isSelected, onClick: options.onClick },
		},
		[
			BackdropBar(h, { value: row.requests, max: total, className: "bg-primary-a2" }),
			Typography(h, {
				size: "xs",
				tone: row.key === "" ? "muted" : "foreground",
				mono: true,
				truncate: true,
				className: cn(LEAD_COLUMN, "relative"),
			})
				.attrs({ title: row.key })
				.children(row.key === "" ? "(none)" : row.key),
			h.span
				.attrs({
					class: cn(NUMERIC_CELL, "relative w-24 text-foreground-soft"),
					title: `${formatPercent(total > 0 ? Num.divideUnsafe(row.requests, total) : 0)} of listed requests`,
				})
				.children(formatNumber(row.requests)),
			h.span
				.class(cn(NUMERIC_CELL, "relative w-20 text-foreground-soft"))
				.children(formatNumber(row.requests5xx)),
			h.span
				.class(cn(NUMERIC_CELL, "relative w-20", errorRateClass(errorRate)))
				.children(formatErrorRate(errorRate)),
			h.span
				.class(cn(NUMERIC_CELL, "relative hidden w-20 text-foreground-soft md:block"))
				.children(
					row.cacheLookups === 0
						? EMPTY_VALUE
						: formatPercent(Num.divideUnsafe(row.cacheHits, row.cacheLookups)),
				),
			options.hasBytes
				? h.span
						.class(cn(NUMERIC_CELL, "relative hidden w-24 text-foreground-soft md:block"))
						.children(formatBytes(row.bytes))
				: null,
		],
	)
}

const BreakdownTable = <M>(
	h: H<M>,
	dimension: Dimension,
	rows: ReadonlyArray<VercelInfraBreakdownRow>,
	options: Readonly<{ isWaiting: boolean; picked: string | null; onRow: (value: string) => M }>,
): ReadonlyArray<View.Content<M> | null> => {
	const sorted = Arr.sort(
		rows,
		Order.mapInput(Order.flip(Order.Number), (row: VercelInfraBreakdownRow) => row.requests),
	)
	const shown = Arr.take(sorted, BREAKDOWN_ROWS)
	const total = Arr.reduce(rows, 0, (sum, row) => Num.sum(sum, row.requests))
	// Vercel sends a response size only on some plans and runtimes; a column of zeros says nothing.
	const hasBytes = Arr.some(rows, (row) => row.bytes > 0)
	const footer = ListFooter(h, {
		shown: shown.length,
		total: rows.length,
		noun: dimension.noun,
		align: "start",
		className: "gap-x-1 px-4 py-2",
		children: [Typography(h, { size: "3xs", tone: "muted", mono: true }).children("from the log drain")],
	})
	return [
		DataTable(
			h,
			{ ariaLabel: `Requests by ${dimension.column}`, isWaiting: options.isWaiting },
			[
				ColumnHead<M>(h, { label: dimension.column, width: LEAD_COLUMN }),
				ColumnHead<M>(h, { label: "Requests", width: "w-24", align: "right" }),
				ColumnHead<M>(h, { label: "5xx", width: "w-20", align: "right" }),
				ColumnHead<M>(h, { label: "Error rate", width: "w-20", align: "right" }),
				ColumnHead<M>(h, {
					label: "Cache hit",
					width: "w-20",
					align: "right",
					hidden: "hidden md:flex",
				}),
				...(hasBytes
					? [
							ColumnHead<M>(h, {
								label: "Bandwidth",
								width: "w-24",
								align: "right",
								hidden: "hidden md:flex",
							}),
						]
					: []),
			],
			shown.length === 0
				? [DataTableEmpty(h, ["No requests in this window"])]
				: Arr.map(shown, (row) =>
						BreakdownRow(h, row, {
							total,
							hasBytes,
							isSelected: options.picked === row.key,
							onClick: options.onRow(row.key),
						}),
					),
		),
		rows.length === 0 ? null : footer,
	]
}

/** The `status` narrowing: a removable chip once set, else the toggles that set it. */
const StatusFilter = <M>(
	h: H<M>,
	status: "4xx" | "5xx" | undefined,
	onStatus: (status: "4xx" | "5xx" | null) => M,
) =>
	status !== undefined
		? [RemovableChip(h, { label: `status = ${status}`, onRemove: onStatus(null) })]
		: Arr.map(["5xx", "4xx"] as const, (value) =>
				FilterChip(
					h,
					{
						isPressed: false,
						onClick: onStatus(value),
						size: "xs",
						hasDot: true,
						tone: value === "5xx" ? "crit" : "warn",
					},
					[`${value} only`],
				),
			)

export type BreakdownPanelOptions<M> = Readonly<{
	by: VercelBreakdownBy
	status: "4xx" | "5xx" | undefined
	filter: RequestFilter | null
	read: AsyncResult.AsyncResult<ReadonlyArray<VercelInfraBreakdownRow>, LoadFailure>
	onBy: (by: VercelBreakdownBy) => M
	onStatus: (status: "4xx" | "5xx" | null) => M
	/** A row's click, or (with null) the filter chip's way back to every request. */
	onRow: (value: string | null) => M
	onRetry: M
}>

/** `VercelBreakdownPanel`: the project's requests grouped by one log attribute. */
export const BreakdownPanel = <M>(h: H<M>, options: BreakdownPanelOptions<M>) => {
	const dimension = DIMENSIONS[options.by]
	const filter = options.filter
	const picked = filter !== null && filter.filterBy === options.by ? filter.filterValue : null
	const failure = (error: LoadFailure) => [
		ErrorState(h, {
			failure: error,
			title: `Couldn't load the ${dimension.column} breakdown`,
			onRetry: options.onRetry,
			variant: "row",
		}),
	]
	const body = AsyncResult.matchWithError(options.read, {
		onInitial: (): ReadonlyArray<View.Content<M> | null> => [
			Skeleton(h, { className: "mx-4 mb-3 h-40" }),
		],
		onError: failure,
		onDefect: () => [Skeleton(h, { className: "mx-4 mb-3 h-40" })],
		onSuccess: ({ value, waiting }) =>
			BreakdownTable(h, dimension, value, { isWaiting: waiting, picked, onRow: options.onRow }),
	})
	return Panel(h).children(
		PanelHeader(h, {
			divided: false,
			className: "gap-y-2 px-4 pt-2.5 pb-2",
			action: SegmentedSelect(h, {
				size: "xs",
				ariaLabel: "Breakdown dimension",
				options: Arr.map(VercelBreakdownBy.literals, (id) => ({
					value: id,
					label: DIMENSIONS[id].tab,
				})),
				value: options.by,
				onChange: options.onBy,
			}),
			content: HStack(h, { gap: "2", wrap: true }).children(
				PanelTitle(h).children("Breakdown"),
				...StatusFilter(h, options.status, options.onStatus),
				filter === null ? null : RequestFilterChip(h, filter, options.onRow(null)),
			),
		}),
		...body,
	)
}

// Top error logs

/** The error levels the logs explorer filters on for "error and fatal". */
const ERROR_SEVERITIES = ["ERROR", "FATAL"]

/** The logs explorer at this project's error and fatal logs, narrowed to a pattern's shared text. */
const patternLogsHref = (projectId: string, time: TimeSearch, search: string | null): string => {
	const errorLogs = { ...time, attrs: [...vercelProjectLogAttrs(projectId)], severities: ERROR_SEVERITIES }
	return hrefOf(AppRoute.Logs({ search: search === null ? errorLogs : { ...errorLogs, search } }))
}

type ErrorPattern = VercelInfraProjectDetailResponse["errors"][number]

const ErrorRow = <M>(h: H<M>, error: ErrorPattern, projectId: string, time: TimeSearch, clock: Clock) =>
	HStack(h, { align: "start", gap: "4", className: ROW_CLASS })
		.key(`${error.source}:${error.pattern}`)
		.children(
			VStack(h, { gap: "1", className: LEAD_COLUMN }).children(
				HStack(h, { gap: "2", align: "baseline", className: "min-w-0" }).children(
					error.source === ""
						? null
						: Badge(h, { variant: "muted", size: "xs", mono: true }).children(error.source),
					Typography(h, { size: "xs", tone: "foreground", mono: true, truncate: true })
						.attrs({ title: error.pattern })
						.children(error.pattern === "" ? "(empty message)" : error.pattern),
				),
				// The newest line in full: the pattern hides the ids and values that tell lines apart.
				Typography(h, {
					size: "2xs",
					tone: "muted",
					mono: true,
					className: "line-clamp-3 break-all whitespace-pre-wrap",
				})
					.attrs({ title: error.sample })
					.children(error.sample),
			),
			h.span.class(cn(NUMERIC_CELL, "w-16", TONE_TEXT.crit)).children(formatNumber(error.occurrences)),
			h.span.class("w-18 text-right").children(
				RelativeTime(h, {
					value: error.lastSeen,
					...clock,
					variant: "short",
					mono: true,
					className: typographyClass({ size: "2xs", tone: "muted" }),
				}),
			),
			HStack(h, { gap: "3", justify: "end", className: "w-28" }).children(
				error.traceId === null
					? null
					: Typography(h, { size: "xs" }).children(
							TextLink(h, {
								href: hrefOf(AppRoute.Trace({ traceId: error.traceId, search: {} })),
							})
								.attrs({ "aria-label": `Newest trace: ${error.pattern}` })
								.children("Trace"),
						),
				Typography(h, { size: "xs" }).children(
					TextLink(h, { href: patternLogsHref(projectId, time, error.search) })
						.attrs({ "aria-label": `Logs: ${error.pattern}` })
						.children("Logs"),
				),
			),
		)

export type TopErrorsOptions = Readonly<{
	errors: VercelInfraProjectDetailResponse["errors"]
	/** The window had more error logs than the patterns were clustered from. */
	capped: boolean
	sampled: number
	projectId: string
	time: TimeSearch
	clock: Clock
}>

export const TopErrors = <M>(h: H<M>, options: TopErrorsOptions) =>
	h.section.class("min-w-0 space-y-3").children(
		SectionHeading(h, {
			title: "Top errors",
			hint: options.capped
				? `error and fatal logs grouped by pattern, from the newest ${formatNumber(options.sampled)}`
				: "error and fatal logs grouped by pattern",
			count: String(options.errors.length),
			actions: Typography(h, { size: "xs" }).children(
				TextLink(h, {
					href: patternLogsHref(options.projectId, options.time, null),
					tone: "muted",
				}).children("Open in Logs"),
			),
		}),
		DataTable(
			h,
			{ ariaLabel: "Top errors" },
			[
				ColumnHead<M>(h, { label: "Pattern · newest line", width: LEAD_COLUMN }),
				ColumnHead<M>(h, { label: "Count", width: "w-16", align: "right" }),
				ColumnHead<M>(h, { label: "Last seen", width: "w-18", align: "right" }),
				ColumnHead<M>(h, { label: "Investigate", width: "w-28", align: "right" }),
			],
			options.errors.length === 0
				? [DataTableEmpty(h, ["No error logs in this window"])]
				: Arr.map(options.errors, (error) =>
						ErrorRow(h, error, options.projectId, options.time, options.clock),
					),
		),
	)

/** The logs explorer at this project's error logs. */
export const errorLogsHref = (projectId: string, time: TimeSearch): string =>
	hrefOf(AppRoute.Logs({ search: { ...time, attrs: [...vercelProjectLogAttrs(projectId)] } }))
