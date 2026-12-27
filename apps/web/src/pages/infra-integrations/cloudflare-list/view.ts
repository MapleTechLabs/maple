/** The Cloudflare list's body (Effect UI), as the Foldkit `cloudflare/list/view`: bands, toolbars, tables. */
import { countLabel } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { TONE_FILL } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { DocsLink } from "@maple/views/kit/DocsLink"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { Label } from "@maple/views/kit/Label"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import type { ZoneRow } from "../model/cloudflare/data"
import type { CloudflareIngestPhase } from "../model/cloudflare/ingest-phase"
import {
	type CloudflareView,
	CPU_HEAVY_P99_MS,
	MIN_RATED_REQUESTS,
	sortWorkersByAttention,
	type WorkerListRow,
	type WorkerScope,
	workerHealth,
	workerInScope,
	type ZoneScope,
	zoneHealth,
	zoneInScope,
} from "../model/cloudflare/list-model"
import type { QueueSortKey, ZoneSortKey } from "./def"
import { docsUrl } from "../../../kit/docs"
import type { Sort } from "../../../kit/table-sort"
import { WORKER_SCOPES, ZONE_SCOPES } from "../../../route/search"
import {
	FleetBand,
	FleetBandLoading,
	SearchToolbar,
	type SearchToolbarOptions,
} from "../../../kit/InfraListParts"
import { AccountHealthLine, AccountsStrip } from "./Accounts"
import {
	type CloudflareListMessage,
	CloudflareListMessage as Msg,
	type CloudflareSearch,
	type H,
} from "./def"
import { accountCounts, accountShares, type ListData, type ListScope } from "./derive"
import { IngestBanner } from "./ingest"
import { QueueTable, WorkerTable, WorkerTableLoading } from "./WorkerTables"
import { type SparkContext, ZoneTable, ZoneTableLoading } from "./ZoneTable"
import { pickTimeSearch } from "../../../kit/view-tabs"

const PLACEHOLDER = { zones: "Filter zones…", workers: "Filter Workers…" } as const

/** The search over a view's table; the loading state draws it too, so the table keeps its place. */
const Toolbar = (
	h: H,
	search: CloudflareSearch,
	view: keyof typeof PLACEHOLDER,
	options: Pick<SearchToolbarOptions<CloudflareListMessage>, "children" | "trailing"> = {},
) =>
	SearchToolbar(h, {
		id: "cloudflare-search",
		value: search.q ?? "",
		placeholder: PLACEHOLDER[view],
		onInput: (value) => Msg.ChangedSearch({ value }),
		onClear: Msg.ClickedClearSearch(),
		...options,
	})

/** The band, the search and the table a view will show, from the status read to its rows. */
export const ViewLoading = (h: H, search: CloudflareSearch) => {
	const view = search.view === "workers" ? "workers" : "zones"
	return h.div
		.class("space-y-4")
		.children(
			FleetBandLoading(h, 3),
			Toolbar(h, search, view),
			view === "workers" ? WorkerTableLoading(h) : ZoneTableLoading(h),
		)
}

const count = <T>(rows: ReadonlyArray<T>, keep: (row: T) => boolean) => Arr.filter(rows, keep).length

/** Counts over the unfiltered fleet. */
const ZoneBand = (h: H, zones: ReadonlyArray<ZoneRow>, activeScope: ZoneScope | undefined) => {
	const serving5xx = count(zones, (z) => zoneHealth(z) === "serving5xx")
	const mostly4xx = count(zones, (z) => zoneHealth(z) === "mostly4xx")
	const lowVolume = count(zones, (z) => zoneHealth(z) === "lowVolume")
	return FleetBand<ZoneScope, Msg>(h, {
		total: zones.length,
		noun: "zone",
		caption: "worst signal per zone",
		segments: [
			{
				key: "healthy",
				count: Num.subtract(
					Num.subtract(Num.subtract(zones.length, serving5xx), mostly4xx),
					lowVolume,
				),
				className: TONE_FILL.ok,
			},
			{ key: "mostly 4xx", count: mostly4xx, className: TONE_FILL.warn },
			{ key: "serving 5xx", count: serving5xx, className: TONE_FILL.crit },
			{ key: "low volume", count: lowVolume, className: TONE_FILL.neutral },
		],
		cells: [
			{
				scope: "serving5xx",
				label: "Serving 5xx",
				hint: "1% or more of requests",
				value: serving5xx,
				tone: "crit",
			},
			{
				scope: "mostly4xx",
				label: "Mostly 4xx",
				hint: "half or more of requests",
				value: mostly4xx,
				tone: "warn",
			},
			{
				scope: "lowVolume",
				label: "Low volume",
				hint: `under ${MIN_RATED_REQUESTS} requests, not rated`,
				value: lowVolume,
				tone: "neutral",
			},
		],
		activeScope,
		onScopeChange: (scope) => Msg.ClickedScope({ scope }),
	})
}

