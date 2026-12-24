/** `/infra/kubernetes/workloads`: one workload kind's fleet. One instance per org; search changes arrive as props. */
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
import { Schema, String as Str, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { clickedUrlSort, type Sort, sortFromUrl } from "../../../kit/table-sort"
import { KUBERNETES_DESCRIPTION, kubernetesBreadcrumbs, pickTimeSearch } from "../../../kit/view-tabs"
import { effectiveTimeSearch } from "../kit/DetailPivots"
import { AppRoute, hrefOf } from "../../../route"
import { InfraKubernetesWorkloadsSearch } from "../../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate, ReadInfraSurfaces } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { KubernetesViewTabs } from "../../../kit/InfraListParts"
import { FILTER_RAIL } from "../../../outbox"
import { ReadInstallIngestKey, RefreshInfra, ResolveInfraWindow } from "../../../queries/infra"
import {
	ListInfraWorkloads,
	ListWorkloadFacets,
	RetryInfraWorkloads,
	WORKLOAD_LIST_LIMIT,
	WorkloadKind,
} from "../../../queries/kubernetes"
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
import { WorkloadSortKey } from "./WorkloadsTable"
import {
	Facet,
	filtersOf,
	isClusterReporting,
	isProbePending,
	kindLabelOf,
	kindOf,
	type Search,
	WorkloadScope,
} from "./derive"
import { WorkloadsArea, WorkloadsRail } from "./view"

export const DEFAULT_PRESET = "12h"

export const WorkloadsListProps = nativePageProps({ search: InfraKubernetesWorkloadsSearch })
export type WorkloadsListPropsType = typeof WorkloadsListProps.Type

export const WorkloadsListMessage = UiSchema.TaggedEnum({
	ChangedQuery: { value: Schema.String },
	ChangedScope: { scope: Schema.optional(WorkloadScope) },
	ChangedKind: { kind: WorkloadKind },
	ClickedClearSearch: {},
	ClickedSort: { key: WorkloadSortKey },
	ToggledFacetOption: { facet: Facet, name: Schema.String },
	ClickedClearFilters: {},
	ClickedRetryWorkloads: {},
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	...FrameMessageFields,
	ClickedOpenInstall: {},
	ClosedInstall: {},
	ClosedRailSheet: {},
})
const Msg = WorkloadsListMessage

const WorkloadsListModel = Schema.Struct({
	filterSections: FilterSectionsModel,
	isInstallOpen: Schema.Boolean,
	...FrameFields,
})

export const CompleteWorkloadsReloadSpin = reloadSpin("infra-workloads/CompleteReloadSpin", (version) =>
	Msg.CompletedReloadSpin({ version }),
)

const windowFields = <E>(
	window: AsyncResult.AsyncResult<{ window: { startTime: string; endTime: string } }, E>,
) => (AsyncResult.isSuccess(window) ? window.value.window : undefined)

const WorkloadsListDef = Html.component({
	name: "WorkloadsListPage",
	props: WorkloadsListProps,
	model: WorkloadsListModel,
	message: WorkloadsListMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		workloads: {
			query: ListInfraWorkloads,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(window), (window) => ({
						orgId: props.context.orgId,
						...window,
						kind: kindOf(props.search),
						...filtersOf(props.search),
						limit: WORKLOAD_LIST_LIMIT,
					})),
				)
			},
		},
		facets: {
			query: ListWorkloadFacets,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(window), (window) => ({
						orgId: props.context.orgId,
						...window,
						kind: kindOf(props.search),
					})),
				)
			},
		},
	},
})

/** No column: the server sorts worst first. */
const DEFAULT_SORT: Sort = { key: null, dir: "desc" }

/** Typing in the search replaces history: Back leaves the list, it does not untype. */
const navigate = (search: Search, isReplace = false) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraKubernetesWorkloads({ search })), isReplace })

