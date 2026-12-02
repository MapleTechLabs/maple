// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Google Cloud views' tables (Effect UI), as the Foldkit `gcp/list/view-tables`. */
import type { View } from "@effect/ui"
import { GCP_INFRA_SERVICES, type GcpInfraServiceId } from "@maple/domain/gcp-infra"
import { errorRateClass } from "@maple/ui/lib/error-rate"
import {
	EMPTY_VALUE,
	formatErrorRate,
	formatLatency,
	formatNumber,
	formatPercentColumn,
} from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { utilizationLevel } from "@maple/ui/lib/utilization"
import { cn } from "@maple/ui/lib/utils"
import { Meter, SegmentedBar } from "@maple/views/kit/Meter"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { columnClass } from "@maple/views/ui/column.helpers"
import { hstackClass } from "@maple/views/ui/stack.helpers"
import { textLinkClass } from "@maple/views/ui/text-link.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import {
	gcpQueryInsightsConsoleUrl,
	gcpSqlEngine,
	gcpSqlSize,
} from "../../../../page/infra-integrations/gcp/cloud-sql-signals"
import {
	GCP_DATABASE_RULES,
	GCP_FILLING_FRACTION,
	GCP_LIMIT_FRACTION,
	GCP_REPLICA_LAG_SECONDS,
	GCP_SERVICE_RULES,
	GCP_SLOW_P95_SECONDS,
	GCP_STALE_SECONDS,
	GCP_SUBSCRIPTION_RULES,
	GCP_WORKLOAD_RULES,
	gcpBacklogGrowth,
	gcpConnectionShare,
	gcpQueryInsightsOff,
	gcpRatedShare,
	rowHealth,
	type GcpDatabaseRow,
	type GcpServiceRow,
	type GcpSubscriptionRow,
	type GcpWorkloadRow,
	type GcpWorkloadScope,
} from "../../../../page/infra-integrations/gcp/list-model"
import { formatGcpValue, GCP_INFRA_COLUMNS } from "../../../../page/infra-integrations/gcp/tabs"
import { valueClass } from "../../../../page/infra-integrations/gcp/value-class"
import { BAR_VALUE_TONE } from "../../../../page/kit/severity-tokens"
import {
	ColumnHead,
	DataTable,
	DataTableEmpty,
	NUMERIC_CELL,
	ROW_LINK_CLASS,
	SkeletonRows,
} from "../../../kit/DataTable"
import { MetaLine } from "../../../kit/InfraRowParts"
import { GcpServiceIcon } from "../gcp-kit/ServiceIcon"
import {
	GCP_DATABASE_BAND,
	GCP_SERVICE_BAND,
	GCP_SUBSCRIPTION_BAND,
	type GcpBandSpec,
	healthDot,
} from "./Band"
import type { GcpListMessage, H } from "./def"
import {
	type MetaItem,
	NAME,
	type RowsContext,
	rowSlot,
	spark,
	SUB,
	volumeCell,
	volumeHead,
	workloadHref,
	workloadRow,
} from "./Rows"

type Html = View.Content<GcpListMessage>

const seconds = (value: number) => formatLatency(value * 1000)
const head = (h: H, label: string, width: string, align?: "right", hidden?: string) =>
	ColumnHead(h, { label, width, align, hidden })

const dotLane = (h: H) => h.div.class("w-2 shrink-0")

const placeItems = (
	row: { readonly region: string | undefined; readonly project: string | undefined },
	showProject: boolean,
): ReadonlyArray<MetaItem> => [row.region, showProject ? row.project : undefined]

const rowsOrEmpty = (h: H, rows: ReadonlyArray<Html>, emptyMessage: string) =>
	rows.length === 0 ? [DataTableEmpty(h, [emptyMessage])] : rows

const SERVICE_KIND = { cloudRun: "Cloud Run", cloudFunctions: "Function 1st gen" } as const

