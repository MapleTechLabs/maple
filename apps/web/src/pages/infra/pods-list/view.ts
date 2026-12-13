// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The pods list's body (Effect UI), as `page/infra/kubernetes/pods/view`: band, toolbar, chips, table. */
import type { View } from "effect/ui"
import { Mount } from "effect/ui"
import { formatNumber } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { TONE_FILL } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { Number as Num, Option, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { countLabel } from "../model/kit/page-parts"
import { summarizePodRestarts } from "../model/kubernetes/pod-restarts"
import { pickTimeSearch } from "../../../kit/view-tabs"
import { OffsetPager, pageRangeLabel } from "../../../kit/InfraCells"
import { FleetBand, FleetBandLoading, SearchToolbar, SetupEmpty } from "../../../kit/InfraListParts"
import type { ReadInstallIngestKey } from "../../../queries/infra"
import type { PodCounts, PodsPage, RestartRow } from "../../../queries/kubernetes"
import { PodTable, PodTableLoading } from "../kit/PodTable"
import { failureOf, valueOf } from "../kit/results"
import { type H, type PodsListMessage, PodsListMessage as Msg } from "./def"
import { hasFilters, PAGE_SIZE, type PodScope, type Search, sortOf } from "./derive"
import { FilterChips } from "./PodsFilters"
import { TrackPodPeekClicks } from "./peek-clicks"

const SCOPE_LABEL = new Map<PodScope, string>([
	["saturated", "at or above 90% of a limit"],
	["elevated", "at or above 60% of a limit"],
	["unbounded", "running with no limits set"],
	["ended", "no longer running"],
])

/** The fleet band over the summary counts; nothing when they failed. */
export const SummaryBand = (
	h: H,
	summary: AsyncResult.AsyncResult<PodCounts, LoadFailure>,
	search: Search,
) => {
	const counts = valueOf(summary)
	if (counts === null) return failureOf(summary) === null ? FleetBandLoading(h, 4) : null
	return FleetBand(h, {
		total: counts.livePods,
		noun: "live pod",
		caption: "share of the live fleet by peak utilization",
		segments: [
			{
				key: "healthy",
				count: Num.ReducerMax.combine(
					Num.subtract(Num.subtract(counts.livePods, counts.saturatedPods), counts.elevatedPods),
					0,
				),
				className: TONE_FILL.ok,
			},
			{ key: "elevated", count: counts.elevatedPods, className: TONE_FILL.warn },
			{ key: "saturated", count: counts.saturatedPods, className: TONE_FILL.crit },
		],
		cells: [
			{
				scope: "saturated",
				label: "Saturated",
				hint: "≥90%",
				value: counts.saturatedPods,
				tone: "crit",
			},
			{ scope: "elevated", label: "Elevated", hint: "≥60%", value: counts.elevatedPods, tone: "warn" },
			{
				scope: "unbounded",
				label: "No limits set",
				hint: "unbounded",
				value: counts.unboundedPods,
				tone: "warn",
			},
			{ scope: "ended", label: "Ended", hint: "not running", value: counts.endedPods, tone: "neutral" },
		],
		activeScope: search.scope,
		onScopeChange: (scope) => Msg.ChangedScope({ scope }),
		isWaiting: AsyncResult.isSuccess(summary) && summary.waiting,
	})
}

const NothingRunning = (h: H, endedPods: number) =>
	Empty(h, "py-16").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "FolderIcon", { size: 16 })),
			EmptyTitle(h).children("Nothing running right now"),
			EmptyDescription(h).children(
				`Every pod that reported in this window has since ended. Open the Ended scope to see the ${formatNumber(endedPods)} that ran.`,
			),
		),
		Button(h, { variant: "outline", size: "sm" }, ["Show ended pods"]).on(
			"click",
			Msg.ClickedShowEnded(),
		),
	)

