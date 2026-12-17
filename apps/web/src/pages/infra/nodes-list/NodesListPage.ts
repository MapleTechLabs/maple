// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/kubernetes/nodes`: the node fleet. One instance per org; search changes arrive as props. */
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import {
	FilterSectionsMessage,
	FilterSectionsModel,
	initFilterSections,
	ReadRememberedFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { toggledValue } from "@maple/views/kit/filters/facet-lists"
import { Number as Num, Schema, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { nextSort, SortState } from "../../../kit/table-sort"
import { KUBERNETES_DESCRIPTION, kubernetesBreadcrumbs, pickTimeSearch } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import { InfraKubernetesNodesSearch } from "../../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { KubernetesViewTabs } from "../../../kit/InfraListParts"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { FILTER_RAIL } from "../../../outbox"
import { ReadInstallIngestKey, RefreshInfra, ResolveInfraWindow } from "../../../queries/infra"
import { ListInfraNodes, ListNodeFacets, NODE_LIST_LIMIT, RetryInfraNodes } from "../../../queries/kubernetes"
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
import { failureOf } from "../kit/results"
import { NodeSortKey } from "./NodesTable"
import { Facet, filtersOf, NodeStatus, NodesArea, NodesRail, type Search } from "./view"

export const DEFAULT_PRESET = "12h"

export const NodesListProps = nativePageProps({ search: InfraKubernetesNodesSearch })

export const NodesListMessage = UiSchema.TaggedEnum({
	ChangedQuery: { value: Schema.String },
	ChangedStatus: { status: Schema.optional(NodeStatus) },
	ClickedClearSearch: {},
	ClickedSort: { key: NodeSortKey },
	ToggledFacetOption: { facet: Facet, name: Schema.String },
	ClickedClearFilters: {},
	ClickedRetryNodes: {},
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	ClickedOpenInstall: {},
	ClosedInstall: {},
	ClosedRailSheet: {},
})
const Msg = NodesListMessage

const NodesListModel = Schema.Struct({
	/** Initial key `cpuUtilization`, descending. */
	sort: SortState,
	filterSections: FilterSectionsModel,
	isInstallOpen: Schema.Boolean,
	...FrameFields,
})

export const CompleteNodesReloadSpin = reloadSpin("infra-nodes/CompleteReloadSpin", (version) =>
	Msg.CompletedReloadSpin({ version }),
)

const windowFields = <E>(
	window: AsyncResult.AsyncResult<{ window: { startTime: string; endTime: string } }, E>,
) => (AsyncResult.isSuccess(window) ? window.value.window : undefined)

const NodesListDef = Html.component({
	name: "NodesListPage",
	props: NodesListProps,
	model: NodesListModel,
	message: NodesListMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		nodes: {
			query: ListInfraNodes,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(window), (window) => ({
						orgId: props.context.orgId,
						...window,
						...filtersOf(props.search),
						limit: NODE_LIST_LIMIT,
					})),
				)
			},
		},
		facets: {
			query: ListNodeFacets,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(window), (window) => ({
						orgId: props.context.orgId,
						...window,
					})),
				)
			},
		},
	},
})

const navigate = (search: Search) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraKubernetesNodes({ search })), isReplace: false })