const statusMix = (h: H, row: GcpServiceRow) => {
	// An idle service still bills instance time; say so here, not in the sub-line, so the place fits.
	if (row.requests === 0)
		return GCP_SERVICE_RULES.inScope(row, "idle")
			? h.div
					.class(cn(columnClass({ width: "44", from: "md" }), SUB))
					.attr("title", "No requests, instance time billed")
					.children("idle, still billed")
			: h.div.class(cn(columnClass({ width: "44", from: "md" }), SUB)).children("no traffic")
	const failedShare = row.failed / row.requests
	const clientShare = row.clientErrors / row.requests
	const rated = GCP_SERVICE_RULES.inScope(row, "serving5xx")
	const failedWord = row.service === "cloudRun" ? "5xx" : "failed"
	const label =
		row.failed > 0 && (rated || clientShare === 0)
			? {
					text: `${formatPercentColumn(failedShare)} ${failedWord}`,
					className: rated ? TONE_TEXT.crit : undefined,
				}
			: clientShare > 0
				? { text: `${formatPercentColumn(clientShare)} 4xx`, className: undefined }
				: { text: row.service === "cloudRun" ? "no errors" : "all ok", className: undefined }
	const ok = row.requests - row.clientErrors - row.failed
	return h.div.class("hidden w-44 items-center gap-2.5 md:flex").children(
		SegmentedBar(h, {
			className: "w-20 shrink-0 gap-px bg-transparent",
			minVisible: 2,
			label: `ok ${ok}, 4xx ${row.clientErrors}, ${failedWord} ${row.failed}`,
			segments: [
				{ key: "ok", value: ok, className: "bg-severity-info" },
				{ key: "4xx", value: row.clientErrors, className: "bg-severity-warn" },
				{ key: "failed", value: row.failed, className: "bg-severity-error" },
			],
		}),
		h.span
			.class(cn("whitespace-nowrap text-2xs tabular-nums text-muted-foreground", label.className))
			.children(label.text),
	)
}

/**
 * Below `md` the Status cell is hidden, so the idle billing note rides on the sub-line, inside the
 * last item with its separator, so hiding it at `md` leaves no stray dot.
 */
const serviceMeta = (h: H, row: GcpServiceRow, showProject: boolean): ReadonlyArray<MetaItem> => {
	// Only items metaLine will draw: the note joins the last shown one, never an empty slot.
	const items = Arr.filter(
		[SERVICE_KIND[row.service], ...placeItems(row, showProject)],
		(item): item is Html | string => item !== null && item !== undefined && item !== false && item !== "",
	)
	if (!GCP_SERVICE_RULES.inScope(row, "idle")) return items
	// Flex drops a leading space, so the note carries its own separator and gap, like metaLine's.
	const note = h.span
		.class("flex items-center gap-x-2 md:hidden")
		.children(Typography(h, { tone: "faint" }).children("·"), "idle, still billed")
	const last = items.at(-1)
	if (last === undefined) return [note]
	// A string keeps metaLine's 28ch cap, which it applies only to plain strings.
	const capped = typeof last === "string" ? h.span.class("max-w-[28ch] truncate").children(last) : last
	return [
		...items.slice(0, -1),
		HStack(h, { align: "center", shrink: true, as: "span", className: "gap-x-2" }).children(capped, note),
	]
}