export type BodyState = Readonly<{
	search: Search
	pageIndex: number
	endedPods: number
	restarts: AsyncResult.AsyncResult<ReadonlyArray<RestartRow>, LoadFailure>
	referenceTime: string
	nowMs: number
	timeZone: string
	/** The setup state's install modal. */
	modal: View.Content<PodsListMessage, ReadInstallIngestKey>
}>

const ListArea = (h: H, state: BodyState, page: PodsPage, isWaiting: boolean) => {
	const searchText = state.search.q ?? ""
	const scope = state.search.scope
	const offset = Num.multiply(state.pageIndex, PAGE_SIZE)
	const hasAnyNarrowing =
		hasFilters(state.search) || Str.trim(searchText) !== "" || scope !== undefined || offset > 0
	const pods = page.data
	if (pods.length === 0 && !hasAnyNarrowing && state.endedPods === 0)
		return SetupEmpty(h, {
			icon: Icon(h, "FolderIcon", { size: 16 }),
			title: "No pods reporting yet",
			description:
				"Install the Maple Kubernetes Helm chart so the kubelet stats receiver can start collecting per-pod CPU and memory metrics.",
			actionLabel: "Install the Helm chart",
			onAction: Msg.ClickedOpenInstall(),
			docs: "kubernetes",
			modal: state.modal,
		})
	if (pods.length === 0 && !hasAnyNarrowing) return NothingRunning(h, state.endedPods)
	const { sortBy, sortDir } = sortOf(state.search)
	return h.div
		.attrs({
			class: cn("space-y-3", refreshingClass(isWaiting)),
			"aria-busy": isWaiting ? "true" : undefined,
		})
		.onMount(TrackPodPeekClicks().pipe(Mount.map((key) => Msg.ClickedPeekRow({ key }))))
		.children(
			SearchToolbar(h, {
				id: "infra-pods-search",
				value: searchText,
				onInput: (value) => Msg.ChangedQuery({ value }),
				onClear: Msg.ChangedQuery({ value: "" }),
				placeholder: "Search all pods…",
				trailing:
					offset > 0
						? pageRangeLabel(offset, pods.length, page.totalCount, "pods")
						: countLabel(pods.length, page.totalCount, "pod"),
			}),
			FilterChips(h, state.search, (param) => Msg.RemovedFilterChip({ param })),
			pods.length === 0
				? FilteredEmpty(h, {
						noun: "pods",
						className: "py-12",
						icon: Icon(h, "MagnifierIcon", { size: 16 }),
						description:
							scope === undefined
								? "Try a different name, or clear the filters to see the whole fleet."
								: `Nothing is ${SCOPE_LABEL.get(scope) ?? ""} in this window, which is good news.`,
						onClear: Msg.ClickedClearFilters(),
						clearLabel: "Clear all filters",
					})
				: PodTable(h, pods, {
						sortBy,
						sortDir,
						onSort: (key) => Msg.ClickedSort({ key }),
						onClearFilters: Msg.ClickedClearFilters(),
						activeKey: state.search.peek,
						canPeek: true,
						timeSearch: pickTimeSearch(state.search),
						isWaiting,
						referenceTime: state.referenceTime,
						nowMs: state.nowMs,
						timeZone: state.timeZone,
						restarts: Option.map(
							Option.fromNullishOr(valueOf(state.restarts)),
							summarizePodRestarts,
						),
					}),
			OffsetPager(h, {
				offset,
				shown: pods.length,
				total: page.totalCount,
				pageSize: PAGE_SIZE,
				noun: "pods",
				onPage: (direction) => Msg.ClickedPage({ direction }),
			}),
		)
}

/** The table, its loading skeleton or its failure card. */
export const PodsArea = (h: H, state: BodyState, pods: AsyncResult.AsyncResult<PodsPage, LoadFailure>) => {
	const page = valueOf(pods)
	const failure = failureOf(pods)
	return page !== null
		? ListArea(h, state, page, AsyncResult.isSuccess(pods) && pods.waiting)
		: failure !== null
			? ErrorState(h, { failure, title: "Couldn't load pods", onRetry: Msg.ClickedRetryPods() })
			: PodTableLoading(h)
}
