import { refreshingClass } from "@maple/ui/lib/refreshing"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { isEmptyError, type WidgetDataState } from "../model/kit/data-state"
import { NARROW_RANGE_LABEL } from "../model/kit/widget-data"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import * as Chart from "@maple/views/charts/chart"
import { currentLegendFocus } from "@maple/views/charts/timeseries-legend"
import { Number as Num, Array as Arr, Option } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Card, CardAction, CardHeader, CardPanel } from "@maple/views/kit/Card"
import { ChartEmpty } from "@maple/views/kit/ChartState"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { InfoHint } from "@maple/views/kit/InfoHint"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Swatch } from "@maple/views/kit/Swatch"
import { Typography } from "@maple/views/kit/Typography"

/** The grid's hidden rearranging instructions, which every grip describes itself by. */
export const GRID_INSTRUCTIONS_ID = "dashboard-grid-instructions"

export type ShellOptions<M> = Readonly<{
	widgetId: string
	/** The drag grip (edit mode); the grid watches presses on it. */
	hasGrip: boolean
	title: string
	/** Optional description shown behind an info hint beside the title. */
	description?: string | undefined
	/** Background refresh in flight while keeping prior data visible. */
	isRefreshing?: boolean | undefined
	isEdit: boolean
	/** The actions menu (trigger and portal), or `null` when the tile offers none. */
	menu: View.Content<M> | null
	/** The menu is open: the action stays visible though the pointer left the card. */
	isMenuOpen: boolean
	contentClassName: string | undefined
	footer?: string | undefined
	/** The series a chart with a hidden legend hoists into the header. */
	legendItems?: ReadonlyArray<LegendItem> | undefined
	/** Interactive legend state for hoisted header chips (hover isolates, click pins). */
	legendInteractive?:
		| Readonly<{
				visible: ReadonlyArray<LegendItem>
				focusedKey: Option.Option<string>
				pinnedKey: Option.Option<string>
				onMessage: (message: Chart.Message) => M
		  }>
		| undefined
	/** Compact latest-reading badge beside the title on wide enough chart tiles. */
	headerReadout?: string | undefined
	/** The tile follows its own window, not the board's. */
	timeRangeLabel?: string | undefined
	/** What the answer warned about (PromQL hints), behind a warning icon in the header. */
	warnings?: ReadonlyArray<string> | undefined
}>

export type LegendItem = Readonly<{ key: string; label: string; color: string; dashed?: boolean }>

const MAX_HEADER_ITEMS = 5

const isOptionKey = (maybeKey: Option.Option<string>, key: string): boolean =>
	Option.isSome(maybeKey) && maybeKey.value === key

/** Resolve the header and plot together. A removed chip may never send blur or pointerleave. */
export const headerLegendState = (items: ReadonlyArray<LegendItem>, model: Chart.Model) => {
	// Keep the pin reachable, then keep a focused button mounted after it is unpinned.
	const labels = Arr.map(items, (item) => item.label)
	const retained = Option.firstSomeOf([
		Option.filter(model.highlightedKey, (key) => labels.includes(key)),
		Option.filter(model.focusedLegend, (key) => labels.includes(key)),
		model.activeGroup,
	])
	const overflowItem = Option.flatMap(retained, (label) =>
		Arr.findFirst(items, (item, index) => index >= MAX_HEADER_ITEMS && item.label === label),
	)
	const visible = Option.match(overflowItem, {
		onNone: () => items.slice(0, MAX_HEADER_ITEMS),
		onSome: (item) => [...items.slice(0, Num.decrement(MAX_HEADER_ITEMS)), item],
	})
	const hasChip = (label: string) =>
		visible.length >= 2 && Arr.some(visible, (item) => item.label === label)
	const chart = {
		...model,
		activeGroup: Option.filter(model.activeGroup, hasChip),
		focusedLegend: Option.filter(model.focusedLegend, hasChip),
	}
	return { chart, visible, focusedKey: currentLegendFocus(chart, labels) }
}

