// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One AWS kind's resource table and its loading state (Effect UI), as the Foldkit `view-table`. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { AWS_INFRA_KINDS, type AwsInfraKindId } from "@maple/domain/aws-infra"
import {
	EMPTY_VALUE,
	formatBytes,
	formatLatency,
	formatPercent,
	formatRate,
	formatUptime,
	pluralize,
} from "@maple/ui/lib/format"
import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { encodeJson } from "@maple/views/data/request-key"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Meter } from "@maple/views/kit/Meter"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"
import {
	cpuShare,
	HEALTH_TONE,
	HOT,
	lambdaErrorRate,
	lb5xxRate,
	memoryShare,
	perMinute,
	type ResourceView,
	resourceSearch,
	type SparkIndex,
	sparkPoints,
	tracedAs,
} from "../../../../page/infra-integrations/aws/derive"
import type { SparkWindow } from "../../../../page/infra-integrations/kit/window-sparkline"
import type { TracedService } from "../../../../page/infra-integrations/kit/traced"
import { formatUtilizationPercent } from "../../../../page/infra/kit/format"
import { AppRoute, hrefOf } from "../../../../route"
import { ColumnHead, DataTable, NUMERIC_CELL, ROW_LINK_CLASS, SkeletonRows } from "../../../kit/DataTable"
import { joinDot, WindowSparkline } from "../../../kit/InfraIntegrationParts"

export type TableContext = Readonly<{
	sparks: SparkIndex
	traced: ReadonlyArray<TracedService> | null
	window: SparkWindow
	windowMs: number
}>

type Cell = <M>(h: Html.H<M>, view: ResourceView, context: TableContext) => View.Content<M>

type Column = Readonly<{
	label: string
	width: string
	align?: "right"
	hidden?: string
	/** The "Traced as" column, dropped when no row in view is traced. */
	traced?: true
	cell: Cell
}>

const MUTED = typographyClass({ size: "2xs", tone: "muted", mono: true })
const NUMBER = cn(NUMERIC_CELL, typographyClass({ tone: "soft" }))

const reading = (view: ResourceView, key: string) => view.readings[key]?.value ?? null

const numberCell = <M>(h: Html.H<M>, text: string | null, tone?: "crit" | "warn") =>
	h.span
		.class(
			cn(
				text === null ? MUTED : NUMBER,
				tone === "crit" && "text-severity-error",
				tone === "warn" && "text-severity-warn",
			),
		)
		.children(text ?? EMPTY_VALUE)

/** A utilisation bar and its percent; a resource without the metric shows an empty track. */
const usageCell = <M>(h: Html.H<M>, label: string, fraction: number | null) => {
	const tone: Tone = fraction !== null && fraction >= HOT ? "warn" : "ok"
	return HStack(h, { gap: "2" }).children(
		Meter(h, {
			value: Math.min(fraction ?? 0, 1),
			tone,
			className: "h-1 w-20 shrink-0",
			label: fraction === null ? undefined : `${label} ${formatPercent(fraction)}`,
		}),
		// A fixed right-aligned slot, so "20%" and "1.7%" line up down the column.
		h.span
			.class("w-10 shrink-0 text-right")
			.children(
				numberCell(
					h,
					fraction === null ? null : formatUtilizationPercent(fraction),
					tone === "warn" ? "warn" : undefined,
				),
			),
	)
}

// A trend-only column passes no text; `null` is a figure that did not report.
const sparkCell = <M>(h: Html.H<M>, view: ResourceView, context: TableContext, text?: string | null) =>
	HStack(h, { gap: "2", className: "w-full" }).children(
		h.div.class(cn("shrink-0 text-chart-2", text === undefined ? "w-full" : "w-16")).children(
			WindowSparkline(h, {
				points: sparkPoints(context.sparks, view),
				window: context.window,
				color: "currentColor",
				className: "h-5",
				// Every AWS sparkline metric is a share or a count.
				floor: 0,
			}),
		),
		text === undefined ? null : numberCell(h, text),
	)

const tracedCell: Cell = (h, view, context) => {
	if (context.traced === null) return h.span.class(MUTED).children(EMPTY_VALUE)
	const service = tracedAs(context.traced, view)
	return service === null
		? h.span.class(MUTED).children("not traced")
		: InlineCode(h, { className: typographyClass({ size: "2xs", truncate: true }) }).children(
				service.serviceName,
			)
}

const perMinuteText = (view: ResourceView, key: string, context: TableContext) => {
	const total = reading(view, key)
	return total === null ? null : formatRate(perMinute(total, context.windowMs))
}

const rateCell = <M>(h: Html.H<M>, rate: number | null) =>
	numberCell(
		h,
		rate === null ? null : formatPercent(rate, { floor: 0.001 }),
		rate !== null && rate >= 0.01 ? "crit" : undefined,
	)