const WorkerBand = (h: H, rows: ReadonlyArray<WorkerListRow>, activeScope: WorkerScope | undefined) => {
	const erroring = count(rows, (r) => workerHealth(r) === "erroring")
	const slow = count(rows, (r) => workerHealth(r) === "slow")
	return FleetBand<WorkerScope, Msg>(h, {
		total: rows.length,
		noun: "Worker",
		caption: "each Worker by its worst signal: errors, then p99 duration",
		segments: [
			{
				key: "healthy",
				count: Num.subtract(Num.subtract(rows.length, erroring), slow),
				className: TONE_FILL.ok,
			},
			{ key: "slow", count: slow, className: TONE_FILL.warn },
			{ key: "erroring", count: erroring, className: TONE_FILL.crit },
		],
		cells: [
			{
				scope: "erroring",
				label: "Erroring",
				hint: "1% or more of invocations or DO calls",
				value: erroring,
				tone: "crit",
			},
			{
				scope: "slow",
				label: "Slow",
				hint: "p99 duration of 1s or more",
				value: count(rows, (r) => workerInScope(r, "slow")),
				tone: "warn",
			},
			{
				scope: "cpuHeavy",
				label: "CPU heavy",
				hint: `CPU p99 of ${CPU_HEAVY_P99_MS}ms or more`,
				value: count(rows, (r) => workerInScope(r, "cpuHeavy")),
				tone: "neutral",
			},
		],
		activeScope,
		onScopeChange: (scope) => Msg.ClickedScope({ scope }),
	})
}

const matches = (query: string, ...fields: ReadonlyArray<string>) =>
	query === "" || Arr.some(fields, (field) => Str.includes(query)(Str.toLowerCase(field)))

const Busy = (h: H, waiting: boolean) =>
	h.div.attrs({
		class: cn("space-y-4", refreshingClass(waiting)),
		"aria-busy": waiting ? "true" : undefined,
	})

export type BodyInputs = Readonly<{
	search: CloudflareSearch
	data: ListData
	scope: ListScope
	phase: CloudflareIngestPhase | null
	zoneSort: Sort<ZoneSortKey>
	queueSort: Sort<QueueSortKey>
	spark: SparkContext
	timeZone: string
	waiting: Readonly<{ zones: boolean; workers: boolean; platform: boolean }>
	/** Each view's read that failed with nothing loaded before. */
	failures: Readonly<Record<CloudflareView, LoadFailure | null>>
}>

const ZonesView = (h: H, inputs: BodyInputs, zones: ReadonlyArray<ZoneRow>) => {
	const { search, scope } = inputs
	const query = search.q ?? ""
	const q = Str.toLowerCase(Str.trim(query))
	const zoneScope = Option.getOrUndefined(Arr.findFirst(ZONE_SCOPES, (s) => s === search.scope))
	const filtered = Arr.filter(
		zones,
		(zone) => (zoneScope === undefined || zoneInScope(zone, zoneScope)) && matches(q, zone.zoneName),
	)
	return Busy(h, inputs.waiting.zones).children(
		ZoneBand(h, zones, zoneScope),
		Toolbar(h, search, "zones", {
			trailing:
				filtered.length === zones.length
					? `${countLabel(zones.length, "zone")} · by requests`
					: `${filtered.length} of ${zones.length} zones`,
		}),
		ZoneTable(h, {
			zones: filtered,
			sparks: inputs.data.sparks,
			accounts: scope.showAccountColumn
				? new Map(
						Arr.map([...scope.zoneAccount], ([zone, id]) => [
							zone,
							scope.accountNames.get(id) ?? id,
						]),
					)
				: undefined,
			sort: inputs.zoneSort,
			onSort: (key) => Msg.ClickedZoneSort({ key }),
			emptyMessage: filtered.length === zones.length ? undefined : "No zones match these filters",
			spark: inputs.spark,
			timeSearch: pickTimeSearch(search),
			onSpark: () => Msg.GotSparklineMessage(),
		}),
	)
}

