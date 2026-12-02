// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/planetscale`: the database fleet, or the connect prompt. */
import { Component, UiSchema, type View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { EMPTY_VALUE, formatNumber, pluralize } from "@maple/ui/lib/format"
import type { Tone } from "@maple/ui/lib/tone"
import { formatLag, formatStoragePercent } from "@maple/views/charts/planetscale-metric-series"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { LinkButton } from "@maple/views/kit/Button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Array as Arr, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type {
	DatabaseList,
	DatabaseStat,
	PlanetscaleStatus as Status,
} from "../../../../page/infra-integrations/planetscale/data"
import { SortKey } from "../../../../page/infra-integrations/planetscale/list/model"
import { lagTone, utilizationTone } from "../../../../page/infra-integrations/planetscale/metrics"
import {
	derivePlanetScaleSetup,
	metricsCollectionFailing,
	metricsNeverCollected,
} from "../../../../page/infra-integrations/planetscale/setup-steps"
import { nextSort, type Sort, sortStateOf } from "../../../../page/kit/table-sort"
import { AppRoute, hrefOf } from "../../../../route"
import { InfraPlanetscaleSearch } from "../../../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportSource } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { PageHeroParts } from "../../../kit/InfraDetailParts"
import { ListToolbar, ToolbarStat } from "../../../kit/ListToolbar"
import { PageDocsLink } from "../../../kit/SignalEmptyState"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { ResolveInfraWindow } from "../../../queries/infra"
import { PlanetscaleDatabases, PlanetscaleStatus } from "../../../queries/integrations"
import { ListPlanetscaleStats, RefreshPlanetscaleStats } from "../../../queries/planetscale"
import {
	FrameControls,
	FrameFields,
	initFrame,
	pickedSearch,
	reloadSpin,
	resetSearch,
	windowArgs,
	windowOf,
} from "../../infra/kit/Frame"
import { valueOf } from "../../infra/kit/results"
import {
	InventoryNotice,
	inventoryIsStale,
	MetricsNotice,
	PlanetscaleConnectCta,
	RevokedNotice,
	SetupState,
} from "../planetscale-kit/Notices"
import { DatabaseTable, DatabaseTableLoading } from "./DatabaseTable"

export const DEFAULT_PRESET = "12h"

export const PlanetscaleListProps = nativePageProps({ search: InfraPlanetscaleSearch })
type PlanetscaleListProps = typeof PlanetscaleListProps.Type
type Search = PlanetscaleListProps["search"]

export const PlanetscaleListMessage = UiSchema.TaggedEnum({
	ClickedRetryStats: {},
	ClickedSort: { key: SortKey },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
})
type Msg = typeof PlanetscaleListMessage.Type
type H = Html.H<Msg>

export const CompletePlanetscaleReloadSpin = reloadSpin("planetscale-list/CompleteReloadSpin", (version) =>
	PlanetscaleListMessage.CompletedReloadSpin({ version }),
)

const isConnected = (status: AsyncResult.AsyncResult<Status, LoadFailure>): boolean =>
	valueOf(status)?.connected === true

const PlanetscaleListDef = Html.component({
	name: "PlanetscaleListPage",
	props: PlanetscaleListProps,
	model: Schema.Struct({
		/** `null` until a head is clicked: the table's initial sort depends on the metrics state. */
		sort: Schema.NullOr(sortStateOf(SortKey)),
		...FrameFields,
	}),
	message: PlanetscaleListMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		status: { query: PlanetscaleStatus, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// The data reads start once the status says connected: the inventory, and the window's stats.
		databases: {
			query: PlanetscaleDatabases,
			args: ({ props, queries }) =>
				isConnected(queries.status) ? { orgId: props.context.orgId } : undefined,
		},
		stats: {
			query: ListPlanetscaleStats,
			args: ({ props, queries }) =>
				isConnected(queries.status) && AsyncResult.isSuccess(queries.window)
					? { orgId: props.context.orgId, ...queries.window.value.window }
					: undefined,
		},
	},
})

/** Whether nothing was ever scraped: the table hides its metric columns and sorts by name. */
const neverCollected = (status: Status | null): boolean => status !== null && metricsNeverCollected(status)

/** The clicked sort, else the initial one for the metrics state. */
export const sortOf = (sort: Sort<SortKey> | null, status: Status | null): Sort<SortKey> =>
	sort ?? { key: neverCollected(status) ? "name" : "connectionsAvg", dir: "desc" }

const NO_STATS: ReadonlyArray<DatabaseStat> = []

const Loading = (h: H) =>
	h.div
		.class("space-y-4")
		.children(
			ListToolbar(h, { trailing: [Skeleton(h, { className: "h-4 w-72" })] }),
			DatabaseTableLoading(h),
		)