const bytesCell =
	(key: string): Cell =>
	(h, view) =>
		numberCell(h, reading(view, key) === null ? null : formatBytes(reading(view, key) ?? 0))

// Takes the row's slack once the name column hits its cap.
const TREND_WIDTH = "min-w-32 flex-1"

const cpu: Column = { label: "CPU", width: "w-36", cell: (h, view) => usageCell(h, "CPU", cpuShare(view)) }
const cpuTrend: Column = {
	label: "CPU trend",
	width: TREND_WIDTH,
	hidden: "hidden md:flex",
	cell: (h, view, context) => sparkCell(h, view, context),
}
const tracedAsColumn: Column = {
	label: "Traced as",
	width: "w-36",
	hidden: "hidden lg:flex",
	traced: true,
	cell: tracedCell,
}

const COLUMNS = {
	ecs: [
		cpu,
		{ label: "Memory", width: "w-36", cell: (h, view) => usageCell(h, "Memory", memoryShare(view)) },
		cpuTrend,
		tracedAsColumn,
	],
	ec2: [
		cpu,
		cpuTrend,
		{
			label: "Network in",
			width: "w-24",
			align: "right",
			hidden: "hidden lg:flex",
			cell: bytesCell("networkIn"),
		},
		{
			label: "Network out",
			width: "w-24",
			align: "right",
			hidden: "hidden lg:flex",
			cell: bytesCell("networkOut"),
		},
		{
			label: "Status checks",
			width: "w-24",
			align: "right",
			cell: (h, view) => {
				const failed = reading(view, "statusFailed")
				return numberCell(
					h,
					failed === null ? null : failed > 0 ? "failing" : "passing",
					failed !== null && failed > 0 ? "crit" : undefined,
				)
			},
		},
	],
	loadBalancers: [
		{
			label: "Requests / min",
			width: "w-36",
			cell: (h, view, context) => sparkCell(h, view, context, perMinuteText(view, "requests", context)),
		},
		{
			label: "5xx",
			width: "w-20",
			align: "right",
			cell: (h, view) => rateCell(h, lb5xxRate(view.readings)),
		},
		{
			label: "Avg response",
			width: "w-24",
			align: "right",
			cell: (h, view) => {
				const seconds = reading(view, "responseTime")
				return numberCell(h, seconds === null ? null : formatLatency(seconds * 1000))
			},
		},
	],
	rds: [
		cpu,
		{
			label: "Connections",
			width: "w-24",
			align: "right",
			cell: (h, view) => {
				const peak = view.readings["connections"]?.peak ?? null
				return numberCell(h, peak === null ? null : String(Math.round(peak)))
			},
		},
		{
			label: "Free storage",
			width: "w-24",
			align: "right",
			hidden: "hidden md:flex",
			cell: bytesCell("freeStorage"),
		},
		{
			label: "Free memory",
			width: "w-24",
			align: "right",
			hidden: "hidden lg:flex",
			cell: bytesCell("freeMemory"),
		},
	],
	lambda: [
		{
			label: "Invocations / min",
			width: "w-36",
			cell: (h, view, context) =>
				sparkCell(h, view, context, perMinuteText(view, "invocations", context)),
		},
		{
			label: "Errors",
			width: "w-20",
			align: "right",
			cell: (h, view) => rateCell(h, lambdaErrorRate(view.readings)),
		},
		{
			label: "Throttles",
			width: "w-20",
			align: "right",
			cell: (h, view) => {
				const throttles = reading(view, "throttles")
				return numberCell(
					h,
					throttles === null ? null : formatRate(throttles),
					throttles !== null && throttles > 0 ? "warn" : undefined,
				)
			},
		},
		{
			label: "Avg duration",
			width: "w-24",
			align: "right",
			hidden: "hidden md:flex",
			cell: (h, view) => {
				const ms = reading(view, "duration")
				return numberCell(h, ms === null ? null : formatLatency(ms))
			},
		},
		tracedAsColumn,
	],
	sqs: [
		{
			label: "Visible messages",
			width: "w-36",
			cell: (h, view, context) => {
				const visible = reading(view, "visible")
				return sparkCell(h, view, context, visible === null ? null : formatRate(visible))
			},
		},
		{
			label: "Oldest message",
			width: "w-24",
			align: "right",
			cell: (h, view) => {
				const age = view.readings["oldestAge"]?.peak ?? null
				return numberCell(
					h,
					age === null ? null : formatUptime(age),
					view.health === "warn" ? "warn" : undefined,
				)
			},
		},
		{
			label: "Sent / min",
			width: "w-24",
			align: "right",
			hidden: "hidden md:flex",
			cell: (h, view, context) => numberCell(h, perMinuteText(view, "sent", context)),
		},
	],
} satisfies Record<AwsInfraKindId, ReadonlyArray<Column>>

