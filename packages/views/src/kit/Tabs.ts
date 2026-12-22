import { Component, Mount, UiSchema, type View } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Effect, Option, Queue, Schema, Stream } from "effect"
import {
	ActivationDirection,
	IndicatorRect,
	isSameRect,
	nextTabIndex,
	TabKey,
	watchIndicator,
} from "./tabs.helpers"
import {
	tabsIndicatorDefaultStyles,
	tabsIndicatorStyles,
	tabsIndicatorUnderlineStyles,
	tabsListDefaultStyles,
	tabsListHorizontalStyles,
	tabsListStyles,
	tabsListUnderlineStyles,
	tabsListVerticalStyles,
	tabsPanelStyles,
	tabsStyles,
	tabsTabDefaultStyles,
	tabsTabStyles,
} from "./tabs.styles"
import { Badge } from "./Display"
import { tooltipTrigger } from "./TooltipTrigger"

// Base UI Tabs (Effect UI), manual activation, as `../ui/tabs` + `../ui/tabs-view`.
// `Tabs` is headless: it owns the focused tab, the activation direction and the measured
// indicator; the parent owns `selected` and hears `Selected`. `TabsView` draws Base UI's markup.

export { type IndicatorRect, TabKey } from "./tabs.helpers"

export const TabsProps = Schema.Struct({
	/** The id seed, so element ids follow Base UI's format (`base-ui-_r_<n>_`). */
	idBase: Schema.Finite,
	orientation: Schema.optional(Schema.Literals(["horizontal", "vertical"])),
	values: Schema.Array(Schema.String),
	selected: Schema.String,
})
export type TabsProps = typeof TabsProps.Type

export const TabsModel = Schema.Struct({
	/** The tab holding the tab stop after a click or key; `null` follows the selection. */
	highlighted: Schema.NullOr(Schema.String),
	activationDirection: ActivationDirection,
	indicator: Schema.NullOr(IndicatorRect),
})
export type TabsModel = typeof TabsModel.Type

export const TabsMessage = UiSchema.TaggedEnum({
	ClickedTab: { index: Schema.Finite },
	PressedTabKey: { key: TabKey },
	MeasuredIndicator: { rect: IndicatorRect },
})
export type TabsMessage = typeof TabsMessage.Type

/** What a click on another tab asks the parent for. */
export const TabsEvents = UiSchema.TaggedEnum({ Selected: { value: Schema.String } })

export const tabId = (props: TabsProps, index: number): string =>
	`base-ui-_r_${Num.sum(props.idBase, index)}_`
export const panelId = (props: TabsProps): string =>
	`base-ui-_r_${Num.sum(props.idBase, props.values.length)}_`

const TabRef = Html.ref("Tabs.tab", "button")

/** On the tab list: the indicator rect on mount, on resize and when the selection moves. */
export const MeasureTabIndicator = Mount.makeStream("MeasureTabIndicator", {}, (list: HTMLElement) =>
	Stream.callback<IndicatorRect>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => watchIndicator(list, (rect) => Queue.offerUnsafe(queue, rect))),
			(cleanup) => Effect.sync(cleanup),
		),
	),
)

const indexOf = (values: ReadonlyArray<string>, value: string | null): number =>
	value === null
		? -1
		: Option.getOrElse(
				Arr.findFirstIndex(values, (v) => v === value),
				() => -1,
			)

const highlightedIndex = (model: TabsModel, props: TabsProps): number => {
	const highlighted = indexOf(props.values, model.highlighted)
	return highlighted >= 0 ? highlighted : Num.ReducerMax.combine(0, indexOf(props.values, props.selected))
}

const isTabKey = Schema.is(TabKey)

const silent = () => Component.noop

const indicatorStyle = (rect: IndicatorRect): string =>
	Arr.join(
		[
			`--active-tab-left: ${rect.left}px;`,
			`--active-tab-right: ${rect.right}px;`,
			`--active-tab-top: ${rect.top}px;`,
			`--active-tab-bottom: ${rect.bottom}px;`,
			`--active-tab-width: ${rect.width}px;`,
			`--active-tab-height: ${rect.height}px;`,
		],
		" ",
	)

