// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/hosts`: the host fleet. One instance per org; search changes arrive as props. */
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { HStack } from "@maple/views/kit/Stack"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { filterHosts, HostScope, HostSortKey } from "./derive"
import { countLabel } from "../../../model/infra/kit/page-parts"
import { nextSort, SortState, type SortAccessors, sortRowsBy } from "../../../model/kit/table-sort"
import { AppRoute, hrefOf } from "../../../../route"
import { InfraHostsSearch } from "../../../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import {
	HOST_LIST_LIMIT,
	type HostRow,
	ListInfraHosts,
	ReadInstallIngestKey,
	RefreshInfra,
	ResolveInfraWindow,
} from "../../../queries/infra"
import {
	FrameControls,
	FrameFields,
	initFrame,
	pickedSearch,
	reloadSpin,
	resetSearch,
	windowArgs,
	windowOf,
} from "../kit/Frame"
import { InstallModal } from "../kit/InstallModal"
import {
	FLEET_BAND_BOXED,
	FleetBandLoading,
	HostsViewTabs,
	SearchToolbar,
	SetupEmpty,
} from "../../../kit/InfraListParts"
import { HostSummaryBand } from "./HostSummaryBand"
import { HostsTable, HostsTableLoading } from "./HostsTable"

export const DEFAULT_PRESET = "12h"

export const HostsListProps = nativePageProps({ search: InfraHostsSearch })
type HostsListProps = typeof HostsListProps.Type
type Search = HostsListProps["search"]

export const HostsListMessage = UiSchema.TaggedEnum({
	ChangedQuery: { value: Schema.String },
	ChangedScope: { scope: Schema.optional(HostScope) },
	ClickedClearSearch: {},
	ClickedSort: { key: HostSortKey },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	ClickedOpenInstall: {},
	ClosedInstall: {},
})
type HostsListMessage = typeof HostsListMessage.Type

const HostsListModel = Schema.Struct({
	/** Initial key `cpuPct`, descending. */
	sort: SortState,
	isInstallOpen: Schema.Boolean,
	...FrameFields,
})
type Model = typeof HostsListModel.Type

export const CompleteHostsReloadSpin = reloadSpin("infra-hosts/CompleteReloadSpin", (version) =>
	HostsListMessage.CompletedReloadSpin({ version }),
)

/** The `HostRow` columns the table sorts by key. */
export const HOST_SORT_ACCESSORS: SortAccessors<HostRow> = new Map<string, (row: HostRow) => string | number>(
	[
		["cpuPct", (row) => row.cpuPct],
		["hostName", (row) => row.hostName],
		["load15", (row) => row.load15],
		["lastSeen", (row) => row.lastSeen],
	],
)

const HostsListDef = Html.component({
	name: "HostsListPage",
	props: HostsListProps,
	model: HostsListModel,
	message: HostsListMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		hosts: {
			query: ListInfraHosts,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? { orgId: props.context.orgId, ...queries.window.value.window }
					: undefined,
		},
	},
})

type H = Html.H<HostsListMessage>

const openInstall = HostsListMessage.ClickedOpenInstall()

const navigate = (search: Search) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraHosts({ search })), isReplace: false })

type ListState = Readonly<{
	search: Search
	model: Model
	nowMs: number
	referenceTime: string
	timeZone: string
}>

const trailingOf = (hosts: ReadonlyArray<HostRow>, filtered: ReadonlyArray<HostRow>): string =>
	hosts.length >= HOST_LIST_LIMIT
		? `${formatNumber(filtered.length)} of the ${formatNumber(HOST_LIST_LIMIT)} most recently seen hosts`
		: filtered.length === hosts.length
			? countLabel(hosts.length, hosts.length, "host")
			: `${formatNumber(filtered.length)} of ${formatNumber(hosts.length)} hosts`

type Shown = Readonly<{
	hosts: ReadonlyArray<HostRow>
	scope: HostScope | undefined
	q: string
	referenceTime: string
	sort: SortState
	filtered: ReadonlyArray<HostRow>
	sorted: ReadonlyArray<HostRow>
}>

// A render that keeps the rows, search, scope and sort (a reload's busy state) skips the filter and sort.
let lastShown: Shown | null = null

const shownOf = (state: ListState, hosts: ReadonlyArray<HostRow>): Shown => {
	const scope = state.search.scope
	const q = state.search.q ?? ""
	const known = lastShown
	if (
		known !== null &&
		known.hosts === hosts &&
		known.scope === scope &&
		known.q === q &&
		known.referenceTime === state.referenceTime &&
		known.sort === state.model.sort
	)
		return known
	const filtered = filterHosts(hosts, scope, q, state.referenceTime)
	const sorted = sortRowsBy(filtered, state.model.sort, HOST_SORT_ACCESSORS)
	lastShown = {
		hosts,
		scope,
		q,
		referenceTime: state.referenceTime,
		sort: state.model.sort,
		filtered,
		sorted,
	}
	return lastShown
}