export const servicesTable = (
	h: H,
	rows: ReadonlyArray<GcpServiceRow>,
	emptyMessage: string,
	ctx: RowsContext,
) =>
	DataTable(
		h,
		{ ariaLabel: "Services" },
		[
			dotLane(h),
			head(h, "Service", NAME),
			volumeHead(h, "Requests"),
			head(h, "Status mix", "w-44", undefined, "hidden md:flex"),
			head(h, "5xx", "w-16", "right"),
			head(h, "Latency p95", "w-24", "right"),
			head(h, "Instances", "w-20", "right", "hidden lg:flex"),
			head(h, "CPU p95", "w-16", "right", "hidden md:flex"),
		],
		rowsOrEmpty(
			h,
			Arr.map(rows, (row) => {
				const rate = gcpRatedShare(row.failed, row.requests)
				const cpuLevel = utilizationLevel(row.cpuP95 ?? 0)
				return workloadRow(
					h,
					{
						row,
						rules: GCP_SERVICE_RULES,
						spec: GCP_SERVICE_BAND,
						meta: serviceMeta(h, row, ctx.showProject),
						timeSearch: ctx.timeSearch,
					},
					[
						volumeCell(
							h,
							ctx,
							rowSlot(`gcp-svc-${row.service}`, row.keys),
							row.requests,
							row.volume,
						),
						statusMix(h, row),
						h.div
							.class(
								cn(
									"w-16",
									NUMERIC_CELL,
									rate === undefined ? "text-muted-foreground" : errorRateClass(rate),
								),
							)
							.children(rate === undefined ? EMPTY_VALUE : formatErrorRate(rate)),
						h.div
							.class(
								cn(
									"w-24",
									NUMERIC_CELL,
									(row.latencyP95 ?? 0) >= GCP_SLOW_P95_SECONDS
										? TONE_TEXT.warn
										: "text-foreground-soft",
								),
							)
							.children(row.latencyP95 === undefined ? EMPTY_VALUE : seconds(row.latencyP95)),
						h.div
							.class(cn("hidden w-20 text-foreground-soft lg:block", NUMERIC_CELL))
							.children(
								row.instances === undefined
									? EMPTY_VALUE
									: row.instances.toLocaleString(ctx.locale, { maximumFractionDigits: 1 }),
							),
						h.div
							.class(cn("hidden w-16 md:block", NUMERIC_CELL, BAR_VALUE_TONE[cpuLevel]))
							.children(
								row.cpuP95 === undefined ? EMPTY_VALUE : formatPercentColumn(row.cpuP95),
							),
					],
				)
			}),
			emptyMessage,
		),
	)

const growthLabel = (growth: number) =>
	growth > 0 ? `+${formatNumber(growth)}` : growth < 0 ? `−${formatNumber(-growth)}` : "steady"

export const subscriptionsTable = (
	h: H,
	rows: ReadonlyArray<GcpSubscriptionRow>,
	emptyMessage: string,
	ctx: RowsContext,
) =>
	DataTable(
		h,
		{ ariaLabel: "Pub/Sub subscriptions" },
		[
			dotLane(h),
			head(h, "Subscription", NAME),
			volumeHead(h, "Delivered"),
			head(h, "Backlog", "w-52"),
			head(h, "Oldest unacked", "w-28", "right"),
			head(h, "Push failed", "w-20", "right", "hidden md:flex"),
			head(h, "Dead-lettered", "w-24", "right", "hidden md:flex"),
		],
		rowsOrEmpty(
			h,
			Arr.map(rows, (row) => {
				const growing = GCP_SUBSCRIPTION_RULES.inScope(row, "backlogGrowing")
				const growth = gcpBacklogGrowth(row)
				const pushRate = gcpRatedShare(row.pushFailed, row.pushRequests)
				return workloadRow(
					h,
					{
						row,
						rules: GCP_SUBSCRIPTION_RULES,
						spec: GCP_SUBSCRIPTION_BAND,
						meta: [
							row.pushRequests > 0 ? "push" : "pull",
							ctx.showProject ? row.project : undefined,
						],
						timeSearch: ctx.timeSearch,
					},
					[
						volumeCell(
							h,
							ctx,
							rowSlot("gcp-sub-delivered", row.keys),
							row.delivered,
							row.deliveredSpark,
						),
						HStack(h, { gap: "3", align: "center", className: "w-52" }).children(
							VStack(h, { className: "w-16 shrink-0" }).children(
								h.span
									.class(
										cn(
											typographyClass({
												size: "xs",
												numeric: true,
											}),
											growing ? TONE_TEXT.crit : "text-foreground-soft",
										),
									)
									.children(
										row.backlog === undefined ? EMPTY_VALUE : formatNumber(row.backlog),
									),
								...(growth === undefined
									? []
									: [h.span.class(SUB).children(growthLabel(growth))]),
							),
							spark(
								h,
								ctx,
								rowSlot("gcp-sub-backlog", row.keys),
								row.backlogSpark,
								growing ? "--severity-error" : "--muted-foreground",
							),
						),
						h.div
							.class(
								cn(
									"w-28",
									NUMERIC_CELL,
									(row.oldestUnackedSeconds ?? 0) >= GCP_STALE_SECONDS
										? TONE_TEXT.warn
										: "text-foreground-soft",
								),
							)
							.children(
								row.oldestUnackedSeconds === undefined
									? EMPTY_VALUE
									: seconds(row.oldestUnackedSeconds),
							),
						h.div
							.class(
								cn(
									"hidden w-20 md:block",
									NUMERIC_CELL,
									pushRate === undefined
										? "text-muted-foreground"
										: errorRateClass(pushRate),
								),
							)
							.children(
								row.pushRequests === 0
									? "pull"
									: pushRate === undefined
										? EMPTY_VALUE
										: formatErrorRate(pushRate),
							),
						h.div
							.class(
								cn(
									"hidden w-24 md:block",
									NUMERIC_CELL,
									row.deadLettered > 0 ? TONE_TEXT.crit : "text-foreground-soft",
								),
							)
							.children(formatNumber(row.deadLettered)),
					],
				)
			}),
			emptyMessage,
		),
	)