export const Tabs = Html.component({
	name: "Tabs",
	props: TabsProps,
	model: TabsModel,
	message: TabsMessage,
	events: TabsEvents,
}).make({
	init: () => ({ highlighted: null, activationDirection: "none", indicator: null }),
	update: {
		ClickedTab: ($, { index }) => {
			const value = $.props.values[index]
			if (value === undefined) return $.model
			if (value === $.props.selected) return $.evolve({ highlighted: value })
			const previous = indexOf($.props.values, $.props.selected)
			return $.evolve({
				highlighted: value,
				activationDirection:
					$.props.orientation === "vertical"
						? index > previous
							? "down"
							: "up"
						: index > previous
							? "right"
							: "left",
			}).emit(TabsEvents.Selected({ value }))
		},
		PressedTabKey: ($, { key }) => {
			const next = nextTabIndex(highlightedIndex($.model, $.props), $.props.values.length, key)
			const value = $.props.values[next]
			return value === undefined
				? $.model
				: $.evolve({ highlighted: value }).run(HtmlCommand.focus(TabRef.at(next), silent))
		},
		MeasuredIndicator: ($, { rect }) =>
			$.model.indicator !== null && isSameRect($.model.indicator, rect)
				? $.model
				: $.evolve({ indicator: rect }),
	},
	parts: (p, model) => {
		const selectedIndex = indexOf(p.props.values, p.props.selected)
		const highlighted = highlightedIndex(model, p.props)
		const orientation = p.props.orientation ?? "horizontal"
		const state = {
			"data-activation-direction": model.activationDirection,
			"data-orientation": orientation,
		}
		return {
			state,
			list: p.part("div", (b) =>
				b
					.attrs({ ...state, role: "tablist", "aria-orientation": orientation })
					.onMount(
						MeasureTabIndicator().pipe(
							Mount.map((rect) => TabsMessage.MeasuredIndicator({ rect })),
						),
					),
			),
			/** One tab; a locked tab stays focusable but has no click. */
			tab: p.part("button", (b, index: number, hasPanel: boolean, isLocked: boolean) => {
				const isActive = index === selectedIndex
				const isHighlighted = index === highlighted
				const tab = b
					.ref(TabRef.at(index))
					.attrs({
						...state,
						"aria-controls": isActive && hasPanel ? panelId(p.props) : undefined,
						"aria-disabled": isLocked ? "true" : "false",
						"aria-selected": isActive ? "true" : "false",
						"data-active": isActive ? "" : undefined,
						"data-composite-item-active": isHighlighted ? "" : undefined,
						id: tabId(p.props, index),
						role: "tab",
						tabindex: isHighlighted ? "0" : "-1",
						type: "button",
					})
					.on(
						"keydown",
						({ key }) => {
							if (!isTabKey(key)) return undefined
							if (
								orientation === "vertical"
									? key === "ArrowLeft" || key === "ArrowRight"
									: key === "ArrowUp" || key === "ArrowDown"
							)
								return undefined
							return TabsMessage.PressedTabKey({ key })
						},
						{
							preventDefault: true,
						},
					)
				return isLocked ? tab : tab.on("click", TabsMessage.ClickedTab({ index }))
			}),
			indicator: p.part("span", (b) =>
				b.attrs({
					...state,
					role: "presentation",
					hidden: model.indicator === null ? "" : undefined,
					style: model.indicator === null ? undefined : indicatorStyle(model.indicator),
				}),
			),
			panel: p.part("div", (b, index: number) =>
				b.attrs({
					...state,
					"aria-labelledby": tabId(p.props, selectedIndex),
					"data-index": String(index),
					id: panelId(p.props),
					role: "tabpanel",
					tabindex: "0",
				}),
			),
		}
	},
})

export type TabsVariant = "default" | "underline"

type Children<M, R = never> = ReadonlyArray<View.Content<M, R> | string>

/** How `TabsView` draws the strip and the panel; its functions run in the parent's view. `R`: what a panel's child components need. */
export type TabsLook<M, R = never> = Readonly<{
	variant?: TabsVariant | undefined
	size?: "sm" | "default" | "lg" | undefined
	/** A formatted result count. Leave it out while counts are loading. */
	count?: ((value: string) => string | undefined) | undefined
	/** One label per value. */
	labels: ReadonlyArray<string>
	/** A tab's children when it has more than its label (an icon before it). */
	tabContent?: ((value: string, label: string) => Children<M>) | undefined
	className?: string | undefined
	listClassName?: string | undefined
	panelClassName?: string | undefined
	panelClassNameFor?: ((value: string) => string | undefined) | undefined
	/** The list inside a wrapper (`<div className="border-b"><TabsList /></div>`). */
	wrapList?: ((list: View.Content<M>) => View.Content<M>) | undefined
	tabClassName?: string | undefined
	/** The tab list's accessible name. */
	ariaLabel?: string | undefined
	/** Panel content for a value; a value without one renders no panel. */
	panel: (value: string) => Children<M, R> | undefined
	/** False when the panel's own content holds the tab stop (a listbox), so the panel takes none. */
	isPanelTabStop?: ((value: string) => boolean) | undefined
	/** Which values have a panel, without building them. */
	hasPanel?: ((value: string) => boolean) | undefined
	/** Why the viewer may not pick a value's tab; the selected tab never locks. */
	lockedReason?: ((value: string) => string | undefined) | undefined
}>

