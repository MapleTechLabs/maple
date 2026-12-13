// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { formatErrorRate, formatLatency, formatRate, formatThroughput } from "@maple/ui/lib/format"
import { latencyToneClass } from "@maple/ui/lib/latency-tone"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { parseWarehouseDateTime } from "@maple/query-client"
import * as AsyncData from "@maple/views/data/async-data"
import { type IconName } from "@maple/views/kit/icon.helpers"
import {
	type DependencyRow,
	dependencyRows,
	type DependencySummary,
	dependencySummary,
	foldHostRows,
} from "./derive-dependencies"
import type { DependencyKind } from "./derive-panels"
import { sortRows } from "../../kit/table-sort"
import { TRACE_DETAIL_LIMIT_SECONDS } from "./derive-tables"
import { ServiceDetailMessage as Message } from "./messages"
import type { Detail } from "./state"
import type { DependencyBundle } from "./data"
import { barCell, headLabel, rangeNote, sortColumnHead, tableSkeletonHead, tableTitle } from "./TableCells"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHeader, TableRow } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { ErrorRateValue, LatencyValue } from "@maple/views/kit/Values"

// TODO(sampled-tooltip): an estimated rate's "Estimated ×N" tooltip is not ported (trigger only).

type H = Html.H<Message>

// `tone` recolours the neutral chip for a kind without a status tone.
type KindBadge = Readonly<{ label: string; variant?: "info"; tone?: string; icon: IconName }>

const BADGE = new Map<DependencyKind, KindBadge>([
	["service", { label: "Service", variant: "info", icon: "ServerIcon" }],
	["database", { label: "Database", tone: "bg-chart-3/10 text-chart-3", icon: "DatabaseIcon" }],
	["http", { label: "HTTP", tone: "bg-surface-sunken text-muted-foreground", icon: "GlobeIcon" }],
	["messaging", { label: "Queue", tone: "bg-chart-4/10 text-chart-4", icon: "PaperPlaneIcon" }],
	["rpc", { label: "RPC", tone: "bg-chart-5/10 text-chart-5", icon: "NetworkNodesIcon" }],
])

const typeBadge = (h: H, kind: DependencyKind) => {
	const entry: KindBadge = BADGE.get(kind) ?? { label: kind, icon: "GlobeIcon" }
	return Badge(h, {
		variant: entry.variant ?? "secondary",
		size: "sm",
		caps: true,
		className: entry.tone,
	}).children(Icon(h, entry.icon, { size: 10 }), entry.label)
}

/** "~" when estimated; an estimate carries its tooltip trigger. */
const sampledRate = (h: H, row: DependencyRow) =>
	h.span
		.class(cn(row.hasSampling && "cursor-help", "tabular-nums text-xs text-foreground"))
		.children(row.hasSampling ? ["~"] : [], formatRate(row.callsPerSec))

const dependencyRow = (h: H, row: DependencyRow, maxima: Readonly<{ calls: number; p95: number }>) =>
	TableRow(
		h,
		"group/row h-11 cursor-pointer border-b last:border-b-0 hover:bg-surface-sunken active:bg-surface-sunken focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
	)
		.attr("tabindex", "0")
		.key(row.id)
		.on("click", Message.ClickedDependency({ whereClause: row.whereClause }))
		.children(
			TableCell(h, "max-w-0 py-0 pl-4 align-middle").children(
				HStack(h, { gap: "2.5", shrink: true }).children(
					typeBadge(h, row.kind),
					VStack(h, { shrink: true, className: "leading-tight" }).children(
						row.kind === "service"
							? ServiceLabel(h, {
									serviceName: row.name,
									dot: "sm",
									size: "xs",
									tone: "foreground",
								})
							: Typography(h, {
									size: "xs",
									tone: "foreground",
									truncate: true,
									className: "min-w-0",
								})
									.attr("title", row.name)
									.children(row.name),
						row.subtitle === undefined
							? []
							: [
									Typography(h, { size: "3xs", tone: "subtle", truncate: true }).children(
										row.subtitle,
									),
								],
					),
				),
			),
			barCell(h, { value: row.callsPerSec, max: maxima.calls, tone: "calls" }, sampledRate(h, row)),
			barCell(
				h,
				{ value: row.errorRate > 0 ? row.errorRate : 0, max: 0.05, tone: "errors" },
				ErrorRateValue(h, { rate: row.errorRate, className: "text-xs" }),
			),
			TableCell(h, "hidden py-0 text-right align-middle md:table-cell").children(
				LatencyValue(h, { ms: row.avgDurationMs, scale: "avg", className: "text-xs" }),
			),
			barCell(
				h,
				{ value: row.p95DurationMs, max: maxima.p95, tone: "latency", className: "pr-4" },
				LatencyValue(h, { ms: row.p95DurationMs, scale: "p95", className: "text-xs" }),
			),
		)

