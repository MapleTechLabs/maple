/** The nodes list's body and filter rail (Effect UI), as `page/infra/kubernetes/nodes/view`. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { TONE_FILL, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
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
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { Array as Arr, Record as Rec, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { deriveHostStatus, type HostStatus } from "../kit/format"
import { countLabel } from "../model/kit/page-parts"
import { statusLabel } from "../../../kit/severity-tokens"
import { type SortAccessors, type SortState, sortRowsBy } from "../../../kit/table-sort"
import type { InfraKubernetesNodesSearch } from "../../../route/search"
import { FleetBand, SearchToolbar, SetupEmpty } from "../../../kit/InfraListParts"
import type { TimeSearch } from "../../../kit/view-tabs"
import type { ReadInstallIngestKey } from "../../../queries/infra"
import { NODE_LIST_LIMIT, type NodeFacets, type NodeRow } from "../../../queries/kubernetes"
import { failureOf, valueOf } from "../kit/results"
import { type NodeSortKey, NodesTable, NodesTableLoading } from "./NodesTable"

export type Search = typeof InfraKubernetesNodesSearch.Type

export const NodeStatus = Schema.Literals(["active", "idle", "ended"])
export const Facet = Schema.Literals(["nodeNames", "clusters", "environments"])
export type Facet = typeof Facet.Type

export const filtersOf = (search: Search) => ({
	nodeNames: search.nodeNames,
	clusters: search.clusters,
	environments: search.environments,
})

export const hasFilters = (search: Search): boolean =>
	Arr.some(Rec.values(filtersOf(search)), (values) => (values?.length ?? 0) > 0)

const STATUS_CELLS: ReadonlyArray<Readonly<{ status: HostStatus; hint: string; tone: Tone }>> = [
	{ status: "active", hint: "reporting", tone: "info" },
	{ status: "idle", hint: "quiet >1m", tone: "warn" },
	{ status: "ended", hint: "silent >5m", tone: "neutral" },
]

const STATUS_SEGMENT = new Map<HostStatus, string>([
	["active", TONE_FILL.info],
	["idle", TONE_FILL.warn],
	["ended", "bg-foreground-faint"],
])

const NODE_SORT_ACCESSORS: SortAccessors<NodeRow> = new Map<string, (row: NodeRow) => string | number>([
	["nodeName", (row) => row.nodeName],
	["cpuUtilization", (row) => row.cpuUtilization],
	["memoryUtilization", (row) => row.memoryUtilization],
	["uptime", (row) => row.uptime],
	["lastSeen", (row) => row.lastSeen],
])

export type BodyInputs<M> = Readonly<{
	search: Search
	sort: SortState
	referenceTime: string
	nowMs: number
	timeZone: string
	timeSearch: TimeSearch
	/** The setup state's install modal. */
	modal: View.Content<M, ReadInstallIngestKey>
	onOpenInstall: M
	onStatus: (status: HostStatus | undefined) => M
	onQuery: (value: string) => M
	onClearSearch: M
	onClearFilters: M
	onSort: (key: NodeSortKey) => M
	onRetry: M
}>