const HostList = (h: H, state: ListState, hosts: ReadonlyArray<HostRow>, isWaiting: boolean) => {
	const scope = state.search.scope
	const { filtered, sorted } = shownOf(state, hosts)
	return h.div
		.attrs({
			class: cn("space-y-4", refreshingClass(isWaiting)),
			"aria-busy": isWaiting ? "true" : undefined,
		})
		.children(
			HostSummaryBand(h, {
				hosts,
				referenceTime: state.referenceTime,
				activeScope: scope,
				onScopeChange: (next) => HostsListMessage.ChangedScope({ scope: next }),
				className: FLEET_BAND_BOXED,
			}),
			SearchToolbar(h, {
				id: "infra-hosts-search",
				value: state.search.q ?? "",
				onInput: (value) => HostsListMessage.ChangedQuery({ value }),
				onClear: HostsListMessage.ChangedQuery({ value: "" }),
				placeholder: "Search hosts…",
				trailing: trailingOf(hosts, filtered),
			}),
			filtered.length === 0
				? FilteredEmpty(h, {
						noun: "hosts",
						className: "py-12",
						icon: Icon(h, "MagnifierIcon", { size: 16 }),
						title: "No hosts match",
						description: "Try a different name, or clear the search and scope to see every host.",
						onClear: HostsListMessage.ClickedClearSearch(),
						clearLabel: "Clear",
					})
				: HostsTable(h, sorted, {
						nowMs: state.nowMs,
						timeZone: state.timeZone,
						isWaiting,
						sort: state.model.sort,
						onSort: (key) => HostsListMessage.ClickedSort({ key }),
						onClearFilters: HostsListMessage.ClickedClearSearch(),
					}),
		)
}

const Loading = (h: H) =>
	h.div.class("space-y-4").children(FleetBandLoading(h, 3, FLEET_BAND_BOXED), HostsTableLoading(h))

const NoHosts = (h: H) =>
	SetupEmpty(h, {
		icon: Icon(h, "ServerIcon", { size: 16 }),
		title: "No hosts reporting yet",
		description:
			"Run the OpenTelemetry Collector with the hostmetrics receiver on a host, or install the Helm chart to report every Kubernetes node.",
		actionLabel: "Add host",
		onAction: openInstall,
		docs: "hosts",
	})

const Body = (h: H, state: ListState, hosts: AsyncResult.AsyncResult<ReadonlyArray<HostRow>, LoadFailure>) =>
	AsyncResult.matchWithError(hosts, {
		onInitial: () => Loading(h),
		onError: (failure) => Failed(h, failure),
		onDefect: (defect) => Failed(h, toLoadFailure(defect)),
		onSuccess: ({ value, waiting }) =>
			value.length === 0 ? NoHosts(h) : HostList(h, state, value, waiting),
	})

const Failed = (h: H, failure: LoadFailure) =>
	ErrorState(h, { failure, title: "Couldn't load hosts", onRetry: HostsListMessage.ClickedReload() })

/** With no host yet, the setup empty state offers Add host instead of the header. */
const showsSetupEmpty = (hosts: AsyncResult.AsyncResult<ReadonlyArray<HostRow>, LoadFailure>): boolean =>
	AsyncResult.isSuccess(hosts) && hosts.value.length === 0

export const HostsListPageNoDeps = HostsListDef.make({
	init: ($) => $.set({ sort: { key: "cpuPct", dir: "desc" }, isInstallOpen: false, ...initFrame() }),
	update: {
		ChangedQuery: ($, { value }) =>
			$.run(navigate({ ...$.props.search, q: value === "" ? undefined : value })),
		ChangedScope: ($, { scope }) => $.run(navigate({ ...$.props.search, scope })),
		ClickedClearSearch: ($) => $.run(navigate({ ...$.props.search, q: undefined, scope: undefined })),
		ClickedSort: ($, { key }) =>
			$.evolve({ sort: nextSort($.model.sort, key, { stringKeys: ["hostName"] }) }),
		// The window re-reads up to now; a custom range cannot move, so its reads refetch too.
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshInfra.make({}))
				.run(CompleteHostsReloadSpin.make({ version: refreshVersion }))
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
		ClickedOpenInstall: ($) => $.evolve({ isInstallOpen: true }),
		ClosedInstall: ($) => $.evolve({ isInstallOpen: false }),
	},
	view: (h, model) => {
		const props = h.props
		const search = props.search
		const window = windowOf(h.queries.window)
		const hosts = h.queries.hosts
		const state: ListState = {
			search,
			model,
			nowMs: window?.nowMs ?? 0,
			referenceTime: window?.window.endTime ?? "",
			timeZone: props.context.timeZone,
		}
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					title: "Hosts",
					description:
						"Every machine sending CPU, memory, disk and network metrics, busiest first.",
					actions: HStack(h, { gap: "2", wrap: true }).children(
						!showsSetupEmpty(hosts) &&
							Button(h, { size: "sm", variant: "outline" }, [
								Icon(h, "PlusIcon"),
								"Add host",
							]).on("click", openInstall),
						FrameControls(h, {
							id: "infra-hosts-time-range",
							search,
							defaultPreset: DEFAULT_PRESET,
							window,
							isReloading: model.isReloading,
							isFailed: AsyncResult.isFailure(hosts),
							onReset: HostsListMessage.ClickedResetTimeRange(),
							onReload: HostsListMessage.ClickedReload(),
							onPick: (patch) => HostsListMessage.PickedTimeRange({ patch }),
							onReject: (maxRangeSeconds) =>
								HostsListMessage.RejectedTimeRange({ maxRangeSeconds }),
						}),
					),
					tabs: HostsViewTabs(h, "hosts", search),
					gap: "lg",
				},
				[
					Body(h, state, hosts),
					InstallModal(h, {
						key: "infra-hosts-install",
						props: {
							id: "infra-hosts-install",
							orgId: props.context.orgId,
							defaultTab: "hosts",
							open: model.isInstallOpen,
						},
						onEmit: { RequestedClose: () => HostsListMessage.ClosedInstall() },
					}),
				],
			),
		)
	},
})

export const HostsListPage = HostsListPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		ListInfraHosts.layer,
		ReadInstallIngestKey.layer,
		RefreshInfra.layer,
		...appRequestsLayer,
	]),
)
