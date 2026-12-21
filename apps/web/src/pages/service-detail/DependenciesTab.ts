import { EMPTY_VALUE } from "@maple/ui/lib/empty-value"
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
import { dependencyServiceHref, type Detail } from "./state"
import type { DependencyBundle } from "./data"
import { barCell, headLabel, rangeNote, sortColumnHead, tableSkeletonHead, tableTitle } from "./TableCells"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { docsUrl } from "../../kit/docs"
import { Badge, type BadgeOptions } from "@maple/views/kit/Display"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Panel } from "@maple/views/kit/Panel"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { RowLink, Table, TableBody, TableCell, TableHeader, TableRow } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { ErrorRateValue, LatencyValue } from "@maple/views/kit/Values"

type H = Html.H<Message>

type KindBadge = Readonly<{ label: string; variant: NonNullable<BadgeOptions["variant"]>; icon: IconName }>

const BADGE = {
	service: { label: "Service", variant: "info", icon: "ServerIcon" },
	database: { label: "Database", variant: "chart-3", icon: "DatabaseIcon" },
	http: { label: "HTTP", variant: "sunken", icon: "GlobeIcon" },
	messaging: { label: "Queue", variant: "chart-4", icon: "PaperPlaneIcon" },
	rpc: { label: "RPC", variant: "chart-5", icon: "NetworkNodesIcon" },
} as const satisfies Record<DependencyKind, KindBadge>

const typeBadge = (h: H, kind: DependencyKind) => {
	const entry = BADGE[kind]
	return Badge(h, { variant: entry.variant, size: "sm", caps: true }).children(
		Icon(h, entry.icon, { size: 10 }),
		entry.label,
	)
}

/** "~" when estimated, with a hover title showing the sampling multiplier and traced rate. */
const sampledRate = (h: H, row: DependencyRow, serviceHref: string | undefined) => {
	const value = h.span
		.class(cn(row.hasSampling && "cursor-help", "tabular-nums text-xs text-foreground"))
		.children(row.hasSampling ? ["~"] : [], formatRate(row.callsPerSec))
	if (!row.hasSampling) return value
	const multiplier =
		row.tracedCallsPerSec > 0
			? Num.divideUnsafe(row.callsPerSec, row.tracedCallsPerSec)
			: row.samplingWeight
	const title = `Estimated ×${multiplier.toFixed(0)} from ${formatRate(row.tracedCallsPerSec)} traced req/s`
	return serviceHref === undefined
		? value.attr("title", title)
		: h.a
				.attrs({
					href: serviceHref,
					title,
					"aria-label": `Open ${row.name}, ${formatRate(row.callsPerSec)} req/s estimated`,
					tabindex: "-1",
					class: "pointer-events-auto",
				})
				.children(value)
}

const ROW_CLASS =
	"group/row h-11 cursor-pointer border-b last:border-b-0 hover:bg-surface-sunken active:bg-surface-sunken"
const ROW_FOCUS_CLASS =
	"focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"

/**
 * The p95 the rollup holds. A service edge stores an average and a max, so it shows no figure: a
 * dash that says so on hover. In a linked row the dash is a link too, so a click on it still opens
 * the service (the bar cells around it let the pointer through to the row's link).
 */
const p95Value = (h: H, row: DependencyRow, serviceHref: string | undefined) => {
	if (row.p95DurationMs > 0) {
		return LatencyValue(h, { ms: row.p95DurationMs, scale: "p95", className: "text-xs" })
	}
	const title = `No p95 is stored for this edge. Slowest call: ${formatLatency(row.maxDurationMs)}`
	const dash = Typography(h, { size: "xs", tone: "subtle" })
	return serviceHref === undefined
		? dash.attr("title", title).children(EMPTY_VALUE)
		: // Out of the tab order: the row's name is the link a keyboard reaches.
			h.a
				.attrs({
					href: serviceHref,
					title,
					// A dash names nothing: say where the link goes.
					"aria-label": `Open ${row.name}`,
					tabindex: "-1",
					class: "pointer-events-auto",
				})
				.children(dash.children(EMPTY_VALUE))
}