const WorkersView = (h: H, inputs: BodyInputs, rows: ReadonlyArray<WorkerListRow>) => {
	const { search, scope } = inputs
	const query = search.q ?? ""
	const q = Str.toLowerCase(Str.trim(query))
	const workerScope = Option.getOrUndefined(Arr.findFirst(WORKER_SCOPES, (s) => s === search.scope))
	const showPreviews = search.previews ?? false
	const previews = Arr.filter(rows, (row) => row.isPreview).length
	const filtered = sortWorkersByAttention(
		Arr.filter(
			rows,
			(row) =>
				(showPreviews || !row.isPreview) &&
				(workerScope === undefined || workerInScope(row, workerScope)) &&
				matches(q, row.scriptName),
		),
	)
	return Busy(h, inputs.waiting.workers).children(
		WorkerBand(h, rows, workerScope),
		Toolbar(h, search, "workers", {
			trailing:
				filtered.length === rows.length
					? `${rows.length} Workers · problems first`
					: `${filtered.length} of ${rows.length} · problems first`,
			children:
				previews > 0
					? [
							Label(h, {
								className: "flex text-xs font-normal text-muted-foreground sm:text-xs",
							}).children(
								...SwitchControl(h, {
									id: "cloudflare-previews",
									inputId: "cloudflare-previews-input",
									isChecked: showPreviews,
									onToggle: Msg.ToggledPreviews(),
								}),
								`Show ${previews} preview ${previews === 1 ? "deploy" : "deploys"}`,
							),
						]
					: [],
		}),
		WorkerTable(h, {
			rows: filtered,
			accounts: scope.showAccountColumn ? scope.accountNames : undefined,
			emptyMessage:
				filtered.length === 0 && rows.length > 0 ? "No Workers match these filters" : undefined,
			timeSearch: pickTimeSearch(search),
		}),
	)
}

const LIST_FAILED = {
	zones: "Couldn't load zones",
	workers: "Couldn't load Workers",
	queues: "Couldn't load queues",
} as const

/** Banner, accounts strip and the current view. */
export const ListBody = (h: H, inputs: BodyInputs) => {
	const { data, scope } = inputs
	const failure = inputs.failures[scope.view]
	const body =
		failure !== null
			? ErrorState(h, { failure, title: LIST_FAILED[scope.view], onRetry: Msg.ClickedRetryLists() })
			: scope.view === "zones"
				? scope.zones === null
					? ViewLoading(h, { ...inputs.search, view: "zones" })
					: ZonesView(h, inputs, scope.zones)
				: scope.view === "workers"
					? scope.workerRows === null
						? ViewLoading(h, { ...inputs.search, view: "workers" })
						: WorkersView(h, inputs, scope.workerRows)
					: QueueTable(h, {
							queues: scope.queues ?? [],
							sort: inputs.queueSort,
							onSort: (key) => Msg.ClickedQueueSort({ key }),
							isWaiting: inputs.waiting.platform,
						})
	return h.div
		.class("space-y-6")
		.children(
			inputs.phase === null ? null : IngestBanner(h, inputs.phase),
			scope.showAccountColumn
				? AccountsStrip(
						h,
						scope.accounts,
						accountShares(scope.view, data, scope.zoneAccount),
						accountCounts(scope.accounts, data, scope.zoneAccount),
						(accountId) => Msg.ClickedAccount({ accountId }),
						inputs.timeZone,
					)
				: scope.scopedAccount === undefined
					? null
					: AccountHealthLine(h, scope.scopedAccount, inputs.timeZone),
			body,
		)
}

export const NoTraffic = (h: H) =>
	Empty(h, "py-16").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "CloudflareBrandIcon", { size: 16 })),
			EmptyTitle(h).children("No Cloudflare traffic in this window"),
			EmptyDescription(h).children(
				"No zone, Worker or queue reported anything in this window. Widen the time range, or check back once more traffic has been collected.",
			),
		),
		DocsLink(h, docsUrl("cloudflare")),
	)