const dependencyTable = (h: H, model: Detail, rows: ReadonlyArray<DependencyRow>) => {
	const sort = model.sorts.dependencies
	const maxima = Arr.reduce(rows, { calls: 0, p95: 0 }, (acc, row) => ({
		calls: Num.ReducerMax.combine(acc.calls, row.callsPerSec),
		p95: Num.ReducerMax.combine(acc.p95, row.p95DurationMs),
	}))
	const sorted = sortRows(rows, sort, (row, key) =>
		key === "errorRate" ? row.errorRate : key === "p95DurationMs" ? row.p95DurationMs : row.callsPerSec,
	)
	const column = (sortKey: string, label: string, className?: string) =>
		sortColumnHead(h, { table: "dependencies", sortKey, label, sort, className })
	return Panel(h).children(
		tableTitle(h, { title: "Dependencies", count: rows.length }),
		Table(h).children(
			TableHeader(h).children(
				TableRow(h, "border-b").children(
					headLabel(h, ["Target"], "pl-4"),
					column("callsPerSec", "Calls /s"),
					column("errorRate", "Errors"),
					headLabel(h, ["Avg"], "hidden text-right md:table-cell"),
					column("p95DurationMs", "p95", "pr-4"),
				),
			),
			TableBody(h).children(
				sorted.length === 0
					? [
							TableRow(h).children(
								TableCell(h, "whitespace-normal p-0")
									.attr("colspan", "5")
									.children(
										EmptyMessage(h).children(
											"No downstream dependencies in this window",
											h.span
												.class("mt-1 block text-foreground-subtle")
												.children(
													"Outgoing calls show up when client spans carry peer.service or server.address.",
												),
										),
									),
							),
						]
					: Arr.map(sorted, (row) => dependencyRow(h, row, maxima)),
			),
		),
	)
}

const headlineFact = (
	h: H,
	label: string,
	name: string,
	value: View.Content<Message> | string,
	valueClassName?: string,
) =>
	h.span
		.class("flex w-full items-baseline justify-between gap-1.5 sm:inline-flex sm:w-auto sm:justify-start")
		.children(
			HStack(h, { gap: "1.5", align: "baseline", shrink: true, as: "span" }).children(
				Eyebrow(h, {}, [label]),
				h.span.class("max-w-[60vw] truncate text-foreground sm:max-w-[140px]").children(name),
			),
			h.span.class(cn("shrink-0 tabular-nums", valueClassName ?? "text-foreground")).children(value),
		)

const summaryStrip = (h: H, summary: DependencySummary) =>
	h.div
		.class(
			"flex flex-col gap-2 text-2xs text-muted-foreground sm:flex-row sm:flex-wrap sm:items-baseline sm:gap-x-5 sm:gap-y-1",
		)
		.children(
			Typography(h, { tone: "subtle" }).children(summary.breakdown),
			h.span.class("hidden grow sm:block"),
			h.div
				.class("flex flex-col gap-1 sm:contents")
				.children(
					headlineFact(
						h,
						"Busiest",
						summary.topByCalls.name,
						`${summary.topByCalls.hasSampling ? "~" : ""}${formatThroughput(summary.topByCalls.callsPerSec, "/s")}`,
					),
					summary.topByErrors === undefined
						? headlineFact(h, "Errors", "none", "0%")
						: headlineFact(
								h,
								"Most errors",
								summary.topByErrors.name,
								formatErrorRate(summary.topByErrors.errorRate),
								cn(TONE_TEXT.crit),
							),
					headlineFact(
						h,
						"Slowest p95",
						summary.topByLatency.name,
						formatLatency(summary.topByLatency.p95DurationMs),
						cn("text-foreground", latencyToneClass(summary.topByLatency.p95DurationMs, "p95")),
					),
				),
		)

const loadingState = (h: H) =>
	Panel(h).children(
		tableSkeletonHead(h, "Dependencies"),
		VStack(h)
			.attr("aria-busy", "true")
			.children(
				Array.from({ length: 6 }, (_, index) =>
					HStack(h, { gap: "3", className: stripClass("skeletonRow") })
						.key(String(index))
						.children(
							Skeleton(h, { className: "h-4 w-16" }),
							Skeleton(h, { className: "h-3 flex-1" }),
							Skeleton(h, { className: "h-3 w-12" }),
							Skeleton(h, { className: "h-3 w-10" }),
							Skeleton(h, { className: "h-3 w-12" }),
						),
				),
			),
	)

/** The Dependencies tab: skeleton, error (first read only), or the summary strip, note and table. */
export const dependenciesTab = (h: H, model: Detail) =>
	AsyncData.match(model.dependencies, {
		onIdle: () => loadingState(h),
		onLoading: () => loadingState(h),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load dependencies",
				onRetry: Message.ClickedRetry({ target: "Dependencies" }),
			}),
		// A failed reload keeps the last rows on screen, as before.
		onStale: ({ data }) => dependenciesBody(h, model, data, false),
		onRefreshing: (bundle) => dependenciesBody(h, model, bundle, true),
		onSuccess: (bundle) => dependenciesBody(h, model, bundle, false),
	})

const dependenciesBody = (h: H, model: Detail, bundle: DependencyBundle, isWaiting: boolean) => {
	const window = model.window
	const startMs = window === null ? 0 : parseWarehouseDateTime(window.startTime)
	const endMs = window === null ? 0 : parseWarehouseDateTime(window.endTime)
	const seconds =
		startMs > 0 && endMs > 0
			? Num.ReducerMax.combine(Num.divideUnsafe(Num.subtract(endMs, startMs), 1000), 1)
			: 3600
	const rows = foldHostRows(dependencyRows(bundle, seconds))
	const summary = dependencySummary(rows)
	return h.div
		.class(cn(vstackClass({ gap: "3" }), refreshingClass(isWaiting)))
		.attr("aria-busy", isWaiting ? "true" : undefined)
		.children(
			summary === undefined ? [] : [summaryStrip(h, summary)],
			seconds > TRACE_DETAIL_LIMIT_SECONDS ? [rangeNote(h, "Dependency")] : [],
			dependencyTable(h, model, rows),
		)
}
