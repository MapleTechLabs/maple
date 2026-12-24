import { formatRate } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import * as AsyncData from "@maple/views/data/async-data"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { Sparkline } from "@maple/views/kit/charts/Sparkline"
import { callsPerSecond, OPERATIONS_LIMIT, windowSeconds } from "./derive"
import { sortRows } from "../../kit/table-sort"
import { TRACE_DETAIL_LIMIT_SECONDS } from "./derive-tables"
import { ServiceDetailMessage as Message } from "./messages"
import type { Detail } from "./state"
import type { Operation } from "./data"
import { SPARKLINE_TOKEN } from "./panels"
import { barCell, headLabel, rangeNote, sortColumnHead, tableSkeletonHead, tableTitle } from "./TableCells"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { Html } from "effect/ui/html"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Panel } from "@maple/views/kit/Panel"
import { Skeleton, SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHeader, TableRow } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { ErrorRateValue, LatencyValue } from "@maple/views/kit/Values"

// The Operations tab: one table, p50 and the activity sparkline hidden below `md`.

type H = Html.H<Message>

const loadingState = (h: H) =>
	Panel(h).children(
		tableSkeletonHead(h, "Operations"),
		SkeletonList(h, {
			rows: 10,
			className: "gap-0",
			renderRow: () =>
				HStack(h, { gap: "3", className: stripClass("skeletonRow") }).children(
					Skeleton(h, { className: "h-3 flex-1" }),
					Skeleton(h, { className: "h-3 w-12" }),
					Skeleton(h, { className: "h-3 w-10" }),
					Skeleton(h, { className: "h-3 w-12" }),
					Skeleton(h, { className: "hidden h-5 w-24 md:block" }),
				),
		}),
	)

const operationRow = (
	h: H,
	op: Operation,
	context: Readonly<{ seconds: number; maxCalls: number; maxP95: number; color: string }>,
) => {
	const open = Message.ClickedOperation({ spanName: op.spanName })
	return TableRow(
		h,
		"group/row h-11 cursor-pointer border-b last:border-b-0 hover:bg-surface-sunken active:bg-surface-sunken focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
	)
		.attr("tabindex", "0")
		.key(op.spanName)
		.on("click", open)
		.on("keydown", ({ key }) => (key === "Enter" || key === " " ? open : undefined), {
			preventDefault: true,
		})
		.children(
			TableCell(h, "max-w-0 py-0 pl-4 align-middle").children(
				Typography(h, {
					size: "xs",
					tone: "foreground",
					mono: true,
					truncate: true,
					className: "block",
				})
					.attr("title", op.spanName)
					.children(op.spanName),
			),
			barCell(
				h,
				{ value: op.estimatedSpanCount, max: context.maxCalls, tone: "calls" },
				Typography(h, { size: "xs", tone: "foreground", numeric: true }).children(
					op.estimatedSpanCount > op.spanCount ? ["~"] : [],
					formatRate(callsPerSecond(op.estimatedSpanCount, context.seconds)),
				),
			),
			barCell(
				h,
				{ value: op.errorRate > 0 ? op.errorRate : 0, max: 0.05, tone: "errors" },
				ErrorRateValue(h, { rate: op.errorRate, className: "text-xs" }),
			),
			TableCell(h, "hidden py-0 text-right align-middle md:table-cell").children(
				LatencyValue(h, { ms: op.p50DurationMs, scale: "p50", className: "text-xs" }),
			),
			barCell(
				h,
				// p95 closes the row below md, where Activity hides.
				{
					value: op.p95DurationMs,
					max: context.maxP95,
					tone: "latency",
					className: "pr-4 md:pr-2.5",
				},
				LatencyValue(h, { ms: op.p95DurationMs, scale: "p95", className: "text-xs" }),
			),
			TableCell(h, "hidden py-0 pr-4 align-middle md:table-cell").children(
				Sparkline(h, {
					chartId: `ops-${op.spanName}`,
					values: Arr.map(op.sparkline, (point) => point.count),
					color: context.color,
					className: "ml-auto h-5 w-24",
					revision: 0,
					fillOpacity: [0.5, 0.1],
					onMessage: (message) => Message.GotChart({ chartId: "sparkline", message }),
				}),
			),
		)
}

