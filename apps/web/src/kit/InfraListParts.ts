/**
 * An infra list page's parts (Effect UI), as `page/infra/kit/fleet-band`, `page-parts` and
 * `page/kit/view-tabs`: the fleet band with its scope cells, the search toolbar, the setup empty
 * state and the sibling-view tabs.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatNumber, pluralize } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { SegmentedBar } from "@maple/views/kit/Meter"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { Skeleton, SkeletonMeter } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import { AppRoute, hrefOf } from "../route"
import type { DocsPage } from "./docs"
import { type HostsView, type KubernetesView, pickTimeSearch, type TimeSearch } from "./view-tabs"
import { borderedBoxClass } from "@maple/views/kit/bordered-box.helpers"
import { LinkTabStrip } from "./LinkTabStrip"
import { ListToolbar, ToolbarCount } from "./ListToolbar"
import { PageDocsLink } from "./SignalEmptyState"
import { StatRailItem } from "./StatRail"

export type FleetBandSegment = Readonly<{ key: string; count: number; className: string }>

export type FleetBandCell<S extends string> = Readonly<{
	scope: S
	label: string
	hint: string
	value: number
	tone: Tone
}>

export type FleetBandOptions<S extends string, M> = Readonly<{
	total: number
	noun: string
	caption: string
	segments: ReadonlyArray<FleetBandSegment>
	cells: ReadonlyArray<FleetBandCell<S>>
	activeScope: S | undefined
	/** The press: the scope, or `undefined` to leave an active one. */
	onScopeChange: (scope: S | undefined) => M
	isWaiting?: boolean | undefined
}>

const capitalize = (text: string): string => `${Str.toUpperCase(Str.slice(0, 1)(text))}${Str.slice(1)(text)}`

const BAND = cn("@container/band", borderedBoxClass({ overflow: "hidden" }))
const LEAD = "w-full px-4 py-3 @2xl/band:w-48 @2xl/band:shrink-0 @3xl/band:w-72"
// Beside the lead once the band has room; until then a grid of two under it, each cell ruled off.
const CELLS =
	"grid grid-cols-2 border-t @2xl/band:flex @2xl/band:flex-1 @2xl/band:border-t-0 @2xl/band:[&>*]:border-l @2xl/band:[&>*]:px-3 @3xl/band:[&>*]:px-4 @max-2xl/band:[&>*:nth-child(even)]:border-l @max-2xl/band:[&>*:nth-child(n+3)]:border-t @max-2xl/band:[&>*:last-child:nth-child(odd)]:col-span-2"

const bandBody = <M>(h: Html.H<M>, lead: View.Content<M>, cells: ReadonlyArray<View.Content<M>>) =>
	h.div
		.class("flex flex-col bg-background @2xl/band:flex-row @2xl/band:items-stretch")
		.children(lead, h.div.class(CELLS).children(cells))

/** The fleet as one segmented bar, then a cell per scope that filters the list below. */
export const FleetBand = <S extends string, M>(h: Html.H<M>, options: FleetBandOptions<S, M>) => {
	const isWaiting = options.isWaiting === true
	const drawn = Arr.filter(options.segments, (segment) => segment.count > 0)
	return h.div
		.attrs({
			class: cn(BAND, refreshingClass(isWaiting)),
			"aria-busy": isWaiting ? "true" : undefined,
		})
		.children(
			bandBody(
				h,
				VStack(h, { gap: "2", justify: "center", className: LEAD }).children(
					// The same anatomy as the cells beside it: label, value, then the bar and its caption.
					Typography(h, { size: "2xs", tone: "muted", weight: "medium", truncate: true }).children(
						capitalize(pluralize(2, options.noun)),
						" in scope",
					),
					StatFigure(h, { value: formatNumber(options.total), size: "sm", className: "-mt-1" }),
					options.total > 0
						? SegmentedBar(h, {
								className: "w-full gap-px bg-transparent",
								total: options.total,
								minVisible: 2,
								label: Arr.join(
									Arr.map(options.segments, (segment) => `${segment.count} ${segment.key}`),
									", ",
								),
								segments: Arr.map(drawn, (segment) => ({
									key: segment.key,
									value: segment.count,
									className: segment.className,
								})),
							})
						: h.div.class("h-1.5 w-full rounded-full bg-muted"),
					Typography(h, { size: "3xs", tone: "muted" }).children(options.caption),
				),
				Arr.map(options.cells, (cell) => {
					const isActive = options.activeScope === cell.scope
					return StatRailItem(h, {
						size: "sm",
						eyebrow: cell.label,
						value: String(cell.value),
						subline: cell.hint,
						tone: cell.tone,
						valueClassName: cell.value === 0 ? "text-muted-foreground" : undefined,
						onSelect: options.onScopeChange(isActive ? undefined : cell.scope),
						isSelected: isActive,
						isDisabled: cell.value === 0 && !isActive,
						className: "flex flex-1 flex-col justify-center",
					})
				}),
			),
		)
}

