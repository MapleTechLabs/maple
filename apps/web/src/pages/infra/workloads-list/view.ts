// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The workloads list's body and filter rail (Effect UI), as `page/infra/kubernetes/workloads/view`. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { TONE_FILL } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { FilterSection } from "@maple/views/kit/filters/FilterSection"
import type { FilterSectionsMessage, FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import {
	FilterSidebarBody,
	FilterSidebarEmpty,
	FilterSidebarError,
	FilterSidebarFrame,
	FilterSidebarHeader,
	FilterSidebarLoading,
} from "@maple/views/kit/filters/FilterSidebar"
import { Icon } from "@maple/views/kit/Icon"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { EmptyActions, FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { Number as Num, Array as Arr, Record as Rec, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { countLabel } from "../model/kit/page-parts"
import { type SortAccessors, type SortState, sortRowsBy } from "../../../kit/table-sort"
import { FleetBand, SearchToolbar, SetupEmpty } from "../../../kit/InfraListParts"
import type { ReadInstallIngestKey } from "../../../queries/infra"
import {
	WORKLOAD_LIST_LIMIT,
	type WorkloadFacets,
	type WorkloadKind,
	type WorkloadRow,
} from "../../../queries/kubernetes"
import { failureOf, valueOf } from "../kit/results"
import { type Facet, hasFilters, KIND_OPTIONS, scopeOf, type Search, type WorkloadScope } from "./derive"
import { type WorkloadSortKey, WorkloadsTable, WorkloadsTableLoading } from "./WorkloadsTable"

const SORT_ACCESSORS: SortAccessors<WorkloadRow> = new Map<string, (row: WorkloadRow) => string | number>([
	["workloadName", (row) => row.workloadName],
	["podCount", (row) => row.podCount],
	["restarts", (row) => row.restarts],
	["peakCpuLimitPct", (row) => row.peakCpuLimitPct],
	["peakMemoryLimitPct", (row) => row.peakMemoryLimitPct],
	["lastSeen", (row) => row.lastSeen],
])

export type BodyInputs<M> = Readonly<{
	search: Search
	kind: WorkloadKind
	kindLabel: string
	sort: SortState
	/** The presence probe: still pending, or whether any Kubernetes surface reports. */
	isProbePending: boolean
	isClusterReporting: boolean
	referenceTime: string
	nowMs: number
	timeZone: string
	modal: View.Content<M, ReadInstallIngestKey>
	onOpenInstall: M
	onKind: (kind: WorkloadKind) => M
	onScope: (scope: WorkloadScope | undefined) => M
	onQuery: (value: string) => M
	onClearSearch: M
	onClearFilters: M
	onSort: (key: WorkloadSortKey) => M
	onRetry: M
}>

const OtherKinds = <M>(h: Html.H<M>, inputs: BodyInputs<M>) =>
	Arr.map(
		Arr.filter(KIND_OPTIONS, (option) => option.value !== inputs.kind),
		(option) =>
			Button(h, { variant: "outline", size: "sm" }, ["Show ", option.label])
				.key(option.value)
				.on("click", inputs.onKind(option.value)),
	)

/** The cluster already reports, so only this kind is missing: no install advice. */
const EmptyKindInWindow = <M>(h: Html.H<M>, inputs: BodyInputs<M>) =>
	Empty(h, "py-16").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "GridIcon", { size: 16 })),
			EmptyTitle(h).children(`No ${inputs.kindLabel} in this window`),
			EmptyDescription(h).children(
				"Your cluster is reporting, but no pod carried a ",
				`k8s.${inputs.kind}.name`,
				" attribute in this window.",
			),
		),
		EmptyActions(h).children(OtherKinds(h, inputs)),
	)

