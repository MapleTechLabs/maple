// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What every MCP page draws around its body: the time controls, the loading block, the charts gate. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { MCP_CLIENT_KINDS } from "@maple/domain/mcp-clients"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { ToggleGroup } from "@maple/views/kit/ToggleGroup"
import { ServiceDot } from "@maple/views/kit/Values"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { formatClock } from "../../../page/kit/timezone-zones"
import { DetailTitle } from "../../kit/DetailHeader"
import { LinkTabStrip } from "../../kit/LinkTabStrip"
import { McpClientIcon } from "../../kit/McpClient"
import { FacetSelect, ToolToolbar } from "../../kit/ToolToolbar"
import type { TimeWindow } from "../../../data/time-range"
import { PRESET_VALUES } from "../../../page/kit/time-range-picker"
import { TimeControls } from "../../kit/TimeControls"
import { TimeRangePicker, type TimeSearchPatch } from "../../kit/TimeRangePicker"
import { DEFAULT_MCP_PRESET, hrefOfView, type Search, tabSearch } from "./shared"

export type TimeActionsOptions<M> = Readonly<{
	search: Search
	window: TimeWindow | null
	isReloading: boolean
	onReset: M
	onReload: M
	onPicked: (patch: TimeSearchPatch) => M
	onRejected: M
}>

/** The header's right side: the picker, the reset for a custom range, and Reload. */
export const TimeActions = <M>(h: Html.H<M>, options: TimeActionsOptions<M>) =>
	HStack(h, { gap: "2", wrap: true }).children(
		TimeControls(h, {
			search: options.search,
			defaultPreset: DEFAULT_MCP_PRESET,
			window: options.window,
			onReset: options.onReset,
			onReload: options.onReload,
			isReloading: options.isReloading,
			trigger: (label) =>
				TimeRangePicker(h, {
					props: {
						id: "mcp-time-range-picker",
						label,
						selectedPreset:
							options.search.timePreset ??
							(options.search.startTime === undefined ? DEFAULT_MCP_PRESET : undefined),
						presets: PRESET_VALUES,
					},
					onEmit: {
						PickedRange: ({ patch }) => options.onPicked(patch),
						RejectedRange: () => options.onRejected,
					},
				}),
		}),
	)

/** The page while its read or its charts are out. */
export const PageLoading = <M>(h: Html.H<M>) =>
	VStack(h, { gap: "5", className: "p-6" }).children(
		Skeleton(h, { className: "h-8 max-w-2xl" }),
		Skeleton(h, { className: "h-56" }),
		Skeleton(h, { className: "h-80" }),
	)

/** A read's result as the Foldkit hub's `AsyncData` read it: none yet, failed, or its value. */
export const matchRead = <A, B>(
	result: AsyncResult.AsyncResult<A, LoadFailure>,
	cases: Readonly<{ onEmpty: () => B; onFailure: (failure: LoadFailure) => B; onData: (value: A) => B }>,
): B =>
	AsyncResult.matchWithError(result, {
		onInitial: cases.onEmpty,
		onError: cases.onFailure,
		onDefect: (defect) => cases.onFailure(toLoadFailure(defect)),
		onSuccess: ({ value }) => cases.onData(value),
	})

/** The charts are a lazy chunk; until it and the theme land, the page shows its skeleton. */
export const ChartsReady = <M>(
	h: Html.H<M>,
	chartRuntime: AsyncResult.AsyncResult<unknown, LoadFailure>,
	themeColors: AsyncResult.AsyncResult<ThemeColors>,
	body: (theme: ThemeColors) => View.Content<M>,
): View.Content<M> =>
	AsyncResult.isFailure(chartRuntime)
		? matchRead(chartRuntime, {
				onEmpty: () => PageLoading(h),
				onData: () => PageLoading(h),
				onFailure: (failure) =>
					h.div
						.class("p-4")
						.children(ErrorState(h, { failure, title: "Couldn't load the charts" })),
			})
		: AsyncResult.isSuccess(chartRuntime) && AsyncResult.isSuccess(themeColors)
			? body(themeColors.value)
			: PageLoading(h)

export type Segment<M> = View.Content<M> | string

/** `a · b · c`, keeping any timestamp parts as elements. */
export const joinParts = <M>(parts: ReadonlyArray<Segment<M>>): ReadonlyArray<Segment<M>> =>
	Arr.flatMap(parts, (part, index) => (index === 0 ? [part] : [" · ", part]))

/** A wall-clock instant in a page description: the hub's own clock text over the timezone card. */
export const ClockStamp = <M>(h: Html.H<M>, epochMs: number, timeZone: string, nowMs: number) =>
	Timestamp(h, { value: epochMs, timeZone, nowMs, label: formatClock(epochMs, timeZone) })