export const FleetBandLoading = <M>(h: Html.H<M>, cells: number) =>
	h.div.class(BAND).children(
		bandBody(
			h,
			VStack(h, { gap: "2", justify: "center", className: LEAD }).children(
				Skeleton(h, { className: "h-3 w-24" }),
				Skeleton(h, { className: "h-5 w-10" }),
				SkeletonMeter(h),
				Skeleton(h, { className: "h-2.5 w-40" }),
			),
			Arr.makeBy(cells, () =>
				VStack(h, {
					gap: "1.5",
					justify: "center",
					grow: true,
					className: "px-4 py-3",
				}).children(
					Skeleton(h, { className: "h-3 w-20" }),
					Skeleton(h, { className: "h-5 w-10" }),
					Skeleton(h, { className: "h-2.5 w-32" }),
				),
			),
		),
	)

export type SearchToolbarOptions<M> = Readonly<{
	id: string
	value: string
	placeholder: string
	onInput: (value: string) => M
	onClear: M
	/** Controls beside the search: a kind pivot, a sort menu. */
	children?: ReadonlyArray<View.Content<M>> | undefined
	trailing?: string | undefined
	className?: string | undefined
}>

/** A small search input (w-64) on the shared list toolbar. */
export const SearchToolbar = <M>(h: Html.H<M>, options: SearchToolbarOptions<M>) =>
	ListToolbar(h, {
		// Parents space their sections; the list toolbar's own bottom padding would double it.
		className: cn("pb-0", options.className),
		leading: HStack(h, { gap: "2", wrap: true }).children(
			SearchInput(h, {
				id: options.id,
				size: "sm",
				className: "w-64",
				placeholder: options.placeholder,
				value: options.value,
				onInput: options.onInput,
				onClear: options.onClear,
				shortcutFocus: "search",
			}),
			...(options.children ?? []),
		),
		trailing:
			options.trailing === undefined || options.trailing === ""
				? []
				: [ToolbarCount(h).children(options.trailing)],
	})

/** Nothing reporting yet; the button opens the page's install modal. */
export const SetupEmpty = <M, R = never>(
	h: Html.H<M>,
	options: Readonly<{
		icon: View.Content<M>
		title: string
		description: string
		actionLabel: string
		onAction: M
		docs: DocsPage
		extra?: ReadonlyArray<View.Content<M>> | undefined
		/** The empty state's own install modal, when the page has none of its own. */
		modal?: View.Content<M, R> | undefined
	}>,
) =>
	Empty(h, "py-16").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(options.icon),
			EmptyTitle(h).children(options.title),
			EmptyDescription(h).children(options.description),
		),
		EmptyActions(h).children(
			Button(h, { size: "sm" }, [Icon(h, "PlusIcon"), options.actionLabel]).on(
				"click",
				options.onAction,
			),
			PageDocsLink(h, options.docs),
			...(options.extra ?? []),
		),
		options.modal,
	)

/** The tabs between sibling views; only the window travels between them. */
export const ViewTabStrip = <M>(
	h: Html.H<M>,
	label: string,
	tabs: ReadonlyArray<Readonly<{ id: string; title: string; href: string }>>,
	activeId: string,
) =>
	LinkTabStrip(
		h,
		label,
		Arr.map(tabs, (tab) => ({
			key: tab.id,
			href: tab.href,
			label: tab.title,
			isCurrent: tab.id === activeId,
			isRouteActive: tab.id === activeId,
		})),
	)

export const HostsViewTabs = <M>(h: Html.H<M>, view: HostsView, search: TimeSearch) => {
	const window = pickTimeSearch(search)
	return ViewTabStrip(
		h,
		"Hosts views",
		[
			{ id: "hosts", title: "Hosts", href: hrefOf(AppRoute.InfraHosts({ search: window })) },
			{
				id: "containers",
				title: "Containers",
				href: hrefOf(AppRoute.InfraContainers({ search: window })),
			},
		],
		view,
	)
}

/** The Kubernetes section's views, in tab order, each carrying the window. */
export const KubernetesViewTabs = <M>(h: Html.H<M>, view: KubernetesView, search: TimeSearch) => {
	const window = pickTimeSearch(search)
	return ViewTabStrip(
		h,
		"Kubernetes views",
		[
			{ id: "pods", title: "Pods", href: hrefOf(AppRoute.InfraKubernetesPods({ search: window })) },
			{
				id: "workloads",
				title: "Workloads",
				href: hrefOf(AppRoute.InfraKubernetesWorkloads({ search: window })),
			},
			{ id: "nodes", title: "Nodes", href: hrefOf(AppRoute.InfraKubernetesNodes({ search: window })) },
			{
				id: "services",
				title: "Services",
				href: hrefOf(AppRoute.InfraKubernetesServices({ search: window })),
			},
		],
		view,
	)
}