interface Totals {
	readonly connections: number
	readonly lagMax: number
	readonly lagOwner: string | null
	readonly storageMax: number | null
	readonly storageOwner: string | null
}

const NO_TOTALS: Totals = { connections: 0, lagMax: 0, lagOwner: null, storageMax: null, storageOwner: null }

const totalsOf = (stats: ReadonlyArray<DatabaseStat>): Totals =>
	Arr.reduce(stats, NO_TOTALS, (acc, row) => ({
		connections: acc.connections + row.connectionsAvg,
		...(row.replicaLagMaxSeconds > acc.lagMax
			? { lagMax: row.replicaLagMaxSeconds, lagOwner: row.database }
			: { lagMax: acc.lagMax, lagOwner: acc.lagOwner }),
		...(row.storageUsedPercent !== null &&
		(acc.storageMax === null || row.storageUsedPercent > acc.storageMax)
			? { storageMax: row.storageUsedPercent, storageOwner: row.database }
			: { storageMax: acc.storageMax, storageOwner: acc.storageOwner }),
	}))

const NoDatabases = (h: H) =>
	Empty(h, "py-16").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "PlanetScaleIcon", { size: 16 })),
			EmptyTitle(h).children("No databases discovered yet"),
			EmptyDescription(h).children(
				"Maple refreshes the database and branch list within a few minutes of connecting. If this persists, check that the connection still has the read_databases permission.",
			),
		),
		EmptyActions(h).children(
			LinkButton(
				h,
				{
					variant: "outline",
					size: "sm",
					href: hrefOf(AppRoute.SourcesNew({ search: { integration: "planetscale" } })),
				},
				["Check the connection"],
			),
			PageDocsLink(h, "planetscale"),
		),
	)

// A neutral reading needs no dot.
const dotOf = (tone: Tone): Tone | undefined => (tone === "neutral" ? undefined : tone)

/** The fleet's figures as toolbar readouts; the worst storage and lag name their database. */
const SummaryToolbar = (
	h: H,
	options: Readonly<{ databases: number; branchTotal: number; never: boolean; totals: Totals }>,
) => {
	const { totals } = options
	const lagHasOwner = totals.lagOwner !== null && totals.lagMax > 0
	return ListToolbar(h, {
		trailing: [
			ToolbarStat(h, {
				value: String(options.databases),
				label: pluralize(options.databases, "database"),
			}),
			ToolbarStat(h, {
				value: String(options.branchTotal),
				label: pluralize(options.branchTotal, "branch", "branches"),
			}),
			...(options.never
				? []
				: [
						ToolbarStat(h, {
							value:
								totals.storageMax === null
									? EMPTY_VALUE
									: formatStoragePercent(totals.storageMax),
							label:
								totals.storageOwner === null
									? "worst storage"
									: `worst storage (${totals.storageOwner})`,
							dot:
								totals.storageMax === null
									? undefined
									: dotOf(utilizationTone(totals.storageMax)),
						}),
						ToolbarStat(h, {
							value: formatLag(totals.lagMax),
							label: lagHasOwner
								? `worst replica lag (${totals.lagOwner})`
								: "worst replica lag",
							dot: dotOf(lagTone(totals.lagMax)),
						}),
						...(lagHasOwner
							? []
							: [
									ToolbarStat(h, {
										value: formatNumber(totals.connections),
										label: "connections",
									}),
								]),
					]),
		],
	})
}

