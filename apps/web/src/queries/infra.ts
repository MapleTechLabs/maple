// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The infra pages' reads: the resolved window (the Foldkit `time-frame`), the lists and details, and
 * the install modal's ingest key. Try again and Reload invalidate `InfraTag`.
 */
import {
	ContainerDetailSummaryResponse,
	ContainerFacetsResponse,
	ContainersSummaryResponse,
	HostDetailSummaryResponse,
	ListContainersResponse,
	ListHostsResponse,
} from "@maple/domain/http"
import { Command, Query } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { readLocale } from "@maple/views/lib/locale"
import {
	containerDetailSummary,
	containerInfraTimeseries,
	containersSummary,
	getContainerFacets,
	hostDetailSummary,
	hostInfraTimeseries,
	listContainers,
	listHosts,
} from "@maple/web-data/warehouse/infra"
import { Clock, Effect, Schema, Option } from "effect"
import { retrieveIngestKeys } from "../data/ingest-keys"
import { SeriesData } from "../kit/series"
import { SessionTenant } from "../data/session-tenant"
import { resolveWindow, TimeWindow } from "../data/time-range"
import { MapleApiV2Client } from "../platform/api-clients"
import { warehouseRead } from "./warehouse"

/** Every infra read; Try again and Reload invalidate it. */
export const InfraTag = Query.Tag("infra")

/** Try again and Reload: every infra read refetches (a custom range keeps its window). */
export class RefreshInfra extends Command.Service<RefreshInfra>()("infra/Refresh", {
	invalidates: () => [InfraTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

// --- the window ---------------------------------------------------------------------------------

export const InfraWindowArgs = {
	startTime: Schema.optional(Schema.String),
	endTime: Schema.optional(Schema.String),
	preset: Schema.String,
	timeZone: Schema.String,
	/** Reload's count: `0` snaps the window to the minute, a reload reads up to now. */
	refreshVersion: Schema.Number,
}

/** The window, the clock it was read at, and the browser's locale for `toLocaleString` counts. */
export const InfraWindow = Schema.Struct({ window: TimeWindow, nowMs: Schema.Number, locale: Schema.String })
export type InfraWindow = typeof InfraWindow.Type

/** The URL's window resolved against the clock: a clock read that changes only with its inputs. */
export class ResolveInfraWindow extends Query.Service<ResolveInfraWindow>()("maple/ResolveInfraWindow", {
	args: InfraWindowArgs,
	success: InfraWindow,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.zipWith(Clock.currentTimeMillis, readLocale, (nowMs, locale) => ({
			window: resolveWindow(
				{ startTime, endTime, preset, snap: refreshVersion === 0, timeZone },
				nowMs,
			),
			nowMs,
			locale,
		})),
	)
}

const WindowFields = { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String }

// --- hosts --------------------------------------------------------------------------------------

/** `HOST_LIST_LIMIT`: the query orders by last seen, so past this the oldest hosts drop first. */
export const HOST_LIST_LIMIT = 1000

export const HostRows = ListHostsResponse.fields.data
export type HostRow = ListHostsResponse["data"][number]

export class ListInfraHosts extends Query.Service<ListInfraHosts>()("maple/ListInfraHosts", {
	args: WindowFields,
	success: HostRows,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(
				listHosts({ data: { startTime, endTime, limit: HOST_LIST_LIMIT } }),
				(response) => response.data,
			),
		),
	)
}

// --- the install modal's key --------------------------------------------------------------------

/** The org's private ingest key, for the collector commands; refused without `ingest_keys:view`. */
export class ReadInstallIngestKey extends Query.Service<ReadInstallIngestKey>()(
	"maple/ReadInstallIngestKey",
	{
		args: { orgId: Schema.String },
		success: Schema.String,
		error: LoadFailure,
		staleTime: "5 minutes",
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const tenant = yield* SessionTenant
			const client = yield* MapleApiV2Client
			return () =>
				retrieveIngestKeys.pipe(
					Effect.mapBoth({
						onSuccess: (response) => response.private_key,
						onFailure: toLoadFailure,
					}),
					Effect.provideService(SessionTenant, tenant),
					Effect.provideService(MapleApiV2Client, client),
				)
		}),
	)
}

// --- containers ---------------------------------------------------------------------------------

const StringList = Schema.optional(Schema.Array(Schema.String))

/** The container filters the URL carries, as the list, summary and facet reads take them. */
export const ContainerFilterArgs = {
	containerNames: StringList,
	hostNames: StringList,
	images: StringList,
	composeProjects: StringList,
	composeServices: StringList,
	environments: StringList,
	excludedContainerNames: StringList,
	excludedHostNames: StringList,
	excludedImages: StringList,
	excludedComposeProjects: StringList,
	excludedComposeServices: StringList,
	excludedEnvironments: StringList,
}

/** The containers table's read alone: its failure card's Try again refetches only it. */
export const ContainersTag = Query.Tag("infra/containers")