const quotaTone = (value: number) =>
	value >= GCP_LIMIT_FRACTION ? "crit" : value >= GCP_FILLING_FRACTION ? "warn" : "neutral"

const quotaText = (value: number | undefined) => {
	const tone = quotaTone(value ?? 0)
	return tone === "neutral" ? "text-foreground-soft" : TONE_TEXT[tone]
}

const quotaCell = (h: H, value: number | undefined, hidden?: string) =>
	h.div
		.class(cn("flex w-20 flex-col items-end gap-1", hidden))
		.children(
			h.span
				.class(cn(typographyClass({ size: "xs", numeric: true }), quotaText(value)))
				.children(value === undefined ? EMPTY_VALUE : formatPercentColumn(value)),
			Meter(h, { value: value ?? 0, tone: quotaTone(value ?? 0), className: "w-14" }),
		)

const replicasItem = (h: H, row: GcpDatabaseRow): MetaItem => {
	if (row.replicas.length === 0) {
		if (row.replicaLagSeconds === undefined) return undefined
		return h.span
			.class(row.replicaLagSeconds >= GCP_REPLICA_LAG_SECONDS ? TONE_TEXT.warn : undefined)
			.children("replica, lag ", seconds(row.replicaLagSeconds))
	}
	const lags = Arr.flatMap(row.replicas, (replica) =>
		replica.lagSeconds === undefined ? [] : [replica.lagSeconds],
	)
	const worst = lags.length === 0 ? undefined : Math.max(...lags)
	const count = row.replicas.length === 1 ? "1 replica" : `${row.replicas.length} replicas`
	return h.span
		.class((worst ?? 0) >= GCP_REPLICA_LAG_SECONDS ? TONE_TEXT.warn : undefined)
		.children(
			worst === undefined
				? count
				: `${count}, lag ${row.replicas.length === 1 ? "" : "up to "}${seconds(worst)}`,
		)
}

const databaseMeta = (h: H, row: GcpDatabaseRow, showProject: boolean): ReadonlyArray<MetaItem> => [
	gcpSqlEngine(row.engine ?? null),
	row.instance === undefined ? undefined : gcpSqlSize(row.instance),
	replicasItem(h, row),
	...placeItems(row, showProject),
]

const isMysql = (row: GcpDatabaseRow) => {
	const version = row.instance?.databaseVersion
	return version !== null && version !== undefined && Str.startsWith("MYSQL")(version)
}