/** The stats' latest failure, shown even beside earlier numbers (none of which are drawn then). */
const statsFailureOf = (stats: AsyncResult.AsyncResult<ReadonlyArray<DatabaseStat>, LoadFailure>) =>
	AsyncResult.matchWithError(stats, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

type Clock = Readonly<{ nowMs: number; timeZone: string }>

const Content = (
	h: H,
	options: Readonly<{
		status: Status
		inventory: DatabaseList
		stats: AsyncResult.AsyncResult<ReadonlyArray<DatabaseStat>, LoadFailure>
		sort: Sort<SortKey> | null
		clock: Clock
	}>,
) => {
	const { status, inventory, clock } = options
	// A failed read shows no numbers.
	const stats = AsyncResult.isSuccess(options.stats) ? options.stats.value : NO_STATS
	const never = neverCollected(status)
	const branchTotal = Arr.reduce(inventory.databases, 0, (sum, db) => sum + db.branches.length)
	const showInventoryNotice =
		status.last_inventory_error !== null || inventoryIsStale(inventory.last_inventory_at, clock.nowMs)
	const statsFailure = statsFailureOf(options.stats)
	return h.div.class("space-y-6").children(
		status.revoked_at !== null && RevokedNotice(h),
		status.revoked_at === null &&
			!never &&
			metricsCollectionFailing(status, clock.nowMs) &&
			MetricsNotice(h, status),
		showInventoryNotice &&
			InventoryNotice(h, {
				lastInventoryAt: inventory.last_inventory_at,
				lastInventoryError: status.last_inventory_error,
				...clock,
			}),
		statsFailure !== null &&
			ErrorState(h, {
				failure: statsFailure,
				title: "Couldn't load database stats",
				onRetry: PlanetscaleListMessage.ClickedRetryStats(),
				variant: "row",
			}),
		never &&
			SetupState(
				h,
				derivePlanetScaleSetup(status, clock.nowMs, {
					databases: inventory.databases.length,
					branches: branchTotal,
				}).checks,
			),
		SummaryToolbar(h, {
			databases: inventory.databases.length,
			branchTotal,
			never,
			totals: totalsOf(stats),
		}),
		inventory.databases.length === 0
			? NoDatabases(h)
			: DatabaseTable(h, {
					databases: inventory.databases,
					stats,
					sort: sortOf(options.sort, status),
					onSort: (key) => PlanetscaleListMessage.ClickedSort({ key }),
					isWaiting: AsyncResult.isInitial(options.stats) || options.stats.waiting,
					metricsPaused: never,
					emptyMessage: "No databases in the inventory",
				}),
	)
}

const Failure = (h: H, failure: LoadFailure) => ErrorState(h, { failure })

/** A read's state: loading, its failure (a failed refetch keeps nothing), or `render`. */
const matchRead = <A>(
	h: H,
	result: AsyncResult.AsyncResult<A, LoadFailure>,
	render: (value: A) => View.Content<Msg>,
	keepsStale: boolean,
) => {
	const stale = keepsStale ? valueOf(result) : null
	return AsyncResult.matchWithError(result, {
		onInitial: (): View.Content<Msg> => Loading(h),
		onError: (failure): View.Content<Msg> => (stale === null ? Failure(h, failure) : render(stale)),
		onDefect: (defect): View.Content<Msg> => Failure(h, toLoadFailure(defect)),
		onSuccess: ({ value }): View.Content<Msg> => render(value),
	})
}

const navigate = (search: Search) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraPlanetscale({ search })), isReplace: false })

export const PlanetscaleListPageNoDeps = PlanetscaleListDef.make({
	init: ($) => $.set({ sort: null, ...initFrame() }),
	update: {
		ClickedRetryStats: ($) => $.run(RefreshPlanetscaleStats.make({})),
		ClickedSort: ($, { key }) =>
			$.evolve({
				sort: nextSort(sortOf($.model.sort, valueOf($.queries.status)), key, {
					stringKeys: ["name"],
				}),
			}),
		// The window re-reads up to now; a custom range cannot move, so its stats refetch too.
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshPlanetscaleStats.make({}))
				.run(CompletePlanetscaleReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) => $.run(navigate(resetSearch($.props.search, DEFAULT_PRESET))),
		PickedTimeRange: ($, { patch }) => $.run(navigate(pickedSearch($.props.search, patch))),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
	},
	subscriptions: () => [reportSource({ _tag: "Platform", platform: "planetscale" })],
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		const frame = windowOf(queries.window)
		const clock = { nowMs: frame?.nowMs ?? 0, timeZone: props.context.timeZone }
		const hero = PageHeroParts(h, {
			title: "PlanetScale",
			description:
				"Database health from your PlanetScale organization: connections, CPU, memory, storage, and replication lag for every branch.",
		})
		const connected = (status: Status): View.Content<Msg> =>
			!status.connected
				? PlanetscaleConnectCta(h)
				: matchRead(
						h,
						queries.databases,
						(inventory) =>
							Content(h, { status, inventory, stats: queries.stats, sort: model.sort, clock }),
						false,
					)
		return DashboardPage(
			h,
			{
				gap: "lg",
				titleContent: hero.title,
				actions: FrameControls(h, {
					id: "planetscale-time-range",
					search: props.search,
					defaultPreset: DEFAULT_PRESET,
					window: frame,
					isReloading: model.isReloading,
					isFailed: false,
					onReset: PlanetscaleListMessage.ClickedResetTimeRange(),
					onReload: PlanetscaleListMessage.ClickedReload(),
					onPick: (patch) => PlanetscaleListMessage.PickedTimeRange({ patch }),
					onReject: (maxRangeSeconds) =>
						PlanetscaleListMessage.RejectedTimeRange({ maxRangeSeconds }),
				}),
			},
			[hero.body, matchRead(h, queries.status, connected, true)],
		)
	},
})

export const PlanetscaleListPage = PlanetscaleListPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		PlanetscaleStatus.layer,
		PlanetscaleDatabases.layer,
		ListPlanetscaleStats.layer,
		RefreshPlanetscaleStats.layer,
		...appRequestsLayer,
	]),
)