const columnsOf = (kind: AwsInfraKindId, showTraced = true): ReadonlyArray<Column> =>
	showTraced ? COLUMNS[kind] : Arr.filter(COLUMNS[kind], (column: Column) => column.traced !== true)

/** False once the traced services loaded and none of the rows matches one. */
const anyTraced = (views: ReadonlyArray<ResourceView>, traced: TableContext["traced"]): boolean =>
	traced === null || Arr.some(views, (view) => tracedAs(traced, view) !== null)

// Grows far ahead of a CPU trend column, so it reaches its cap before the trend widens.
const NAME_WIDTH = "w-0 min-w-48 max-w-[480px] flex-[999_1_0%]"

const heads = <M>(h: Html.H<M>, kind: AwsInfraKindId, nameLabel: string, showTraced = true) => [
	ColumnHead(h, { label: nameLabel, width: NAME_WIDTH }),
	...Arr.map(columnsOf(kind, showTraced), (column) =>
		ColumnHead(h, {
			label: column.label,
			width: column.width,
			align: column.align,
			hidden: column.hidden,
		}),
	),
]

export const AwsTableLoading = <M>(h: Html.H<M>, kind: AwsInfraKindId, nameLabel: string) =>
	DataTable(
		h,
		{ ariaLabel: `AWS ${nameLabel}` },
		heads(h, kind, nameLabel),
		SkeletonRows(h, 5, () => [
			h.div
				.class(cn(NAME_WIDTH, "space-y-1.5"))
				.children(Skeleton(h, { className: "h-3.5 w-36" }), Skeleton(h, { className: "h-2.5 w-48" })),
			...Arr.map(columnsOf(kind), (column) =>
				Skeleton(h, { className: cn("h-3", column.width, column.hidden) }),
			),
		]),
	)

/** "prod · us-east-1", or the reason it needs a look. */
const subline = (view: ResourceView): string => joinDot([view.cluster, view.region])

const row = <M>(h: Html.H<M>, view: ResourceView, context: TableContext, showTraced: boolean) =>
	h.a
		.key(encodeJson(view.keys))
		.attrs({
			class: ROW_LINK_CLASS,
			href: hrefOf(
				AppRoute.InfraAwsResource({ kind: view.kind, name: view.name, search: resourceSearch(view) }),
			),
		})
		.children(
			h.div.class(cn("flex items-start gap-2.5", NAME_WIDTH)).children(
				// Idle is a hollow ring, as on GCP: nothing wrong, nothing running.
				view.health === "idle"
					? StatusDot(h, { tone: "custom", className: "mt-1.5 border border-foreground-subtle" })
					: StatusDot(h, { tone: HEALTH_TONE[view.health], className: "mt-1.5" }),
				VStack(h, { gap: "0.5", shrink: true }).children(
					Typography(h, {
						size: "xs",
						tone: "foreground",
						weight: "medium",
						mono: true,
						truncate: true,
						className: "group-hover:text-primary",
					})
						.attr("title", view.name)
						.children(view.name),
					h.span
						.class(
							cn(
								typographyClass({ size: "xs", mono: true, truncate: true }),
								view.health === "crit"
									? "text-severity-error"
									: view.health === "warn"
										? "text-severity-warn"
										: "text-muted-foreground",
							),
						)
						.children(
							view.reason === null ? subline(view) : joinDot([subline(view), view.reason]),
						),
				),
			),
			...Arr.map(columnsOf(view.kind, showTraced), (column) =>
				h.div
					.class(cn("flex", column.width, column.hidden, column.align === "right" && "justify-end"))
					.children(column.cell(h, view, context)),
			),
		)

export type AwsTableOptions = Readonly<{
	kind: AwsInfraKindId
	nameLabel: string
	views: ReadonlyArray<ResourceView>
	/** Every row before the search filter: a search must not hide the column. */
	allViews: ReadonlyArray<ResourceView>
	context: TableContext
	isWaiting: boolean
}>

export const AwsTable = <M>(h: Html.H<M>, options: AwsTableOptions) => {
	const showTraced = anyTraced(options.allViews, options.context.traced)
	const table = DataTable(
		h,
		{ ariaLabel: `AWS ${options.nameLabel}`, isWaiting: options.isWaiting },
		heads(h, options.kind, options.nameLabel, showTraced),
		Arr.map(options.views, (view) => row(h, view, options.context, showTraced)),
	)
	const hasTracedColumn = Arr.some(COLUMNS[options.kind], (column: Column) => column.traced === true)
	return showTraced || !hasTracedColumn
		? table
		: VStack(h).children(
				table,
				h.p
					.class("px-4 pt-2 font-prose text-xs text-muted-foreground")
					.children(
						`None of these ${pluralize(2, AWS_INFRA_KINDS[options.kind].noun)} are traced yet.`,
					),
			)
}