/** The header legend: circular-dot chips (interactive when wired to chart state), then "+N" on overflow. */
const headerLegend = <M>(
	h: Html.H<M>,
	items: ReadonlyArray<LegendItem>,
	interactive: ShellOptions<M>["legendInteractive"],
) => {
	const visible = interactive?.visible ?? items.slice(0, MAX_HEADER_ITEMS)
	const focusedKey = interactive?.focusedKey ?? Option.none()
	const overflow = Num.subtract(items.length, visible.length)
	return h.div
		.class(
			"ml-auto hidden min-w-0 flex-1 items-center justify-end gap-x-2.5 overflow-hidden @min-[380px]/widget:flex",
		)
		.children(
			Arr.map(visible, (item) => {
				if (interactive === undefined) {
					return HStack(h, {
						gap: "1.5",
						align: "center",
						shrink: true,
						as: "span",
						className: "shrink text-3xs text-muted-foreground",
					}).children(
						Swatch(h, {
							color: item.color,
							dashed: item.dashed,
							round: true,
							className: "size-1.5",
						}),
						Typography(h, { truncate: true }).children(item.label),
					)
				}
				const isPinned = isOptionKey(interactive.pinnedKey, item.label)
				const isFocused = isOptionKey(focusedKey, item.label)
				const isMuted = Option.isSome(focusedKey) && !isFocused
				return Pressable(h, {
					className: cn(
						"inline-flex min-w-0 max-w-full shrink cursor-pointer items-center gap-1.5 rounded-sm px-1 py-0.5 text-3xs text-muted-foreground hover:text-foreground active:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring select-none",
						isFocused && "text-foreground",
						isPinned && "bg-foreground/[0.06] text-foreground",
						isMuted && "opacity-40",
					),
				})
					.key(item.label)
					.attrs({
						title: item.label,
						"aria-pressed": isPinned ? "true" : "false",
					})
					.on("click", interactive.onMessage(Chart.Message.ClickedLegendItem({ key: item.label })))
					.on(
						"pointerenter",
						interactive.onMessage(
							Chart.Message.ChangedActiveGroup({ maybeGroup: Option.some(item.label) }),
						),
					)
					.on(
						"pointerleave",
						interactive.onMessage(
							Chart.Message.ChangedActiveGroup({ maybeGroup: Option.none() }),
						),
					)
					.on(
						"focus",
						interactive.onMessage(
							Chart.Message.ChangedLegendFocus({ maybeKey: Option.some(item.label) }),
						),
					)
					.on(
						"blur",
						interactive.onMessage(Chart.Message.ChangedLegendFocus({ maybeKey: Option.none() })),
					)
					.children(
						Swatch(h, {
							color: item.color,
							dashed: item.dashed,
							round: true,
							className: "size-1.5",
						}),
						Typography(h, { truncate: true }).children(item.label),
					)
			}),
			overflow > 0
				? [
						Typography(h, { size: "3xs", tone: "muted", className: "shrink-0" })
							.attr(
								"title",
								Arr.join(
									Arr.map(items, (i) => i.label),
									", ",
								),
							)
							.children(`+${overflow}`),
					]
				: [],
		)
}

const timeRangeChip = <M>(h: Html.H<M>, label: string) =>
	Badge(h, { variant: "muted", size: "xs", className: "px-1.5" })
		.attr("title", `This widget uses its own time range (${label}) instead of the dashboard's`)
		.children(Icon(h, "ClockIcon", { size: 10 }), label)

/** The grip a tile is dragged by (edit mode); the press starts the grid gesture. */
const grip = <M>(h: Html.H<M>, title: string) =>
	Pressable(h, {
		label: `Move ${title}`,
		className:
			"widget-drag-handle cursor-grab touch-none rounded-sm text-muted-foreground outline-none group-[.is-layout-locked]/canvas:hidden hover:text-foreground active:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing",
	})
		.attrs({ "data-grid-label": title, "aria-describedby": GRID_INSTRUCTIONS_ID })
		.children(Icon(h, "GripDotsIcon", { size: 14 }))

export const widgetShell = <M>(
	h: Html.H<M>,
	options: ShellOptions<M>,
	children: ReadonlyArray<View.Content<M>>,
) =>
	Card(h, "group/card @container/widget h-full flex flex-col").children(
		CardHeader(h, "px-3 py-2.5").children(
			HStack(h, { gap: "2", shrink: true }).children(
				options.isEdit && options.hasGrip ? [grip(h, options.title)] : [],
				Eyebrow(h, { variant: "label", as: "div", className: "min-w-0 truncate" }, [
					options.title,
				]).attr("title", options.title),
				options.description === undefined || options.description === ""
					? []
					: [InfoHint(h, options.description)],
				options.headerReadout === undefined
					? []
					: [
							Badge(h, {
								variant: "muted",
								size: "xs",
								className:
									"hidden shrink-0 px-1.5 tabular-nums @min-[280px]/widget:inline-flex",
							}).children(options.headerReadout),
						],
				options.timeRangeLabel === undefined ? [] : [timeRangeChip(h, options.timeRangeLabel)],
				options.warnings === undefined || options.warnings.length === 0
					? []
					: [InfoHint(h, Arr.join(options.warnings, "\n"), { variant: "warning" })],
				options.legendItems !== undefined && options.legendItems.length >= 2
					? [headerLegend(h, options.legendItems, options.legendInteractive)]
					: [],
			),
			options.menu === null
				? []
				: [
						CardAction(
							h,
							cn(
								!options.isEdit &&
									"opacity-0 focus-within:opacity-100 group-hover/card:opacity-100 pointer-coarse:opacity-100",
								!options.isEdit && options.isMenuOpen && "opacity-100",
							),
						).children(options.menu),
					],
		),
		CardPanel(
			h,
			cn(
				"overflow-hidden",
				options.contentClassName ?? "flex-1 min-h-0 px-3 pb-2.5",
				refreshingClass(options.isRefreshing === true),
			),
		).children(children),
		options.footer === undefined
			? []
			: [h.div.class("shrink-0 px-3 pb-2.5 text-2xs text-muted-foreground").children(options.footer)],
	)