export type TabsParts = Parameters<NonNullable<Parameters<typeof Tabs>[1]["view"]>>[0]

/** The markup from the parts: the strip, its indicator and the selected value's panel. */
export const TabsMarkup = <M, R = never>(
	h: Html.H<M>,
	tabs: TabsParts,
	props: TabsProps,
	look: TabsLook<M, R>,
) => {
	const variant = look.variant ?? "default"
	const content = look.panel(props.selected)
	const hasPanel = (value: string) =>
		look.hasPanel?.(value) ??
		(value === props.selected ? content !== undefined : look.panel(value) !== undefined)
	const selectedHasPanel = Arr.contains(props.values, props.selected) && hasPanel(props.selected)
	/** The panel's `data-index` counts only the panels before it, so no later panel is built. */
	const panelIndex = selectedHasPanel
		? Arr.filter(
				Arr.takeWhile(props.values, (value) => value !== props.selected),
				hasPanel,
			).length
		: -1
	const list = tabs
		.list(h.div)
		.attrs({
			"aria-label": look.ariaLabel,
			class: cn(
				tabsListStyles,
				props.orientation === "vertical" ? tabsListVerticalStyles : tabsListHorizontalStyles,
				look.wrapList === undefined && "shrink-0",
				variant === "default" ? tabsListDefaultStyles : tabsListUnderlineStyles,
				look.listClassName,
			),
			"data-slot": "tabs-list",
		})
		.children(
			Arr.map(props.values, (value, index) => {
				const label = look.labels[index] ?? value
				const reason = value === props.selected ? undefined : look.lockedReason?.(value)
				const count = look.count?.(value)
				const tab = tabs
					.tab(h.button, index, value === props.selected && selectedHasPanel, reason !== undefined)
					.attrs({
						class: cn(
							tabsTabStyles,
							look.size === "sm" && "h-8 sm:h-7 text-sm sm:text-xs",
							variant === "default" && tabsTabDefaultStyles,
							look.size === "lg" && "h-11 sm:h-10 pointer-coarse:h-11 px-3 sm:text-sm",
							look.tabClassName,
						),
						"data-slot": "tabs-tab",
					})
					.children(
						look.tabContent === undefined ? [label] : look.tabContent(value, label),
						count !== undefined &&
							Badge(h, {
								size: "dense",
								pill: true,
								variant: "muted",
								className: cn(
									"tabular-nums",
									value === props.selected
										? "bg-primary-a2 text-primary"
										: "bg-foreground/5 text-muted-foreground",
								),
							}).children(count),
					)
				return reason === undefined ? tab : tab.attrs(tooltipTrigger(reason))
			}),
			tabs.indicator(h.span).attrs({
				class: cn(
					tabsIndicatorStyles,
					variant === "underline" ? tabsIndicatorUnderlineStyles : tabsIndicatorDefaultStyles,
				),
				"data-slot": "tab-indicator",
			}),
		)
	return h.div
		.attrs({ class: cn(tabsStyles, look.className), ...tabs.state, "data-slot": "tabs" })
		.children(
			look.wrapList === undefined ? list : look.wrapList(list),
			content !== undefined &&
				tabs
					.panel(h.div, panelIndex)
					.attrs({
						class: cn(
							tabsPanelStyles,
							look.panelClassName,
							look.panelClassNameFor?.(props.selected),
						),
						"data-slot": "tabs-content",
						tabindex: look.isPanelTabStop?.(props.selected) === false ? "-1" : "0",
					})
					.children(content),
		)
}

export type TabsViewOptions<M, R = never> = TabsProps &
	TabsLook<M, R> &
	Readonly<{
		/** Names this Tabs among its parent's: two on one page each need their own. */
		key?: string | undefined
		/** The parent's message for a click on another tab. */
		onSelect: (value: string) => M
	}>

/** The Tabs with Base UI's markup: `TabsView(h, { idBase, values, selected, labels, panel, onSelect })`. */
export const TabsView = <M, R = never>(h: Html.H<M>, options: TabsViewOptions<M, R>) => {
	const props = {
		idBase: options.idBase,
		orientation: options.orientation,
		values: options.values,
		selected: options.selected,
	}
	const onEmit = { Selected: ({ value }: Readonly<{ value: string }>) => options.onSelect(value) }
	const view = (tabs: TabsParts) => TabsMarkup(h, tabs, props, options)
	return options.key === undefined
		? Tabs(h, { props, onEmit, view })
		: Tabs(h, { key: options.key, props, onEmit, view })
}