const queriesCell = (h: H, row: GcpDatabaseRow, ctx: RowsContext) =>
	row.queries !== undefined
		? h.div
				.class("hidden md:block")
				.children(
					volumeCell(h, ctx, rowSlot("gcp-sql-queries", row.keys), row.queries, row.queriesSpark),
				)
		: h.div
				.class("hidden w-44 items-center gap-3 md:flex")
				.children(
					h.span
						.class("w-[56px] shrink-0 font-mono text-xs text-muted-foreground")
						.children(EMPTY_VALUE),
					...(gcpQueryInsightsOff(row) ? [h.span.class(SUB).children("Insights off")] : []),
				)

const queryP95Cell = (h: H, row: GcpDatabaseRow) => {
	const slow = (row.queryP95 ?? 0) >= GCP_SLOW_P95_SECONDS
	return VStack(h, { align: "end", className: "w-20" }).children(
		h.span
			.class(cn(NUMERIC_CELL, slow ? TONE_TEXT.warn : "text-foreground-soft"))
			.children(row.queryP95 === undefined ? EMPTY_VALUE : seconds(row.queryP95)),
		...(isMysql(row) || row.slowQueries > 0
			? [
					h.span
						.class(cn(SUB, row.slowQueries > 0 && TONE_TEXT.warn))
						.children(formatNumber(row.slowQueries), " slow"),
				]
			: []),
	)
}

const connectionsCell = (h: H, row: GcpDatabaseRow, locale: string) => {
	const max = row.instance?.maxConnections ?? null
	const share = gcpConnectionShare(row)
	const idle = Math.round(row.idleInTransaction ?? 0)
	const count = (value: number) => value.toLocaleString(locale, { maximumFractionDigits: 0 })
	return VStack(h, { align: "end", className: "w-36" }).children(
		h.span
			.class(cn(NUMERIC_CELL, quotaText(share)))
			.children(
				row.connections === undefined
					? EMPTY_VALUE
					: max === null
						? count(row.connections)
						: `${count(row.connections)} / ${count(max)}`,
			),
		...(idle > 0
			? [h.span.class(cn(SUB, TONE_TEXT.warn)).children(formatNumber(idle), " idle in transaction")]
			: row.instance !== undefined && max === null
				? [h.span.class(SUB).children("no max reported")]
				: []),
	)
}

const databasesFooter = (h: H, rows: ReadonlyArray<GcpDatabaseRow>): ReadonlyArray<Html> => {
	const replicas = Arr.flatMap(rows, (row) => row.replicas)
	const off = Arr.filter(rows, gcpQueryInsightsOff)
	if (replicas.length === 0 && off.length === 0) return []
	return [
		HStack(h, {
			align: "center",
			justify: "between",
			wrap: true,
			className: "gap-x-6 gap-y-1 px-4 py-2.5 font-mono text-2xs text-muted-foreground",
		}).children(
			h.span(
				replicas.length === 0
					? []
					: [
							Arr.join(
								[
									"Read replicas fold into their primary",
									...Arr.map(replicas, (replica) =>
										replica.lagSeconds === undefined
											? replica.name
											: `${replica.name} lags ${seconds(replica.lagSeconds)}`,
									),
								],
								" · ",
							),
						],
			),
			HStack(h, { align: "stretch", wrap: true, as: "span", className: "gap-x-4" }).children(
				...Arr.map(off, (row) =>
					h.a
						.class(textLinkClass())
						.attrs({
							href: gcpQueryInsightsConsoleUrl(row.project ?? "", row.name),
							rel: "noreferrer",
							target: "_blank",
						})
						.children("Enable Query Insights on ", row.name),
				),
			),
		),
	]
}