const NodeList = <M>(
	h: Html.H<M>,
	inputs: BodyInputs<M>,
	nodes: ReadonlyArray<NodeRow>,
	isWaiting: boolean,
) => {
	if (nodes.length === 0 && !hasFilters(inputs.search))
		return SetupEmpty(h, {
			icon: Icon(h, "ServerIcon", { size: 16 }),
			title: "No nodes reporting yet",
			description:
				"Install the Maple Kubernetes Helm chart so the kubelet stats receiver can start collecting per-node metrics.",
			actionLabel: "Install the Helm chart",
			onAction: inputs.onOpenInstall,
			docs: "kubernetes",
			modal: inputs.modal,
		})
	const statusOf = (node: NodeRow) => deriveHostStatus(node.lastSeen, inputs.referenceTime)
	const searchText = inputs.search.q ?? ""
	const q = Str.toLowerCase(Str.trim(searchText))
	const scope = inputs.search.status
	const named =
		q === "" ? nodes : Arr.filter(nodes, (node) => Str.includes(q)(Str.toLowerCase(node.nodeName)))
	const filtered = scope === undefined ? named : Arr.filter(named, (node) => statusOf(node) === scope)
	const countOf = (status: HostStatus) => Arr.filter(nodes, (node) => statusOf(node) === status).length
	return h.div
		.attrs({
			class: cn("space-y-4", refreshingClass(isWaiting)),
			"aria-busy": isWaiting ? "true" : undefined,
		})
		.children(
			FleetBand(h, {
				total: nodes.length,
				noun: "node",
				caption: "share of the fleet by collector freshness",
				segments: Arr.map(STATUS_CELLS, ({ status }) => ({
					key: Str.toLowerCase(statusLabel(status)),
					count: countOf(status),
					className: STATUS_SEGMENT.get(status) ?? "",
				})),
				cells: Arr.map(STATUS_CELLS, ({ status, hint, tone }) => ({
					scope: status,
					label: statusLabel(status),
					hint,
					value: countOf(status),
					tone,
				})),
				activeScope: scope,
				onScopeChange: inputs.onStatus,
				isWaiting,
			}),
			h.div.class("space-y-3").children(
				SearchToolbar(h, {
					id: "infra-nodes-search",
					value: searchText,
					onInput: inputs.onQuery,
					onClear: inputs.onQuery(""),
					placeholder: "Search nodes…",
					trailing:
						nodes.length >= NODE_LIST_LIMIT
							? `${formatNumber(filtered.length)} of the ${formatNumber(NODE_LIST_LIMIT)} most recently seen nodes`
							: countLabel(filtered.length, filtered.length, "node"),
				}),
				(q !== "" || scope !== undefined) && filtered.length === 0
					? FilteredEmpty(h, {
							noun: "nodes",
							className: "py-12",
							icon: Icon(h, "MagnifierIcon", { size: 16 }),
							title: "No nodes match",
							description:
								q !== ""
									? `Nothing named "${searchText}" in this scope.`
									: scope === "ended"
										? "No nodes have ended in this window."
										: `No nodes are ${scope ?? "in this scope"} in this window.`,
							onClear: inputs.onClearSearch,
							clearLabel: q !== "" ? "Clear search" : "Show all nodes",
						})
					: NodesTable(h, sortRowsBy(filtered, inputs.sort, NODE_SORT_ACCESSORS), {
							sort: inputs.sort,
							isWaiting,
							referenceTime: inputs.referenceTime,
							nowMs: inputs.nowMs,
							timeZone: inputs.timeZone,
							timeSearch: inputs.timeSearch,
							onSort: inputs.onSort,
							onClearFilters: inputs.onClearFilters,
						}),
			),
		)
}

/** The table, its loading skeleton or its failure card. */
export const NodesArea = <M>(
	h: Html.H<M>,
	inputs: BodyInputs<M>,
	nodes: AsyncResult.AsyncResult<ReadonlyArray<NodeRow>, LoadFailure>,
) => {
	const loaded = valueOf(nodes)
	const failure = failureOf(nodes)
	return loaded !== null
		? NodeList(h, inputs, loaded, AsyncResult.isSuccess(nodes) && nodes.waiting)
		: failure !== null
			? ErrorState(h, { failure, title: "Couldn't load nodes", onRetry: inputs.onRetry })
			: NodesTableLoading(h)
}

const SECTIONS: ReadonlyArray<
	Readonly<{ title: string; facet: Facet; options: keyof NodeFacets; isSearchable: boolean }>
> = [
	{ title: "Node", facet: "nodeNames", options: "nodes", isSearchable: true },
	{ title: "Cluster", facet: "clusters", options: "clusters", isSearchable: false },
	{ title: "Environment", facet: "environments", options: "environments", isSearchable: false },
]

export type RailInputs<M> = Readonly<{
	search: Search
	sections: FilterSectionsModel
	toSectionsMessage: (message: FilterSectionsMessage) => M
	onToggle: (facet: Facet, name: string) => M
	onClear: M
}>

/** The rail over the facets read; a failure quiets itself when the table shows the same one. */
export const NodesRail = <M>(
	h: Html.H<M>,
	inputs: RailInputs<M>,
	facets: AsyncResult.AsyncResult<NodeFacets, LoadFailure>,
	mainFailure: LoadFailure | null,
) => {
	const loaded = valueOf(facets)
	const failure = failureOf(facets)
	if (loaded === null)
		return failure !== null
			? FilterSidebarError(h, failure, undefined, mainFailure ?? undefined)
			: FilterSidebarLoading(h, 3)
	const isFiltered = hasFilters(inputs.search)
	if (!isFiltered && Arr.every(Rec.values(loaded), (options) => options.length === 0))
		return FilterSidebarEmpty(h)
	return FilterSidebarFrame(h, { isWaiting: AsyncResult.isSuccess(facets) && facets.waiting }).children(
		FilterSidebarHeader(h, isFiltered ? { onClear: inputs.onClear } : {}),
		FilterSidebarBody(
			h,
			"nodes-filters",
			Arr.map(SECTIONS, (section) =>
				FilterSection(h, {
					title: section.title,
					options: loaded[section.options],
					selected: inputs.search[section.facet] ?? [],
					isSearchable: section.isSearchable,
					sections: inputs.sections,
					toSectionsMessage: inputs.toSectionsMessage,
					onToggle: (name) => inputs.onToggle(section.facet, name),
				}),
			),
		),
	)
}