/** The query ran and returned nothing; `hints` say why when the backend knows (PromQL names). */
export const widgetEmptyState = <M>(h: Html.H<M>, hints: ReadonlyArray<string> = []) =>
	ChartEmpty(
		h,
		{
			hint:
				hints.length === 0
					? "Widen the time range or check the query's filters."
					: Arr.join(hints, " "),
		},
		["No data in this window"],
	)

const mutedError = <M>(
	h: Html.H<M>,
	state: Extract<WidgetDataState, { _tag: "Error" }>,
	configure: M | null,
	narrowRange: M | null,
) =>
	VStack(h, { gap: "1.5", align: "center", justify: "center", className: "h-full px-3" }).children(
		Typography(h, { size: "xs", tone: "muted", weight: "medium" }).children(
			state.title ?? (state.kind === "range" ? "Range too wide" : "Not configured"),
		),
		state.message === null
			? []
			: [
					h.span
						.class("text-3xs text-foreground-subtle max-w-full text-center line-clamp-3")
						.children(state.message),
				],
		state.kind === "range" && narrowRange !== null
			? [
					Button(h, { variant: "outline", size: "2xs", className: "mt-1 gap-1" }, [
						Icon(h, "ClockIcon"),
						NARROW_RANGE_LABEL,
					]).on("click", narrowRange),
				]
			: [],
		state.kind === "config" && configure !== null
			? [
					Button(h, { variant: "outline", size: "2xs", className: "mt-1 gap-1" }, [
						Icon(h, "PencilIcon"),
						"Edit",
					]).on("click", configure),
				]
			: [],
	)

/** The red block, "Try again" and the "Details" popover. */
const failedState = <M>(
	h: Html.H<M>,
	state: Extract<WidgetDataState, { _tag: "Error" }>,
	options: Pick<FrameOptions<M>, "errorDetails" | "retry">,
) =>
	VStack(h, { gap: "1.5", align: "center", justify: "center", className: "h-full px-3" }).children(
		h.span
			.class(cn(typographyClass({ size: "xs", weight: "medium" }), TONE_TEXT.crit))
			.children(state.title ?? "Couldn't load this widget"),
		state.message === null
			? []
			: [
					h.span
						.class(
							cn(
								"text-3xs opacity-70 max-w-full text-center line-clamp-2 break-words",
								TONE_TEXT.crit,
							),
						)
						.attr("title", state.message)
						.children(state.message),
				],
		// One row, so a short tile still fits both.
		HStack(h, { gap: "1", className: "mt-1" }).children(
			options.retry === undefined || options.retry === null
				? []
				: [Button(h, { variant: "outline", size: "2xs" }, ["Try again"]).on("click", options.retry)],
			state.message === null ||
				state.message === "" ||
				options.errorDetails === undefined ||
				options.errorDetails === null
				? []
				: [options.errorDetails(state.message)],
		),
	)

/** The chart code failed to load: canvas charts cannot draw until the page reloads. */
export const chartRuntimeFailedState = <M>(h: Html.H<M>, reloadPage: M | null) =>
	VStack(h, { gap: "1.5", align: "center", justify: "center", className: "h-full px-3" }).children(
		h.span
			.class(cn(typographyClass({ size: "xs", weight: "medium" }), TONE_TEXT.crit))
			.children("Couldn't load charts"),
		reloadPage === null
			? []
			: [
					Button(h, { variant: "outline", size: "2xs", className: "mt-1" }, ["Reload page"]).on(
						"click",
						reloadPage,
					),
				],
	)

export type FrameOptions<M> = ShellOptions<M> &
	Readonly<{
		state: WidgetDataState
		loadingSkeleton: View.Content<M>
		configure: M | null
		narrowRange?: M | null | undefined
		/** Reads a failed tile again, on surfaces that can. */
		retry?: M | null | undefined
		errorDetails?: ((message: string) => View.Content<M>) | null | undefined
	}>

/** Loading, the three error shapes, or the tile's own content. */
export const widgetFrame = <M>(
	h: Html.H<M>,
	options: FrameOptions<M>,
	content: () => ReadonlyArray<View.Content<M>>,
) => {
	const state = options.state
	const body: ReadonlyArray<View.Content<M>> =
		state._tag === "Loading"
			? [options.loadingSkeleton]
			: state._tag === "Error"
				? isEmptyError(state)
					? [widgetEmptyState(h, state.warnings)]
					: state.kind === "range" || state.kind === "config"
						? [mutedError(h, state, options.configure, options.narrowRange ?? null)]
						: [failedState(h, state, options)]
				: content()
	return widgetShell(
		h,
		{
			...options,
			footer: state._tag === "Ready" ? options.footer : undefined,
			warnings: state._tag === "Ready" ? state.warnings : undefined,
		},
		body,
	)
}
