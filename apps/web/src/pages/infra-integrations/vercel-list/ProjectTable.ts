/** `VercelProjectTable` (Effect UI), as the Foldkit list's `view-table`: every forwarded project, problems first. */
import type { Html } from "effect/ui/html"
import type { VercelDeploymentSummary } from "@maple/domain/http"
import { ERROR_RATE_TEXT } from "@maple/ui/lib/error-rate"
import { EMPTY_VALUE, formatLatency, formatNumber, formatPercentColumn } from "@maple/ui/lib/format"
import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { CompactSearchInput } from "@maple/views/kit/CompactSearchInput"
import { Badge } from "@maple/views/kit/Display"
import { SegmentedBar } from "@maple/views/kit/Meter"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { deployLabel, deployTitle } from "../model/vercel/deploy-signals"
import type { VercelProjectRow } from "../model/vercel/list-model"
import {
	COLD_START_HEAVY_PERCENT,
	type ProjectHealth,
	productionDeployOf,
	SLOW_P95_MS,
} from "../model/vercel/overview-model"
import { type Clock, errorTone, percentText, projectHref } from "../model/vercel/view-parts"
import type { TimeSearch } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import { ColumnHead, DataTable, NUMERIC_CELL, DataTableRowLink, SkeletonRows } from "../../../kit/DataTable"
import { RelativeTime } from "../../../kit/RelativeTime"

type H<M> = Html.H<M>

const NAME = "w-0 flex-1 min-w-52"

// Lanes show from the page width where the row still fits: 496px of row at its shortest, 672 with
// the deploy, 800 with the mix, 960 in full, 992 with a wider deploy, plus 49px of gutter, panel border and scrollbar.
const DEPLOY = "hidden w-40 min-w-0 @min-[721px]/page:flex @min-[1041px]/page:w-48"
const MIX = "hidden w-28 @min-[849px]/page:flex"
const EXTRA = "hidden w-16 justify-end @min-[1009px]/page:flex"

export const HEALTH_TONE = {
	erroring: "crit",
	failedDeploy: "warn",
	slow: "warn",
	coldStarts: "warn",
	healthy: "ok",
	idle: "neutral",
} as const satisfies Record<ProjectHealth, Tone>

const columns = <M>(h: H<M>) => [
	ColumnHead<M>(h, { label: "Project", width: NAME }),
	ColumnHead<M>(h, { label: "Production deploy", width: DEPLOY }),
	ColumnHead<M>(h, { label: "Requests", width: "w-20", align: "right" }),
	ColumnHead<M>(h, { label: "Status mix", width: MIX }),
	ColumnHead<M>(h, { label: "5xx", width: "w-16", align: "right" }),
	ColumnHead<M>(h, { label: "Cache", width: EXTRA, align: "right" }),
	ColumnHead<M>(h, { label: "p95", width: "w-16", align: "right" }),
	ColumnHead<M>(h, { label: "Cold", width: EXTRA, align: "right" }),
]

const DeployCell = <M>(h: H<M>, deployment: VercelDeploymentSummary | null, clock: Clock) => {
	if (deployment === null)
		return Typography(h, { size: "2xs", tone: "muted", className: DEPLOY }).children(
			"no deploys recorded",
		)
	const failed = Str.toUpperCase(deployment.state) === "ERROR"
	const title = deployTitle(deployment)
	const label = deployLabel(deployment)
	return VStack(h, { gap: "0.5", className: DEPLOY }).children(
		HStack(h, { gap: "1.5", className: "min-w-0" }).children(
			StatusDot(h, { tone: failed ? "crit" : "ok" }),
			Typography(h, { size: "2xs", tone: "soft", mono: title === label, truncate: true })
				.attrs({ title: `${title} · ${deployment.id}` })
				.children(title),
		),
		HStack(h, { gap: "1", className: "min-w-0 pl-3" }).children(
			Typography(h, {
				size: "3xs",
				tone: failed ? "warning" : "muted",
				mono: true,
				className: "shrink-0",
			}).children(`${Str.toLowerCase(deployment.state)} ·`),
			RelativeTime(h, {
				value: deployment.createdAt,
				...clock,
				mono: true,
				className: "shrink-0 text-3xs text-muted-foreground",
			}),
			title === label
				? null
				: Typography(h, { size: "3xs", tone: "muted", mono: true, truncate: true }).children(
						`· ${label}`,
					),
		),
	)
}

/** 2xx-ish (everything not 4xx or 5xx), 4xx and 5xx shares, captioned with the share that matters. */
const StatusMix = <M>(h: H<M>, row: VercelProjectRow) => {
	if (row.requests === 0)
		return Typography(h, { size: "2xs", tone: "muted", mono: true, className: MIX }).children(
			"no requests",
		)
	const other = Num.ReducerMax.combine(
		0,
		Num.subtract(Num.subtract(row.requests, row.requests4xx), row.requests5xx),
	)
	const tone = errorTone(row.errorPercent)
	return HStack(h, { gap: "2.5", className: MIX }).children(
		SegmentedBar(h, {
			className: "w-12 shrink-0 gap-px bg-transparent",
			minVisible: 2,
			label: `other ${other}, 4xx ${row.requests4xx}, 5xx ${row.requests5xx}`,
			segments: [
				{ key: "ok", value: other, className: "bg-severity-info" },
				{ key: "4xx", value: row.requests4xx, className: "bg-severity-warn" },
				{ key: "5xx", value: row.requests5xx, className: "bg-severity-error" },
			],
		}),
		tone === "neutral"
			? Typography(h, { size: "2xs", tone: "muted", numeric: true, truncate: true }).children(
					`${formatPercentColumn(Num.divideUnsafe(row.requests4xx, row.requests))} 4xx`,
				)
			: Typography(h, { size: "2xs", tone: "error", numeric: true, truncate: true }).children(
					`${formatPercentColumn(Num.divideUnsafe(row.requests5xx, row.requests))} 5xx`,
				),
	)
}