const operationsTable = (
	h: H,
	model: Detail,
	operations: ReadonlyArray<Operation>,
	theme: ThemeColors | null,
) => {
	const sort = model.sorts.operations
	const seconds = model.window === null ? 0 : windowSeconds(model.window)
	const context = {
		seconds,
		maxCalls: Arr.reduce(operations, 0, (acc, op) => Num.ReducerMax.combine(acc, op.estimatedSpanCount)),
		maxP95: Arr.reduce(operations, 0, (acc, op) => Num.ReducerMax.combine(acc, op.p95DurationMs)),
		color: resolveColor(theme ?? {}, SPARKLINE_TOKEN),
	}
	const sorted = sortRows(operations, sort, (op, key) =>
		key === "errorRate"
			? op.errorRate
			: key === "p50DurationMs"
				? op.p50DurationMs
				: key === "p95DurationMs"
					? op.p95DurationMs
					: op.estimatedSpanCount,
	)
	const column = (sortKey: string, label: string, className?: string) =>
		sortColumnHead(h, { table: "operations", sortKey, label, sort, className })
	return Panel(h).children(
		tableTitle(h, { title: "Operations", count: operations.length }),
		Table(h).children(
			TableHeader(h).children(
				TableRow(h, "border-b").children(
					headLabel(h, ["Operation"], "pl-4"),
					column("estimatedSpanCount", "Calls /s"),
					column("errorRate", "Errors"),
					column("p50DurationMs", "p50", "hidden md:table-cell"),
					column("p95DurationMs", "p95", "pr-4 md:pr-2.5"),
					headLabel(h, ["Activity"], "hidden w-32 pr-4 text-right md:table-cell"),
				),
			),
			TableBody(h).children(
				sorted.length === 0
					? [
							TableRow(h).children(
								TableCell(h, "whitespace-normal p-0")
									.attr("colspan", "6")
									.children(
										EmptyMessage(h).children("No operations recorded in this window"),
									),
							),
						]
					: Arr.map(sorted, (op) => operationRow(h, op, context)),
			),
		),
	)
}

const retry = Message.ClickedRetry({ target: "Operations" })

/** The Operations tab: skeleton, error, or the sortable table (window note past 30 days). */
export const operationsTab = (h: H, model: Detail, theme: ThemeColors | null) =>
	AsyncData.match(model.operations, {
		onIdle: () => loadingState(h),
		onLoading: () => loadingState(h),
		onFailure: (failure) => ErrorState(h, { failure, title: "Couldn't load operations", onRetry: retry }),
		onStale: ({ error }) =>
			ErrorState(h, { failure: error, title: "Couldn't load operations", onRetry: retry }),
		onRefreshing: (operations) => operationsBody(h, model, operations, theme, true),
		onSuccess: (operations) => operationsBody(h, model, operations, theme, false),
	})

const operationsBody = (
	h: H,
	model: Detail,
	operations: ReadonlyArray<Operation>,
	theme: ThemeColors | null,
	isWaiting: boolean,
) => {
	const isLimited = model.window !== null && windowSeconds(model.window) > TRACE_DETAIL_LIMIT_SECONDS
	return VStack(h, { gap: "3", className: refreshingClass(isWaiting) })
		.attr("aria-busy", isWaiting ? "true" : undefined)
		.children(
			operations.length >= OPERATIONS_LIMIT
				? [
						Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
							`This list holds the ${OPERATIONS_LIMIT} busiest operations at most. If one is missing, narrow the time range or environment.`,
						),
					]
				: [],
			isLimited ? [rangeNote(h, "Operation")] : [],
			operationsTable(h, model, operations, theme),
		)
}
