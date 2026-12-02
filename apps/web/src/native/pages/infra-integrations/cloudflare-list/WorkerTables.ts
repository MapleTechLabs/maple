// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Cloudflare Worker and queue tables (Effect UI), as the Foldkit `view-tables`. */
import type { Html } from "@effect/ui/html"
import { errorRateClass } from "@maple/ui/lib/error-rate"
import { EMPTY_VALUE, formatBytes, formatErrorRate, formatLatency, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { columnClass } from "@maple/views/ui/column"
import { stripClass } from "@maple/views/ui/rule"
import { hstackClass } from "@maple/views/ui/stack"
import { Array as Arr } from "effect"
import type { QueueRow } from "../../../../page/infra-integrations/cloudflare/data"
import {
	CPU_HEAVY_P99_MS,
	SLOW_P99_MS,
	WORKER_HEALTH_TONE,
	workerHealth,
	type WorkerListRow,
	workerRowKey,
} from "../../../../page/infra-integrations/cloudflare/list-model"
import type { QueueSortKey } from "../../../../page/infra-integrations/cloudflare/list/model"
import { type Sort, sortRowsByField } from "../../../../page/kit/table-sort"
import { AppRoute, hrefOf } from "../../../../route"
import { ColumnHead, DataTable, DataTableEmpty, NUMERIC_CELL, ROW_LINK_CLASS } from "../../../kit/DataTable"
import { MetaLine } from "../../../kit/InfraRowParts"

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
) => {
	const health = workerHealth(row)
	const invocationsOnly = row.requests > 0
	return h.a
		.key(workerRowKey(row))
		.attrs({
			class: ROW_LINK_CLASS,
			href: hrefOf(
				AppRoute.InfraCloudflareWorker({
					scriptName: row.scriptName,
					// A shared name is only one Worker once the account is pinned.
					search: {
						account: row.nameInOtherAccounts && row.accountId !== "" ? row.accountId : undefined,
					},
				}),
			),
		})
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
				: h.div
						.class("hidden w-28 truncate font-mono text-2xs text-muted-foreground lg:block")
						.children(accounts.get(row.accountId) ?? EMPTY_VALUE),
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
						"hidden w-20 md:block",
						NUMERIC_CELL,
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

/** Rows arrive already ordered (problems first); the table doesn't re-sort them. */
export const WorkerTable = <M>(
	h: Html.H<M>,
	options: Readonly<{
		rows: ReadonlyArray<WorkerListRow>
		accounts: ReadonlyMap<string, string> | undefined
		emptyMessage: string | undefined
	}>,
) =>
	DataTable(
		h,
		{ ariaLabel: "Cloudflare Workers" },
		[
			h.div.class("w-2 shrink-0"),
			ColumnHead(h, { label: "Worker", width: columnClass({ min: "56" }) }),
			...(options.accounts === undefined
				? []
				: [ColumnHead(h, { label: "Account", width: "w-28", hidden: "hidden lg:flex" })]),
			ColumnHead(h, { label: "Invocations", align: "right", width: "w-24" }),
			ColumnHead(h, { label: "Errors", align: "right", width: "w-20" }),
			ColumnHead(h, { label: "CPU p99", align: "right", width: "w-20", hidden: "hidden md:flex" }),
			ColumnHead(h, { label: "Duration p99", align: "right", width: "w-24" }),
		],
		options.rows.length === 0
			? [DataTableEmpty(h, [options.emptyMessage ?? "No Worker invocations in this window"])]
			: Arr.map(options.rows, (row) => WorkerRowView(h, row, options.accounts)),
	)

const QUEUE_ROW = hstackClass({ gap: "4", className: stripClass("hoverRow") })

const NumCell = <M>(h: Html.H<M>, value: string, hidden?: boolean) =>
	Typography(h, {
		as: "div",
		size: "xs",
		tone: "soft",
		numeric: true,
		className: cn("w-28 text-right", hidden === true && "hidden md:block"),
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
			ColumnHead(h, { label: "Backlog size", align: "right", width: "w-28", hidden: "hidden md:flex" }),
			head("Consumers", "consumerConcurrency", "w-28", "right"),
		],
		sorted.length === 0
			? [DataTableEmpty(h, ["No queue activity in this window"])]
			: Arr.map(sorted, (queue) =>
					h.div
						.key(queue.serviceName)
						.class(QUEUE_ROW)
						.children(
							h.div
								.class(
									"w-0 min-w-56 flex-1 truncate font-mono text-xs font-medium text-foreground",
								)
								.children(queue.queueName),
							NumCell(h, formatNumber(Math.round(queue.backlogMessages))),
							NumCell(h, formatNumber(Math.round(queue.backlogMessagesMax))),
							NumCell(h, formatBytes(queue.backlogBytes), true),
							NumCell(h, queue.consumerConcurrency.toFixed(1)),
						),
				),
	)
}