const Numeric = <M>(h: H<M>, width: string, text: string, className: string, title?: string) =>
	h.div.attrs({ class: cn(NUMERIC_CELL, width, className), title }).children(text)

const Row = <M>(h: H<M>, view: VercelProjectRow, health: ProjectHealth, time: TimeSearch, clock: Clock) =>
	DataTableRowLink(h, projectHref(view.projectId, time))
		.key(view.projectId)
		.children(
			HStack(h, { gap: "2", className: NAME }).children(
				StatusDot(h, { tone: HEALTH_TONE[health] }),
				Typography(h, {
					size: "xs",
					tone: "foreground",
					weight: "medium",
					mono: true,
					truncate: true,
					className: "group-hover:text-primary",
				})
					.attrs({ title: view.name })
					.children(view.name),
				view.framework === null
					? null
					: Badge(h, { variant: "muted", size: "xs", mono: true, className: "shrink-0" }).children(
							view.framework,
						),
			),
			DeployCell(h, productionDeployOf(view), clock),
			Numeric(
				h,
				"w-20",
				formatNumber(view.requests),
				view.requests === 0 ? "text-muted-foreground" : "text-foreground",
			),
			StatusMix(h, view),
			Numeric(
				h,
				"w-16",
				view.requests === 0 ? EMPTY_VALUE : formatNumber(view.requests5xx),
				ERROR_RATE_TEXT[errorTone(view.errorPercent)],
			),
			Numeric(h, EXTRA, percentText(view.cacheHitPercent), "text-foreground-soft"),
			Numeric(
				h,
				"w-16",
				view.p95DurationMs === null ? EMPTY_VALUE : formatLatency(view.p95DurationMs),
				view.p95DurationMs === null
					? "text-muted-foreground"
					: view.p95DurationMs >= SLOW_P95_MS
						? "text-severity-warn"
						: "text-foreground-soft",
				view.p95DurationMs === null ? "This project sends no deployment traces" : "Edge request p95",
			),
			Numeric(
				h,
				EXTRA,
				percentText(view.coldStartPercent),
				view.coldStartPercent !== null && view.coldStartPercent >= COLD_START_HEAVY_PERCENT
					? "text-severity-warn"
					: "text-foreground-soft",
				view.coldStartPercent === null
					? "No function invocations traced"
					: "Cold starts of invocations",
			),
		)

export type ProjectTableOptions<M> = Readonly<{
	rows: ReadonlyArray<Readonly<{ row: VercelProjectRow; health: ProjectHealth }>>
	total: number
	query: string
	isFiltered: boolean
	notForwarded: ReadonlyArray<string>
	time: TimeSearch
	clock: Clock
	onSearch: (value: string) => M
	onClearSearch: M
	onClearFilters: M
}>

const Footer = <M>(h: H<M>, notForwarded: ReadonlyArray<string>) =>
	HStack(h, { gap: "3", justify: "between", className: "border-t px-4 py-2.5" }).children(
		Typography(h, { size: "2xs", tone: "muted", truncate: true }).children(
			notForwarded.length === 0
				? "Every project on the team is forwarded"
				: `${notForwarded.length} ${notForwarded.length === 1 ? "project" : "projects"} not forwarded · ${Arr.join(notForwarded, ", ")}`,
		),
		Typography(h, { size: "2xs", className: "shrink-0" }).children(
			TextLink(h, {
				href: hrefOf(AppRoute.Integrations({ search: { integration: "vercel" } })),
			}).children("Manage scope"),
		),
	)

export const ProjectTable = <M>(h: H<M>, options: ProjectTableOptions<M>) =>
	Panel(h).children(
		PanelHeader(h, {
			title: "Projects",
			scope: CompactSearchInput(h, {
				value: options.query,
				placeholder: "Filter projects…",
				ariaLabel: "Filter projects",
				onInput: options.onSearch,
				onClear: options.onClearSearch,
				className: "w-56",
			}),
			action: Typography(h, { size: "2xs", tone: "muted", mono: true }).children(
				options.isFiltered
					? `${options.rows.length} of ${options.total} projects`
					: `${options.total} ${options.total === 1 ? "project" : "projects"} · problems first`,
			),
		}),
		options.rows.length === 0
			? FilteredEmpty(h, {
					noun: "projects",
					description: "Clear the filters to see them all.",
					onClear: options.onClearFilters,
					clearLabel: "Clear filters",
				})
			: DataTable(
					h,
					{ ariaLabel: "Vercel projects", className: "border-y-0" },
					columns(h),
					Arr.map(options.rows, ({ row, health }) =>
						Row(h, row, health, options.time, options.clock),
					),
				),
		Footer(h, options.notForwarded),
	)

export const ProjectTableLoading = <M>(h: H<M>) =>
	Panel(h).children(
		DataTable(
			h,
			{ ariaLabel: "Vercel projects", isWaiting: true, className: "border-y-0" },
			columns(h),
			SkeletonRows(h, 5, () => [
				h.div.class(NAME).children(Skeleton(h, { className: "h-4 w-36" })),
				Skeleton(h, { className: cn("h-3", DEPLOY) }),
				Skeleton(h, { className: "h-3 w-20" }),
				Skeleton(h, { className: cn("h-1.5", MIX) }),
				Skeleton(h, { className: "h-3 w-16" }),
				Skeleton(h, { className: cn("h-3", EXTRA) }),
				Skeleton(h, { className: "h-3 w-16" }),
				Skeleton(h, { className: cn("h-3", EXTRA) }),
			]),
		),
	)