/** A server page's title: its dot, its name, and the description line. */
export const ServerTitle = <M>(h: Html.H<M>, name: string, description: ReadonlyArray<Segment<M>>) =>
	DetailTitle(h, {
		kind: ["MCP server"],
		leading: ServiceDot(h, { serviceName: name, size: "lg" }),
		title: [name],
		description,
	})

/** A server's two lists: its tools (the overview) and its sessions. */
export const ServerTabs = <M>(
	h: Html.H<M>,
	search: Search,
	service: string,
	current: "Server" | "Sessions",
) => {
	const carried = tabSearch(search)
	const tab = (key: "Server" | "Sessions", label: string) => ({
		key,
		label,
		href: hrefOfView({ _tag: key, service }, carried),
		isCurrent: key === current,
		isRouteActive: key === current,
	})
	return LinkTabStrip(h, "MCP server", [tab("Server", "Tools"), tab("Sessions", "Sessions")])
}

/** A pressed-one toggle in the hub's small mono look: the page keeps its highlighted item. */
export const Segmented = <M>(
	h: Html.H<M>,
	options: Readonly<{
		label: string
		value: string
		highlightedIndex: number
		items: ReadonlyArray<Readonly<{ value: string; label: string }>>
		onClick: (value: string, index: number) => M
		onArrow: (index: number) => M
		className?: string | undefined
	}>,
) =>
	ToggleGroup(h, {
		label: options.label,
		values: [options.value],
		highlightedIndex: options.highlightedIndex,
		onClick: options.onClick,
		onArrow: options.onArrow,
		items: options.items,
		variant: "outline",
		size: "sm",
		className: options.className ?? "p-px",
		itemClassName: "h-5 min-w-0 px-1.5 font-mono text-3xs uppercase sm:h-5 sm:min-w-0 sm:text-3xs",
	})

export type FilterToolbarOptions<M> = Readonly<{
	search: Search
	clients: ReadonlyArray<Readonly<{ name: string; kind: string; calls: number }>>
	isWaiting: boolean
	onPickClient: (value: string | undefined) => M
	onPickKind: (value: string | undefined) => M
	onToggleFailingOnly: M
	nameSearch?:
		| Readonly<{
				inputId: string
				placeholder?: string | undefined
				value: string
				onInput: (value: string) => M
				onClear: M
		  }>
		| undefined
}>

/** The client and kind facets, failing-only and (on the lists) the name search. */
export const FilterToolbar = <M>(h: Html.H<M>, options: FilterToolbarOptions<M>) => {
	const { clients, search } = options
	const clientSelect = FacetSelect(h, {
		id: "mcp-client-select",
		label: "client",
		value: search.client,
		options: Arr.map(clients, (client) => ({ name: client.name, count: client.calls })),
		onPick: options.onPickClient,
		optionIcon: (name) => McpClientIcon(h, name),
	})
	const kindSelect = FacetSelect(h, {
		id: "mcp-kind-select",
		label: "kind",
		value: search.kind,
		// A kind whose clients only connected or listed tools still filters its requests.
		options: Arr.filter(
			Arr.map(MCP_CLIENT_KINDS, (kind) => ({
				name: kind,
				count: Arr.reduce(
					Arr.filter(clients, (client) => client.kind === kind),
					0,
					(sum, client) => sum + client.calls,
				),
			})),
			(option) => Arr.some(clients, (client) => client.kind === option.name),
		),
		onPick: options.onPickKind,
	})
	return ToolToolbar(h, {
		isFailingOnly: search.failing === true,
		onToggleFailingOnly: options.onToggleFailingOnly,
		isWaiting: options.isWaiting,
		selects: [clientSelect, kindSelect],
		nameSearch: options.nameSearch,
	})
}

/** The kind the URL may carry, or none for an unknown value. */
export const kindOf = (value: string | undefined) =>
	Option.getOrUndefined(Arr.findFirst(MCP_CLIENT_KINDS, (kind) => kind === value))

/** A read's value while it answers this page: another page's retained answer reads as loading. */
export const resultFor = <A, E>(
	result: AsyncResult.AsyncResult<A, E>,
	isFor: (value: A) => boolean,
): AsyncResult.AsyncResult<A, E> =>
	AsyncResult.isSuccess(result) && !isFor(result.value) ? AsyncResult.initial(true) : result

/** The read is out again over an answer already on screen. */
export const isRefreshing = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
	result.waiting && AsyncResult.isSuccess(result)
