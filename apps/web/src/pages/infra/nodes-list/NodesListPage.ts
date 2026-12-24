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
import { Schema, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { clickedUrlSort, type Sort, sortFromUrl } from "../../../kit/table-sort"
import { KUBERNETES_DESCRIPTION, kubernetesBreadcrumbs, pickTimeSearch } from "../../../kit/view-tabs"
import { effectiveTimeSearch } from "../kit/DetailPivots"
import { AppRoute, hrefOf } from "../../../route"
import { InfraKubernetesNodesSearch } from "../../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { KubernetesViewTabs } from "../../../kit/InfraListParts"
import { FILTER_RAIL } from "../../../outbox"
import { ReadInstallIngestKey, RefreshInfra, ResolveInfraWindow } from "../../../queries/infra"
import { ListInfraNodes, ListNodeFacets, NODE_LIST_LIMIT, RetryInfraNodes } from "../../../queries/kubernetes"
import {
	FrameControls,
	FrameFields,
	frameHandlers,
	FrameMessageFields,
	initFrame,
	reloadSpin,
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
	...FrameMessageFields,
	ClickedOpenInstall: {},
	ClosedInstall: {},
	ClosedRailSheet: {},
})
const Msg = NodesListMessage

const NodesListModel = Schema.Struct({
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

/** Without a chosen column: the busiest CPU first. */
const DEFAULT_SORT: Sort = { key: "cpuUtilization", dir: "desc" }

/** Typing in the search replaces history: Back leaves the list, it does not untype. */
const navigate = (search: Search, isReplace = false) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraKubernetesNodes({ search })), isReplace })

export const NodesListPageNoDeps = NodesListDef.make({
	init: ($) =>
		$.set({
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
			$.run(navigate({ ...$.props.search, q: value === "" ? undefined : value }, true)),
		ChangedStatus: ($, { status }) => $.run(navigate({ ...$.props.search, status })),
		ClickedClearSearch: ($) => $.run(navigate({ ...$.props.search, q: undefined, status: undefined })),
		ClickedSort: ($, { key }) =>
			$.run(
				navigate({
					...$.props.search,
					...clickedUrlSort(sortFromUrl($.props.search, DEFAULT_SORT), key, DEFAULT_SORT, {
						stringKeys: ["nodeName"],
					}),
				}),
			),
		ToggledFacetOption: ($, { facet, name }) =>
			$.run(
				navigate({
					...$.props.search,
					[facet]: toggledValue({ selected: $.props.search[facet], excluded: undefined }, name)
						.selected,
				}),
			),
		ClickedClearFilters: ($) =>
			$.run(
				navigate({
					...pickTimeSearch($.props.search),
					sortBy: $.props.search.sortBy,
					sortDir: $.props.search.sortDir,
				}),
			),
		ClickedRetryNodes: ($) => $.run(RetryInfraNodes.make({})),
		GotFilterSections: ($, { message }) => {
			const next = updateFilterSections($.model.filterSections, message)
			return $.evolve({ filterSections: next.model }).run(...next.commands)
		},
		ReadRememberedSections: ($, { remembered }) =>
			$.evolve({ filterSections: withRemembered($.model.filterSections, remembered) }),
		// The window re-reads up to now; a custom range cannot move, so its reads refetch too.
		...frameHandlers({
			message: Msg,
			defaultPreset: DEFAULT_PRESET,
			navigate: (search) => navigate(search),
			reload: () => [RefreshInfra.make({})],
			completeSpin: (version) => CompleteNodesReloadSpin.make({ version }),
		}),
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
						timeZone: props.context.timeZone,
						isReloading: model.isReloading,
						isFailed: AsyncResult.isFailure(nodes),
						messages: Msg,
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
							sort: sortFromUrl(search, DEFAULT_SORT),
							referenceTime: window?.window.endTime ?? "",
							nowMs: window?.nowMs ?? 0,
							timeZone: props.context.timeZone,
							timeSearch: effectiveTimeSearch(search, DEFAULT_PRESET),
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
