/** The Cloudflare Worker and queue tables (Effect UI), as the Foldkit `view-tables`. */
import { HStack } from "@maple/views/kit/Stack"
import type { Html } from "effect/ui/html"
import { errorRateClass } from "@maple/ui/lib/error-rate"
import { EMPTY_VALUE, formatBytes, formatErrorRate, formatLatency, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { columnClass } from "@maple/views/kit/column.helpers"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { QueueRow } from "../model/cloudflare/data"
import {
	CPU_HEAVY_P99_MS,
	SLOW_P99_MS,
	WORKER_HEALTH_TONE,
	workerHealth,
	type WorkerListRow,
	workerRowKey,
} from "../model/cloudflare/list-model"
import type { QueueSortKey } from "./def"
import { type Sort, sortRowsByField } from "../../../kit/table-sort"
import { AppRoute, hrefOf } from "../../../route"
import {
	ColumnHead,
	DataTable,
	DataTableEmpty,
	NUMERIC_CELL,
	DataTableRowLink,
	SkeletonRows,
} from "../../../kit/DataTable"
import { MetaLine } from "../../../kit/InfraRowParts"
import type { TimeSearch } from "../../../kit/time-controls"

// Workers: 600px of row at its shortest, 696 with CPU, 824 with the account. Queues: 640, 768 with
// the size. Each lane shows once the page holds its row plus 56px of gutter and scrollbar.
const CPU_LANE = "hidden @min-[752px]/page:flex"
const ACCOUNT_LANE = "hidden @min-[880px]/page:flex"
const QUEUE_SIZE_LANE = "hidden @min-[824px]/page:block"

const workerMeta = <M>(h: Html.H<M>, row: WorkerListRow) => [
	row.nameInOtherAccounts ? "name shared with another account" : "",
	row.errors > 0 ? `${formatNumber(row.errors)} of ${formatNumber(row.requests)} failed` : "",
	row.doRequests > 0
		? h.span
				.class(row.doErrorRate >= 0.01 ? "text-severity-error" : undefined)
				.children(
					"Durable Objects · ",
					formatNumber(row.doRequests),
					" calls",
					row.doErrors > 0 ? ` · ${formatErrorRate(row.doErrorRate)} failed` : "",
				)
		: "",
	row.isPreview ? "preview deploy" : "",
]

const WorkerRowView = <M>(
	h: Html.H<M>,
	row: WorkerListRow,
	accounts: ReadonlyMap<string, string> | undefined,
	timeSearch: TimeSearch,
) => {
	const health = workerHealth(row)
	const invocationsOnly = row.requests > 0
	return DataTableRowLink(
		h,
		hrefOf(
			AppRoute.InfraCloudflareWorker({
				scriptName: row.scriptName,
				// A shared name is only one Worker once the account is pinned.
				search: {
					...timeSearch,
					account: row.nameInOtherAccounts && row.accountId !== "" ? row.accountId : undefined,
				},
			}),
		),
	)
		.key(workerRowKey(row))
		.children(
			StatusDot(h, { tone: WORKER_HEALTH_TONE[health], size: "lg" }),
			h.div.class("w-0 min-w-56 flex-1 space-y-0.5").children(
				Typography(h, {
					size: "xs",
					tone: "foreground",
					weight: "medium",
					mono: true,
					truncate: true,
					as: "div",
					className: "group-hover:text-primary",
				})
					.attr("title", row.scriptName)
					.children(row.scriptName),
				MetaLine(h, workerMeta(h, row)),
			),
			accounts === undefined
				? null
				: h.div.class(cn("w-28", ACCOUNT_LANE)).children(
						Typography(h, { size: "2xs", tone: "muted", mono: true, truncate: true })
							.attr("title", accounts.get(row.accountId))
							.children(accounts.get(row.accountId) ?? EMPTY_VALUE),
					),
			h.div
				.class(cn("w-24 text-foreground-soft", NUMERIC_CELL))
				.children(invocationsOnly ? formatNumber(row.requests) : EMPTY_VALUE),
			h.div
				.class(
					cn(
						"w-20",
						NUMERIC_CELL,
						invocationsOnly ? errorRateClass(row.errorRate) : "text-muted-foreground",
					),
				)
				.children(invocationsOnly ? formatErrorRate(row.errorRate) : EMPTY_VALUE),
			h.div
				.class(
					cn(
						"w-20 justify-end",
						NUMERIC_CELL,
						CPU_LANE,
						row.cpuP99Ms >= CPU_HEAVY_P99_MS ? "text-severity-warn" : "text-foreground-soft",
					),
				)
				.children(row.cpuP99Ms > 0 ? formatLatency(row.cpuP99Ms) : EMPTY_VALUE),
			h.div
				.class(
					cn(
						"w-24",
						NUMERIC_CELL,
						row.durationP99Ms >= SLOW_P99_MS ? "text-severity-warn" : "text-foreground-soft",
					),
				)
				.children(row.durationP99Ms > 0 ? formatLatency(row.durationP99Ms) : EMPTY_VALUE),
		)
}

const workerColumns = <M>(h: Html.H<M>, showAccount: boolean) => [
	h.div.class("w-2 shrink-0"),
	ColumnHead(h, { label: "Worker", width: columnClass({ min: "56" }) }),
	...(showAccount ? [ColumnHead(h, { label: "Account", width: "w-28", hidden: ACCOUNT_LANE })] : []),
	ColumnHead(h, { label: "Invocations", align: "right", width: "w-24" }),
	ColumnHead(h, { label: "Errors", align: "right", width: "w-20" }),
	ColumnHead(h, { label: "CPU p99", align: "right", width: "w-20", hidden: CPU_LANE }),
	ColumnHead(h, { label: "Duration p99", align: "right", width: "w-24" }),
]

export const WorkerTableLoading = <M>(h: Html.H<M>) =>
	DataTable(
		h,
		{ ariaLabel: "Workers" },
		workerColumns(h, false),
		SkeletonRows(h, 4, () => [
			h.div.class("w-2 shrink-0"),
			h.div
				.class("w-0 min-w-56 flex-1 space-y-1.5")
				.children(Skeleton(h, { className: "h-3.5 w-40" }), Skeleton(h, { className: "h-2.5 w-24" })),
			Skeleton(h, { className: "h-3 w-24" }),
			Skeleton(h, { className: "h-3 w-20" }),
			Skeleton(h, { className: cn("h-3 w-20", CPU_LANE) }),
			Skeleton(h, { className: "h-3 w-24" }),
		]),
	)

/** Rows arrive already ordered (problems first); the table doesn't re-sort them. */
export const WorkerTable = <M>(
	h: Html.H<M>,
	options: Readonly<{
		rows: ReadonlyArray<WorkerListRow>
		accounts: ReadonlyMap<string, string> | undefined
		emptyMessage: string | undefined
		/** The list's own time params, carried to the page a row opens. */
		timeSearch: TimeSearch
	}>,
) =>
	DataTable(
		h,
		{ ariaLabel: "Cloudflare Workers" },
		workerColumns(h, options.accounts !== undefined),
		options.rows.length === 0
			? [DataTableEmpty(h, [options.emptyMessage ?? "No Worker invocations in this window"])]
			: Arr.map(options.rows, (row) => WorkerRowView(h, row, options.accounts, options.timeSearch)),
	)

const NumCell = <M>(h: Html.H<M>, value: string, hidden?: boolean) =>
	Typography(h, {
		as: "div",
		size: "xs",
		tone: "soft",
		numeric: true,
		className: cn("w-28 text-right", hidden === true && QUEUE_SIZE_LANE),
	}).children(value)

export const QueueTable = <M>(
	h: Html.H<M>,
	options: Readonly<{
		queues: ReadonlyArray<QueueRow>
		sort: Sort<QueueSortKey>
		onSort: (key: QueueSortKey) => M
		isWaiting: boolean
	}>,
) => {
	const sorted = sortRowsByField(options.queues, options.sort)
	const { sort } = options
	const head = (label: string, key: QueueSortKey, width: string, align?: "right") =>
		ColumnHead(h, {
			label,
			width,
			align,
			sort: { onSort: options.onSort(key), isActive: sort.key === key, dir: sort.dir },
		})
	return DataTable(
		h,
		{ ariaLabel: "Cloudflare queues", isWaiting: options.isWaiting },
		[
			head("Queue", "queueName", columnClass({ min: "56" })),
			head("Backlog avg", "backlogMessages", "w-28", "right"),
			head("Backlog peak", "backlogMessagesMax", "w-28", "right"),
			ColumnHead(h, {
				label: "Backlog size",
				align: "right",
				width: "w-28",
				hidden: "hidden @min-[824px]/page:flex",
			}),
			head("Consumers", "consumerConcurrency", "w-28", "right"),
		],
		sorted.length === 0
			? [DataTableEmpty(h, ["No queue activity in this window"])]
			: Arr.map(sorted, (queue) =>
					HStack(h, { gap: "4", className: stripClass("hoverRow") })
						.key(queue.serviceName)
						.children(
							h.div
								.class(
									"w-0 min-w-56 flex-1 truncate font-mono text-xs font-medium text-foreground",
								)
								.children(queue.queueName),
							NumCell(h, formatNumber(Num.round(queue.backlogMessages, 0))),
							NumCell(h, formatNumber(Num.round(queue.backlogMessagesMax, 0))),
							NumCell(h, formatBytes(queue.backlogBytes), true),
							NumCell(h, queue.consumerConcurrency.toFixed(1)),
						),
				),
	)
}