export class RetryInfraContainers extends Command.Service<RetryInfraContainers>()("infra/RetryContainers", {
	invalidates: () => [ContainersTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** One page of containers, the server's filters, search, scope and sort applied. */
export const ContainersPage = Schema.Struct(ListContainersResponse.fields)
export type ContainersPage = typeof ContainersPage.Type
export type ContainerRow = ContainersPage["data"][number]

export class ListInfraContainers extends Query.Service<ListInfraContainers>()("maple/ListInfraContainers", {
	args: {
		...WindowFields,
		...ContainerFilterArgs,
		search: Schema.optional(Schema.String),
		scope: Schema.optional(Schema.Literals(["saturated", "elevated", "stale"])),
		sortBy: Schema.optional(
			Schema.Literals(["saturation", "cpuPct", "memoryPct", "containerName", "lastSeen"]),
		),
		sortDir: Schema.optional(Schema.Literals(["asc", "desc"])),
		limit: Schema.Number,
		offset: Schema.Number,
	},
	success: ContainersPage,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag, ContainersTag],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(
			Effect.map(listContainers({ data: input }), ({ data, totalCount }) => ({ data, totalCount })),
		),
	)
}

/** The fleet band's counts; scoped by host and environment only. */
export const ContainerCounts = Schema.Struct(ContainersSummaryResponse.fields)
export type ContainerCounts = typeof ContainerCounts.Type

export class ReadContainersSummary extends Query.Service<ReadContainersSummary>()(
	"maple/ReadContainersSummary",
	{
		args: { ...WindowFields, hostNames: StringList, environments: StringList },
		success: ContainerCounts,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [InfraTag],
	},
) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(
			Effect.map(containersSummary({ data: input }), (counts) => ({
				totalContainers: counts.totalContainers,
				saturatedContainers: counts.saturatedContainers,
				elevatedContainers: counts.elevatedContainers,
				staleContainers: counts.staleContainers,
			})),
		),
	)
}

export const ContainerFacets = ContainerFacetsResponse.fields.data
export type ContainerFacets = typeof ContainerFacets.Type

/** The filter rail's options over the whole window. */
export class ListContainerFacets extends Query.Service<ListContainerFacets>()("maple/ListContainerFacets", {
	args: WindowFields,
	success: ContainerFacets,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(getContainerFacets({ data: { startTime, endTime } }), (response) => response.data),
		),
	)
}

// --- one container ------------------------------------------------------------------------------

/** The summary alone: its failure card's Try again refetches only it. */
export const ContainerSummaryTag = Query.Tag("infra/container-summary")

export class RetryContainerSummary extends Command.Service<RetryContainerSummary>()(
	"infra/RetryContainerSummary",
	{ invalidates: () => [ContainerSummaryTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const ContainerScopeArgs = {
	...WindowFields,
	containerName: Schema.String,
	/** The `host` the list linked with: a name can repeat across hosts. */
	hostName: Schema.optional(Schema.String),
}

export const ContainerSummary = ContainerDetailSummaryResponse.fields.data
export type ContainerSummary = typeof ContainerSummary.Type

/** The container's summary; `null` when it sent nothing in the window. */
export class ReadContainerSummary extends Query.Service<ReadContainerSummary>()(
	"maple/ReadContainerSummary",
	{
		args: ContainerScopeArgs,
		success: ContainerSummary,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [InfraTag, ContainerSummaryTag],
	},
) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(Effect.map(containerDetailSummary({ data: input }), (response) => response.data)),
	)
}

export const ContainerMetric = Schema.Literals([
	"cpu",
	"memory_percent",
	"memory_bytes",
	"network",
	"disk_io",
])
export type ContainerMetric = typeof ContainerMetric.Type

/** One metric's series for the container, bucketed for the window. */
export class ReadContainerSeries extends Query.Service<ReadContainerSeries>()("maple/ReadContainerSeries", {
	args: { ...ContainerScopeArgs, metric: ContainerMetric, bucketSeconds: Schema.Number },
	success: SeriesData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(
			Effect.map(containerInfraTimeseries({ data: input }), (response) => ({
				rows: response.data,
				unit: response.unit,
			})),
		),
	)
}

// --- one host -----------------------------------------------------------------------------------

/** The summary alone: its failure's Try again refetches only it. */
export const HostSummaryTag = Query.Tag("infra/host-summary")

export class RetryHostSummary extends Command.Service<RetryHostSummary>()("infra/RetryHostSummary", {
	invalidates: () => [HostSummaryTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const HostSummary = HostDetailSummaryResponse.fields.data
export type HostSummary = typeof HostSummary.Type

/** The host's summary; `null` when it sent nothing in the window. */
export class ReadHostSummary extends Query.Service<ReadHostSummary>()("maple/ReadHostSummary", {
	args: { ...WindowFields, hostName: Schema.String },
	success: HostSummary,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag, HostSummaryTag],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(Effect.map(hostDetailSummary({ data: input }), (response) => response.data)),
	)
}

export const HostMetric = Schema.Literals(["cpu", "memory", "filesystem", "network", "load15"])
export type HostMetric = typeof HostMetric.Type

/** One metric's series for the host, bucketed for the window. */
export class ReadHostSeries extends Query.Service<ReadHostSeries>()("maple/ReadHostSeries", {
	args: { ...WindowFields, hostName: Schema.String, metric: HostMetric, bucketSeconds: Schema.Number },
	success: SeriesData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(
			Effect.map(hostInfraTimeseries({ data: input }), (response) => ({
				rows: response.data,
				unit: response.unit,
				...Option.match(Option.fromUndefinedOr(response.totals), {
					onNone: () => undefined,
					onSome: (totals) => ({ totals }),
				}),
			})),
		),
	)
}