const EmptyKind = <M>(h: Html.H<M>, inputs: BodyInputs<M>) =>
	SetupEmpty(h, {
		icon: Icon(h, "GridIcon", { size: 16 }),
		title: `No ${inputs.kindLabel} reporting yet`,
		description:
			"Maple aggregates pod metrics by k8s.deployment.name, k8s.statefulset.name, k8s.daemonset.name, and k8s.job.name. If the Helm chart is not installed yet, install it so the k8sattributes processor can tag pod metrics with their workload. If it is, try another workload kind.",
		actionLabel: "Install the Helm chart",
		onAction: inputs.onOpenInstall,
		docs: "kubernetes",
		extra: OtherKinds(h, inputs),
		modal: inputs.modal,
	})

const WorkloadList = <M>(
	h: Html.H<M>,
	inputs: BodyInputs<M>,
	workloads: ReadonlyArray<WorkloadRow>,
	isWaiting: boolean,
) => {
	if (workloads.length === 0 && !hasFilters(inputs.search)) {
		if (inputs.isProbePending) return WorkloadsTableLoading(h)
		return inputs.isClusterReporting ? EmptyKindInWindow(h, inputs) : EmptyKind(h, inputs)
	}
	const scoped = Arr.map(workloads, (workload) => ({
		workload,
		scope: scopeOf(workload, inputs.referenceTime),
	}))
	const count = (target: WorkloadScope) => Arr.filter(scoped, (entry) => entry.scope === target).length
	const saturated = count("saturated")
	const elevated = count("elevated")
	const scope = inputs.search.scope
	const searchText = inputs.search.q ?? ""
	const q = Str.toLowerCase(Str.trim(searchText))
	const filtered = Arr.filter(
		Arr.map(
			Arr.filter(scoped, (entry) => scope === undefined || entry.scope === scope),
			(entry) => entry.workload,
		),
		(workload) => q === "" || Str.includes(q)(Str.toLowerCase(workload.workloadName)),
	)
	return h.div
		.attrs({
			class: cn("space-y-4", refreshingClass(isWaiting)),
			"aria-busy": isWaiting ? "true" : undefined,
		})
		.children(
			FleetBand(h, {
				total: workloads.length,
				noun: Str.toLowerCase(Str.slice(0, -1)(inputs.kindLabel)),
				caption: "share of the fleet by its busiest pod's peak",
				segments: [
					{
						key: "healthy",
						count: Num.ReducerMax.combine(
							Num.subtract(Num.subtract(workloads.length, saturated), elevated),
							0,
						),
						className: TONE_FILL.ok,
					},
					{ key: "elevated", count: elevated, className: TONE_FILL.warn },
					{ key: "saturated", count: saturated, className: TONE_FILL.crit },
				],
				cells: [
					{
						scope: "saturated",
						label: "Saturated",
						hint: "a pod ≥90%",
						value: saturated,
						tone: "crit",
					},
					{
						scope: "elevated",
						label: "Elevated",
						hint: "a pod ≥60%",
						value: elevated,
						tone: "warn",
					},
					{
						scope: "stale",
						label: "Stale collector",
						hint: ">5m",
						value: count("stale"),
						tone: "neutral",
					},
				],
				activeScope: scope,
				onScopeChange: inputs.onScope,
				isWaiting,
			}),
			h.div.class("space-y-3").children(
				SearchToolbar(h, {
					id: "infra-workloads-search",
					value: searchText,
					onInput: inputs.onQuery,
					onClear: inputs.onQuery(""),
					placeholder: "Search workloads…",
					trailing:
						workloads.length >= WORKLOAD_LIST_LIMIT
							? `${formatNumber(filtered.length)} of the ${formatNumber(WORKLOAD_LIST_LIMIT)} least healthy workloads`
							: countLabel(filtered.length, filtered.length, "workload"),
					children: [
						SegmentedSelect(h, {
							size: "xs",
							options: KIND_OPTIONS,
							value: inputs.kind,
							onChange: inputs.onKind,
							ariaLabel: "Workload kind",
						}),
					],
				}),
				(q !== "" || scope !== undefined) && filtered.length === 0
					? FilteredEmpty(h, {
							noun: "workloads",
							className: "py-12",
							icon: Icon(h, "MagnifierIcon", { size: 16 }),
							title: "No workloads match",
							description:
								q !== ""
									? `Nothing named "${searchText}" in this scope.`
									: "Nothing in this scope right now, which is good news.",
							onClear: inputs.onClearSearch,
							clearLabel: q !== "" ? "Clear search" : "Show all workloads",
						})
					: WorkloadsTable(h, sortRowsBy(filtered, inputs.sort, SORT_ACCESSORS), {
							kind: inputs.kind,
							sort: inputs.sort,
							isWaiting,
							referenceTime: inputs.referenceTime,
							nowMs: inputs.nowMs,
							timeZone: inputs.timeZone,
							onSort: inputs.onSort,
							onClearFilters: inputs.onClearFilters,
						}),
			),
		)
}