export const databasesTable = (
	h: H,
	rows: ReadonlyArray<GcpDatabaseRow>,
	emptyMessage: string,
	ctx: RowsContext,
) =>
	DataTable(
		h,
		{ ariaLabel: "Cloud SQL instances" },
		[
			dotLane(h),
			head(h, "Instance", NAME),
			volumeHead(h, "Queries", "hidden md:flex"),
			head(h, "Query p95", "w-20", "right"),
			head(h, "CPU", "w-20", "right"),
			head(h, "Memory", "w-20", "right", "hidden md:flex"),
			head(h, "Disk", "w-20", "right"),
			head(h, "Connections", "w-36", "right"),
		],
		[
			...rowsOrEmpty(
				h,
				Arr.map(rows, (row) =>
					workloadRow(
						h,
						{
							row,
							rules: GCP_DATABASE_RULES,
							spec: GCP_DATABASE_BAND,
							meta: databaseMeta(h, row, ctx.showProject),
							timeSearch: ctx.timeSearch,
						},
						[
							queriesCell(h, row, ctx),
							queryP95Cell(h, row),
							quotaCell(h, row.cpu),
							quotaCell(h, row.memory, "hidden md:flex"),
							quotaCell(h, row.disk),
							connectionsCell(h, row, ctx.locale),
						],
					),
				),
				emptyMessage,
			),
			...databasesFooter(h, rows),
		],
	)

const GENERIC_NAME = columnClass({ min: "60" })
const VALUE_WIDTH = "w-28"

const genericHead = (h: H, service: GcpInfraServiceId): ReadonlyArray<Html> => [
	dotLane(h),
	head(h, GCP_INFRA_SERVICES[service].identity[0]?.[0] ?? "", GENERIC_NAME),
	...Arr.map(GCP_INFRA_COLUMNS[service], (column) => head(h, column.label, VALUE_WIDTH, "right")),
]

export const serviceTableLoading = (h: H, service: GcpInfraServiceId) =>
	DataTable(
		h,
		{ ariaLabel: GCP_INFRA_SERVICES[service].title },
		genericHead(h, service),
		SkeletonRows(h, 5, () => [
			dotLane(h),
			h.div
				.class(cn(GENERIC_NAME, hstackClass({ gap: "3" })))
				.children(
					Skeleton(h, { className: "size-7 shrink-0 rounded-md" }),
					h.div(
						Skeleton(h, { className: "h-4 w-40" }),
						Skeleton(h, { className: "mt-1.5 h-3 w-28" }),
					),
				),
			...Arr.map(GCP_INFRA_COLUMNS[service], () => Skeleton(h, { className: cn("h-3", VALUE_WIDTH) })),
		]),
	)

/** A service without a list of its own, its curated columns. */
export const serviceTable = (
	h: H,
	service: GcpInfraServiceId,
	rows: ReadonlyArray<GcpWorkloadRow>,
	spec: GcpBandSpec<GcpWorkloadScope>,
	emptyMessage: string,
	ctx: RowsContext,
) => {
	const { title, identity } = GCP_INFRA_SERVICES[service]
	const columns = GCP_INFRA_COLUMNS[service]
	return DataTable(
		h,
		{ ariaLabel: title },
		genericHead(h, service),
		rowsOrEmpty(
			h,
			Arr.map(rows, (row) => {
				const line = MetaLine(h, row.keys.slice(1), {
					title: Arr.join(
						Arr.map(
							identity.slice(1),
							([label], index) => `${label}: ${row.keys[index + 1] ?? ""}`,
						),
						" · ",
					),
				})

				return h.a
					.class(ROW_LINK_CLASS)
					.attr("href", workloadHref(service, row.keys, ctx.timeSearch))
					.children(
						healthDot(h, spec, rowHealth(GCP_WORKLOAD_RULES, row)),
						h.div.class(cn(GENERIC_NAME, hstackClass({ gap: "3" }))).children(
							GcpServiceIcon(h, { service }),
							h.div.class("min-w-0 flex-1").children(
								Typography(h, {
									size: "xs",
									tone: "foreground",
									weight: "medium",
									mono: true,
									truncate: true,
									as: "div",
									className: "group-hover:text-primary",
								}).children(row.name),
								line,
							),
						),
						...Arr.map(columns, (column, index) =>
							h.div
								.class(
									cn(
										typographyClass({
											size: "xs",
											numeric: true,
											className: "text-right",
										}),
										VALUE_WIDTH,
										valueClass(column, row.workload.values[index]),
									),
								)
								.children(formatGcpValue(column.format, row.workload.values[index])),
						),
					)
			}),
			emptyMessage,
		),
	)
}
