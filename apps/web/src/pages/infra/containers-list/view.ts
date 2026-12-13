// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The containers list's body (Effect UI), as `page/infra/containers/list/view`: band, toolbar, table. */
import type { View } from "effect/ui"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { TONE_FILL } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { Number as Num, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { countLabel } from "../model/kit/page-parts"
import { OffsetPager, pageRangeLabel } from "../../../kit/InfraCells"
import {
	FLEET_BAND_BOXED,
	FleetBand,
	FleetBandLoading,
	SearchToolbar,
	SetupEmpty,
} from "../../../kit/InfraListParts"
import type { ContainerCounts, ContainersPage, ReadInstallIngestKey } from "../../../queries/infra"
import { failureOf, valueOf } from "../kit/results"
import { type ContainersListMessage, ContainersListMessage as Msg, type H } from "./def"
import { type ContainerScope, hasFilters, PAGE_SIZE, type Search, sortOf } from "./derive"
import { ContainersTable, ContainersTableLoading } from "./ContainersTable"

const SCOPE_LABEL = new Map<ContainerScope, string>([
	["saturated", "at or above 90% of CPU or its memory limit"],
	["elevated", "at or above 60% of CPU or its memory limit"],
	["stale", "whose agent has gone quiet"],
])

export type BodyState = Readonly<{
	search: Search
	pageIndex: number
	referenceTime: string
	nowMs: number
	timeZone: string
	/** The setup state's install modal. */
	modal: View.Content<ContainersListMessage, ReadInstallIngestKey>
}>

/** The fleet band over the summary counts; nothing when they failed. */
export const SummaryBand = (
	h: H,
	summary: AsyncResult.AsyncResult<ContainerCounts, LoadFailure>,
	search: Search,
) => {
	const counts = valueOf(summary)
	if (counts === null) return failureOf(summary) === null ? FleetBandLoading(h, 3, FLEET_BAND_BOXED) : null
	const healthy = Num.ReducerMax.combine(
		Num.subtract(
			Num.subtract(counts.totalContainers, counts.saturatedContainers),
			counts.elevatedContainers,
		),
		0,
	)
	return FleetBand(h, {
		total: counts.totalContainers,
		noun: "container",
		caption: "share of the fleet by peak utilization",
		segments: [
			{ key: "healthy", count: healthy, className: TONE_FILL.ok },
			{ key: "elevated", count: counts.elevatedContainers, className: TONE_FILL.warn },
			{ key: "saturated", count: counts.saturatedContainers, className: TONE_FILL.crit },
		],
		cells: [
			{
				scope: "saturated",
				label: "Saturated",
				hint: "≥90%",
				value: counts.saturatedContainers,
				tone: "crit",
			},
			{
				scope: "elevated",
				label: "Elevated",
				hint: "≥60%",
				value: counts.elevatedContainers,
				tone: "warn",
			},
			{
				scope: "stale",
				label: "Stale agent",
				hint: ">5m",
				value: counts.staleContainers,
				tone: "neutral",
			},
		],
		activeScope: search.scope,
		onScopeChange: (scope) => Msg.ChangedScope({ scope }),
		isWaiting: AsyncResult.isSuccess(summary) && summary.waiting,
		className: FLEET_BAND_BOXED,
	})
}

const TableArea = (h: H, state: BodyState, page: ContainersPage, isWaiting: boolean) => {
	const searchText = state.search.q ?? ""
	const scope = state.search.scope
	const offset = Num.multiply(state.pageIndex, PAGE_SIZE)
	const hasAnyNarrowing =
		hasFilters(state.search) || Str.trim(searchText) !== "" || scope !== undefined || offset > 0
	const containers = page.data
	if (containers.length === 0 && !hasAnyNarrowing)
		return SetupEmpty(h, {
			icon: Icon(h, "DockerIcon", { size: 16 }),
			title: "No containers reporting yet",
			description:
				"Run the Maple Docker agent next to your containers to collect per-container CPU, memory, network, and block I/O. On Kubernetes, the Helm chart collects container metrics too.",
			actionLabel: "Install the Docker agent",
			onAction: Msg.ClickedOpenInstall(),
			docs: "docker",
			modal: state.modal,
		})
	const { sortBy, sortDir } = sortOf(state.search)
	return h.div
		.attrs({
			class: cn("space-y-4", refreshingClass(isWaiting)),
			"aria-busy": isWaiting ? "true" : undefined,
		})
		.children(
			SearchToolbar(h, {
				id: "infra-containers-search",
				value: searchText,
				onInput: (value) => Msg.ChangedQuery({ value }),
				onClear: Msg.ChangedQuery({ value: "" }),
				placeholder: "Search all containers…",
				trailing:
					offset > 0
						? pageRangeLabel(offset, containers.length, page.totalCount, "containers")
						: countLabel(containers.length, page.totalCount, "container"),
			}),
			containers.length === 0
				? FilteredEmpty(h, {
						noun: "containers",
						icon: Icon(h, "MagnifierIcon", { size: 16 }),
						description:
							scope === undefined
								? "Try a different name, or clear the filters to see the whole fleet."
								: `Nothing is ${SCOPE_LABEL.get(scope) ?? ""} in this window, which is good news.`,
						onClear: Msg.ClickedClearFilters(),
						clearLabel: "Clear all filters",
						className: "py-12",
					})
				: ContainersTable(h, containers, {
						sortBy,
						sortDir,
						isWaiting,
						referenceTime: state.referenceTime,
						nowMs: state.nowMs,
						timeZone: state.timeZone,
						onSort: (key) => Msg.ClickedSort({ key }),
						onClearFilters: Msg.ClickedClearFilters(),
					}),
			OffsetPager(h, {
				offset,
				shown: containers.length,
				total: page.totalCount,
				pageSize: PAGE_SIZE,
				noun: "containers",
				onPage: (direction) => Msg.ClickedPage({ direction }),
			}),
		)
}

/** The table, its loading skeleton or its failure card. */
export const ContainersArea = (
	h: H,
	state: BodyState,
	containers: AsyncResult.AsyncResult<ContainersPage, LoadFailure>,
) => {
	const page = valueOf(containers)
	const failure = failureOf(containers)
	return page !== null
		? TableArea(h, state, page, AsyncResult.isSuccess(containers) && containers.waiting)
		: failure !== null
			? ErrorState(h, {
					failure,
					title: "Couldn't load containers",
					onRetry: Msg.ClickedRetryContainers(),
				})
			: ContainersTableLoading(h)
}