export const WorkloadsListPageNoDeps = WorkloadsListDef.make({
	init: ($) =>
		$.set({
			filterSections: initFilterSections(),
			isInstallOpen: false,
			...initFrame(),
		})
			.run(
				ReadRememberedFilterSections.make({}).pipe(
					Command.map((remembered) => Msg.ReadRememberedSections({ remembered })),
				),
			)
			// The sidebar's presence probe, which this page reads for its empty states.
			.run(ReadInfraSurfaces.make({})),
	update: {
		ChangedQuery: ($, { value }) =>
			$.run(navigate({ ...$.props.search, q: value === "" ? undefined : value }, true)),
		ChangedScope: ($, { scope }) => $.run(navigate({ ...$.props.search, scope })),
		ChangedKind: ($, { kind }) => $.run(navigate({ ...$.props.search, kind, workloadNames: undefined })),
		ClickedClearSearch: ($) => $.run(navigate({ ...$.props.search, q: undefined, scope: undefined })),
		ClickedSort: ($, { key }) =>
			$.run(
				navigate({
					...$.props.search,
					...clickedUrlSort(sortFromUrl($.props.search, DEFAULT_SORT), key, DEFAULT_SORT, {
						stringKeys: ["workloadName"],
						resettable: true,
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
					kind: $.props.search.kind,
					sortBy: $.props.search.sortBy,
					sortDir: $.props.search.sortDir,
				}),
			),
		ClickedRetryWorkloads: ($) => $.run(RetryInfraWorkloads.make({})),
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
			completeSpin: (version) => CompleteWorkloadsReloadSpin.make({ version }),
		}),
		ClickedOpenInstall: ($) => $.evolve({ isInstallOpen: true }),
		ClosedInstall: ($) => $.evolve({ isInstallOpen: false }),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => [
		reportBreadcrumbs(kubernetesBreadcrumbs("workloads", $.props.search)),
		reportRails(FILTER_RAIL),
	],
	view: (h, model) => {
		const props = h.props
		const search = props.search
		const window = windowOf(h.queries.window)
		const workloads = h.queries.workloads
		const kind = kindOf(search)
		const kindLabel = kindLabelOf(kind)
		const infra = props.context.infra
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					title: "Kubernetes",
					description: KUBERNETES_DESCRIPTION,
					gap: "lg",
					actions: FrameControls(h, {
						id: "infra-workloads-time-range",
						search,
						defaultPreset: DEFAULT_PRESET,
						window,
						timeZone: props.context.timeZone,
						isReloading: model.isReloading,
						isFailed: AsyncResult.isFailure(workloads),
						messages: Msg,
					}),
					tabs: KubernetesViewTabs(h, "workloads", search),
					filters: WorkloadsRail(
						h,
						{
							search,
							label: Str.replace(/s$/, "")(kindLabel),
							sections: model.filterSections,
							toSectionsMessage: (message) => Msg.GotFilterSections({ message }),
							onToggle: (facet, name) => Msg.ToggledFacetOption({ facet, name }),
							onClear: Msg.ClickedClearFilters(),
						},
						h.queries.facets,
						failureOf(workloads),
					),
					rails: railSheetsOf(props, Msg.ClosedRailSheet()),
				},
				[
					WorkloadsArea(
						h,
						{
							search,
							kind,
							kindLabel,
							sort: sortFromUrl(search, DEFAULT_SORT),
							isProbePending: isProbePending(infra),
							isClusterReporting: isClusterReporting(infra),
							referenceTime: window?.window.endTime ?? "",
							nowMs: window?.nowMs ?? 0,
							timeZone: props.context.timeZone,
							timeSearch: effectiveTimeSearch(search, DEFAULT_PRESET),
							modal: InstallModal(h, {
								key: "infra-workloads-install",
								props: {
									id: "infra-workloads-install",
									orgId: props.context.orgId,
									defaultTab: "kubernetes",
									open: model.isInstallOpen,
								},
								onEmit: { RequestedClose: () => Msg.ClosedInstall() },
							}),
							onOpenInstall: Msg.ClickedOpenInstall(),
							onKind: (next) => Msg.ChangedKind({ kind: next }),
							onScope: (scope) => Msg.ChangedScope({ scope }),
							onQuery: (value) => Msg.ChangedQuery({ value }),
							onClearSearch: Msg.ClickedClearSearch(),
							onClearFilters: Msg.ClickedClearFilters(),
							onSort: (key) => Msg.ClickedSort({ key }),
							onRetry: Msg.ClickedRetryWorkloads(),
						},
						workloads,
					),
				],
			),
		)
	},
})

export const WorkloadsListPage = WorkloadsListPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		ListInfraWorkloads.layer,
		ListWorkloadFacets.layer,
		ReadInstallIngestKey.layer,
		RefreshInfra.layer,
		RetryInfraWorkloads.layer,
		...appRequestsLayer,
	]),
)