/** A row's cells. `serviceHref` makes the name the row's link, for a traced service. */
const dependencyCells = (
	h: H,
	row: DependencyRow,
	maxima: Readonly<{ calls: number; p95: number }>,
	serviceHref: string | undefined,
) => {
	// A bar cell is positioned, so it paints over the row link's overlay and would swallow the click.
	const through = serviceHref === undefined ? "" : "pointer-events-none"
	return [
		TableCell(h, "max-w-0 py-0 pl-4 align-middle").children(
			HStack(h, { gap: "2.5", shrink: true }).children(
				typeBadge(h, row.kind),
				VStack(h, { shrink: true, className: "leading-tight" }).children(
					serviceHref !== undefined
						? RowLink(h, { href: serviceHref, className: "flex min-w-0" }).children(
								ServiceLabel(h, {
									serviceName: row.name,
									dot: "sm",
									size: "xs",
									tone: "foreground",
								}),
							)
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
		barCell(
			h,
			{ value: row.callsPerSec, max: maxima.calls, tone: "calls", className: through },
			sampledRate(h, row, serviceHref),
		),
		barCell(
			h,
			{ value: row.errorRate > 0 ? row.errorRate : 0, max: 0.05, tone: "errors", className: through },
			ErrorRateValue(h, { rate: row.errorRate, className: "text-xs" }),
		),
		TableCell(h, "hidden py-0 text-right align-middle md:table-cell").children(
			LatencyValue(h, { ms: row.avgDurationMs, scale: "avg", className: "text-xs" }),
		),
		barCell(
			h,
			{ value: row.p95DurationMs, max: maxima.p95, tone: "latency", className: cn("pr-4", through) },
			p95Value(h, row, serviceHref),
		),
	]
}

/** A traced service's row opens that service; any other row opens the spans behind the edge. */
const dependencyRow = (
	h: H,
	model: Detail,
	row: DependencyRow,
	maxima: Readonly<{ calls: number; p95: number }>,
) => {
	if (row.kind === "service") {
		return TableRow(h, ROW_CLASS)
			.key(row.id)
			.children(dependencyCells(h, row, maxima, dependencyServiceHref(row.name, model.search)))
	}
	const open = Message.ClickedDependency({ whereClause: row.whereClause })
	return TableRow(h, cn(ROW_CLASS, ROW_FOCUS_CLASS))
		.attr("tabindex", "0")
		.key(row.id)
		.on("click", open)
		.on("keydown", ({ key }) => (key === "Enter" || key === " " ? open : undefined), {
			preventDefault: true,
		})
		.children(dependencyCells(h, row, maxima, undefined))
}

/** The span attributes a dependency is read from, in the order a span is typed by them. */
const NAMING_ATTRIBUTES = [
	"db.system.name",
	"messaging.system",
	"rpc.system.name",
	"server.address",
	"peer.service",
] as const

const dependenciesEmpty = (h: H) =>
	EmptyMessage(h, { className: "flex flex-col items-center gap-1" }).children(
		h.span("No downstream dependencies in this window"),
		Typography(h, { tone: "subtle" }).children(
			"A dependency is read from a client or producer span that carries ",
			Arr.flatMap(NAMING_ATTRIBUTES, (attribute, index) => [
				index === 0 ? "" : index === Num.decrement(NAMING_ATTRIBUTES.length) ? " or " : ", ",
				InlineCode(h).children(attribute),
			]),
			".",
		),
		h.span.class("mt-1").children(DocsLink(h, docsUrl("otelConventions", "service-map"))),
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
					// A kind badge and a name share this column: without a width the name truncates first.
					headLabel(h, ["Target"], "w-2/5 pl-4"),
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
									.children(dependenciesEmpty(h)),
							),
						]
					: Arr.map(sorted, (row) => dependencyRow(h, model, row, maxima)),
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
			h.div.class("flex flex-col gap-1 sm:contents").children(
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
				// No row with a stored p95 (a list of service edges only): the fact is left out.
				summary.topByLatency === undefined
					? []
					: headlineFact(
							h,
							"Slowest p95",
							summary.topByLatency.name,
							formatLatency(summary.topByLatency.p95DurationMs),
							cn(
								"text-foreground",
								latencyToneClass(summary.topByLatency.p95DurationMs, "p95"),
							),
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
	return VStack(h, { gap: "3", className: refreshingClass(isWaiting) })
		.attr("aria-busy", isWaiting ? "true" : undefined)
		.children(
			summary === undefined ? [] : [summaryStrip(h, summary)],
			seconds > TRACE_DETAIL_LIMIT_SECONDS ? [rangeNote(h, "Dependency")] : [],
			dependencyTable(h, model, rows),
		)
}