/** The table, its loading skeleton or its failure card. */
export const WorkloadsArea = <M>(
	h: Html.H<M>,
	inputs: BodyInputs<M>,
	workloads: AsyncResult.AsyncResult<ReadonlyArray<WorkloadRow>, LoadFailure>,
) => {
	const loaded = valueOf(workloads)
	const failure = failureOf(workloads)
	return loaded !== null
		? WorkloadList(h, inputs, loaded, AsyncResult.isSuccess(workloads) && workloads.waiting)
		: failure !== null
			? ErrorState(h, { failure, title: "Couldn't load workloads", onRetry: inputs.onRetry })
			: WorkloadsTableLoading(h)
}

export type RailInputs<M> = Readonly<{
	search: Search
	/** The workload section's title: the kind, singular. */
	label: string
	sections: FilterSectionsModel
	toSectionsMessage: (message: FilterSectionsMessage) => M
	onToggle: (facet: Facet, name: string) => M
	onClear: M
}>

/** The rail over the facets read; a failure quiets itself when the table shows the same one. */
export const WorkloadsRail = <M>(
	h: Html.H<M>,
	inputs: RailInputs<M>,
	facets: AsyncResult.AsyncResult<WorkloadFacets, LoadFailure>,
	mainFailure: LoadFailure | null,
) => {
	const loaded = valueOf(facets)
	const failure = failureOf(facets)
	if (loaded === null)
		return failure !== null
			? FilterSidebarError(h, failure, undefined, mainFailure ?? undefined)
			: FilterSidebarLoading(h, 4)
	const isFiltered = hasFilters(inputs.search)
	if (!isFiltered && Arr.every(Rec.values(loaded), (options) => options.length === 0))
		return FilterSidebarEmpty(h)
	const section = (
		title: string,
		facet: Facet,
		options: keyof WorkloadFacets,
		config: Readonly<{ isSearchable?: boolean; defaultOpen?: boolean }>,
	) =>
		FilterSection(h, {
			title,
			options: loaded[options],
			selected: inputs.search[facet] ?? [],
			isSearchable: config.isSearchable,
			defaultOpen: config.defaultOpen,
			sections: inputs.sections,
			toSectionsMessage: inputs.toSectionsMessage,
			onToggle: (name) => inputs.onToggle(facet, name),
		})
	return FilterSidebarFrame(h, { isWaiting: AsyncResult.isSuccess(facets) && facets.waiting }).children(
		FilterSidebarHeader(h, isFiltered ? { onClear: inputs.onClear } : {}),
		FilterSidebarBody(h, "workloads-filters", [
			section(inputs.label, "workloadNames", "workloads", { isSearchable: true, defaultOpen: true }),
			section("Namespace", "namespaces", "namespaces", {}),
			section("Cluster", "clusters", "clusters", { defaultOpen: false }),
			section("Environment", "environments", "environments", { defaultOpen: false }),
			section("Compute type", "computeTypes", "computeTypes", { defaultOpen: false }),
		]),
	)
}
