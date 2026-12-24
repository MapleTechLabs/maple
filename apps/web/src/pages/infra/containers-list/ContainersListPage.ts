/** `/infra/containers`: the container fleet. One instance per org; search changes arrive as props. */
import { Component, Subscription } from "effect/ui"
import {
	initFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { editFacet, excludedValue, onlyValue, toggledValue } from "@maple/views/kit/filters/facet-lists"
import { Number as Num, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../../route"
import { appRequestsLayer, CloseRailSheet, Navigate } from "../../../app-requests"
import { reportRails } from "../../../chrome"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { HostsViewTabs } from "../../../kit/InfraListParts"
import { FILTER_RAIL } from "../../../outbox"
import {
	ListContainerFacets,
	ListInfraContainers,
	ReadContainersSummary,
	ReadInstallIngestKey,
	RefreshInfra,
	ResolveInfraWindow,
	RetryInfraContainers,
} from "../../../queries/infra"
import { FrameControls, frameHandlers, initFrame, windowOf } from "../kit/Frame"
import { InstallModal } from "../kit/InstallModal"
import { failureOf } from "../kit/results"
import { FilterChips, FiltersRail } from "./ContainersFilters"
import {
	CompleteContainersReloadSpin,
	ContainersListDef,
	ContainersListMessage as Msg,
	DebounceContainersSearch,
	DEFAULT_PRESET,
	ReadContainersFilterSections,
} from "./def"
import { EXCLUDED_OF, type Facet, pageIndexOf, resetKeyOf, type Search, sortOf, windowOnly } from "./derive"
import { ContainersArea, SummaryBand } from "./view"

/** Typing in the search replaces history: Back leaves the list, it does not untype. */
const navigate = (search: Search, isReplace = false) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraContainers({ search })), isReplace })

/** A facet's include param and its excluded twin. */
const paramsOf = (facet: Facet) => ({ include: facet, exclude: EXCLUDED_OF[facet] })

export const ContainersListPageNoDeps = ContainersListDef.make({
	init: ($) =>
		$.set({
			debouncedQuery: $.props.search.q ?? "",
			page: { resetKey: "", index: 0 },
			filterSections: initFilterSections(),
			isInstallOpen: false,
			...initFrame(),
		}).run(ReadContainersFilterSections()),
	update: {
		ChangedQuery: ($, { value }) =>
			$.run(navigate({ ...$.props.search, q: value === "" ? undefined : value }, true)),
		ReadQuery: ($, { q }) =>
			q === $.model.debouncedQuery ? $.model : $.run(DebounceContainersSearch.make({ query: q })),
		ElapsedSearchDebounce: ($, { query }) =>
			query !== ($.props.search.q ?? "") || query === $.model.debouncedQuery
				? $.model
				: $.evolve({ debouncedQuery: query }),
		ChangedScope: ($, { scope }) => $.run(navigate({ ...$.props.search, scope })),
		// A header cycles desc and asc on its key; a new key starts where the interesting rows are.
		ClickedSort: ($, { key }) => {
			const { sortBy, sortDir } = sortOf($.props.search)
			return $.run(
				navigate(
					key === sortBy
						? { ...$.props.search, sortDir: sortDir === "desc" ? "asc" : "desc" }
						: {
								...$.props.search,
								sortBy: key,
								sortDir: key === "containerName" ? "asc" : "desc",
							},
				),
			)
		},
		ToggledFacetOption: ($, { facet, name }) =>
			$.run(navigate(editFacet($.props.search, paramsOf(facet), (lists) => toggledValue(lists, name)))),
		ClickedOnlyFacetOption: ($, { facet, name }) =>
			$.run(navigate(editFacet($.props.search, paramsOf(facet), () => onlyValue(name)))),
		ClickedExcludeFacetOption: ($, { facet, name }) =>
			$.run(
				navigate(editFacet($.props.search, paramsOf(facet), (lists) => excludedValue(lists, name))),
			),
		ClickedClearFilters: ($) => $.run(navigate(windowOnly($.props.search))),
		RemovedFilterChip: ($, { param }) => $.run(navigate({ ...$.props.search, [param]: undefined })),
		ClickedPage: ($, { direction }) =>
			$.evolve({
				page: {
					resetKey: resetKeyOf($.props.search, $.model.debouncedQuery),
					index: Num.ReducerMax.combine(
						0,
						Num.sum(pageIndexOf($.model.page, $.props.search, $.model.debouncedQuery), direction),
					),
				},
			}),
		ClickedRetryContainers: ($) => $.run(RetryInfraContainers.make({})),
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
			completeSpin: (version) => CompleteContainersReloadSpin.make({ version }),
		}),
		ClickedOpenInstall: ($) => $.evolve({ isInstallOpen: true }),
		ClosedInstall: ($) => $.evolve({ isInstallOpen: false }),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => [
		Subscription.make("containers-query", $.props.search.q ?? "", (q) =>
			Stream.make(Msg.ReadQuery({ q })),
		),
		reportRails(FILTER_RAIL),
	],
	view: (h, model) => {
		const props = h.props
		const search = props.search
		const window = windowOf(h.queries.window)
		const containers = h.queries.containers
		const mainFailure = failureOf(containers)
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					title: "Containers",
					description:
						"Sorted worst-first by peak utilization against each container's own limits.",
					actions: FrameControls(h, {
						id: "infra-containers-time-range",
						search,
						defaultPreset: DEFAULT_PRESET,
						window,
						timeZone: props.context.timeZone,
						isReloading: model.isReloading,
						isFailed: AsyncResult.isFailure(containers),
						messages: Msg,
					}),
					tabs: HostsViewTabs(h, "containers", search),
					filters: FiltersRail(
						h,
						{
							search,
							sections: model.filterSections,
							toSectionsMessage: (message) => Msg.GotFilterSections({ message }),
							onToggle: (facet, name) => Msg.ToggledFacetOption({ facet, name }),
							onOnly: (facet, name) => Msg.ClickedOnlyFacetOption({ facet, name }),
							onExclude: (facet, name) => Msg.ClickedExcludeFacetOption({ facet, name }),
							onClear: Msg.ClickedClearFilters(),
						},
						h.queries.facets,
						mainFailure,
					),
					rails: railSheetsOf(props, Msg.ClosedRailSheet()),
					gap: "lg",
				},
				[
					FilterChips(h, search, (param) => Msg.RemovedFilterChip({ param })),
					SummaryBand(h, h.queries.summary, search),
					ContainersArea(
						h,
						{
							search,
							pageIndex: pageIndexOf(model.page, search, model.debouncedQuery),
							referenceTime: window?.window.endTime ?? "",
							nowMs: window?.nowMs ?? 0,
							timeZone: props.context.timeZone,
							modal: InstallModal(h, {
								key: "infra-containers-install",
								props: {
									id: "infra-containers-install",
									orgId: props.context.orgId,
									defaultTab: "docker",
									open: model.isInstallOpen,
								},
								onEmit: { RequestedClose: () => Msg.ClosedInstall() },
							}),
						},
						containers,
					),
				],
			),
		)
	},
})

export const ContainersListPage = ContainersListPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		ListInfraContainers.layer,
		ReadContainersSummary.layer,
		ListContainerFacets.layer,
		ReadInstallIngestKey.layer,
		RefreshInfra.layer,
		RetryInfraContainers.layer,
		...appRequestsLayer,
	]),
)