export const NodesListPageNoDeps = NodesListDef.make({
	init: ($) =>
		$.set({
			sort: { key: "cpuUtilization", dir: "desc" },
			filterSections: initFilterSections(),
			isInstallOpen: false,
			...initFrame(),
		}).run(
			ReadRememberedFilterSections.make({}).pipe(
				Command.map((remembered) => Msg.ReadRememberedSections({ remembered })),
			),
		),
	update: {
		ChangedQuery: ($, { value }) =>
			$.run(navigate({ ...$.props.search, q: value === "" ? undefined : value })),
		ChangedStatus: ($, { status }) => $.run(navigate({ ...$.props.search, status })),
		ClickedClearSearch: ($) => $.run(navigate({ ...$.props.search, q: undefined, status: undefined })),
		ClickedSort: ($, { key }) =>
			$.evolve({ sort: nextSort($.model.sort, key, { stringKeys: ["nodeName"] }) }),
		ToggledFacetOption: ($, { facet, name }) =>
			$.run(
				navigate({
					...$.props.search,
					[facet]: toggledValue({ selected: $.props.search[facet], excluded: undefined }, name)
						.selected,
				}),
			),
		ClickedClearFilters: ($) => $.run(navigate(pickTimeSearch($.props.search))),
		ClickedRetryNodes: ($) => $.run(RetryInfraNodes.make({})),
		GotFilterSections: ($, { message }) => {
			const next = updateFilterSections($.model.filterSections, message)
			return $.evolve({ filterSections: next.model }).run(...next.commands)
		},
		ReadRememberedSections: ($, { remembered }) =>
			$.evolve({ filterSections: withRemembered($.model.filterSections, remembered) }),
		// The window re-reads up to now; a custom range cannot move, so its reads refetch too.
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshInfra.make({}))
				.run(CompleteNodesReloadSpin.make({ version: refreshVersion }))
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
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => [
		reportBreadcrumbs(kubernetesBreadcrumbs("nodes", $.props.search)),
		reportRails(FILTER_RAIL),
	],
	view: (h, model) => {
		const props = h.props
		const search = props.search
		const window = windowOf(h.queries.window)
		const nodes = h.queries.nodes
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					title: "Kubernetes",
					description: KUBERNETES_DESCRIPTION,
					gap: "lg",
					actions: FrameControls(h, {
						id: "infra-nodes-time-range",
						search,
						defaultPreset: DEFAULT_PRESET,
						window,
						isReloading: model.isReloading,
						isFailed: AsyncResult.isFailure(nodes),
						onReset: Msg.ClickedResetTimeRange(),
						onReload: Msg.ClickedReload(),
						onPick: (patch) => Msg.PickedTimeRange({ patch }),
						onReject: (maxRangeSeconds) => Msg.RejectedTimeRange({ maxRangeSeconds }),
					}),
					tabs: KubernetesViewTabs(h, "nodes", search),
					filters: NodesRail(
						h,
						{
							search,
							sections: model.filterSections,
							toSectionsMessage: (message) => Msg.GotFilterSections({ message }),
							onToggle: (facet, name) => Msg.ToggledFacetOption({ facet, name }),
							onClear: Msg.ClickedClearFilters(),
						},
						h.queries.facets,
						failureOf(nodes),
					),
					rails: railSheetsOf(props, Msg.ClosedRailSheet()),
				},
				[
					NodesArea(
						h,
						{
							search,
							sort: model.sort,
							referenceTime: window?.window.endTime ?? "",
							nowMs: window?.nowMs ?? 0,
							timeZone: props.context.timeZone,
							modal: InstallModal(h, {
								key: "infra-nodes-install",
								props: {
									id: "infra-nodes-install",
									orgId: props.context.orgId,
									defaultTab: "kubernetes",
									open: model.isInstallOpen,
								},
								onEmit: { RequestedClose: () => Msg.ClosedInstall() },
							}),
							onOpenInstall: Msg.ClickedOpenInstall(),
							onStatus: (status) => Msg.ChangedStatus({ status }),
							onQuery: (value) => Msg.ChangedQuery({ value }),
							onClearSearch: Msg.ClickedClearSearch(),
							onClearFilters: Msg.ClickedClearFilters(),
							onSort: (key) => Msg.ClickedSort({ key }),
							onRetry: Msg.ClickedRetryNodes(),
						},
						nodes,
					),
				],
			),
		)
	},
})

export const NodesListPage = NodesListPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		ListInfraNodes.layer,
		ListNodeFacets.layer,
		ReadInstallIngestKey.layer,
		RefreshInfra.layer,
		RetryInfraNodes.layer,
		...appRequestsLayer,
	]),
)
