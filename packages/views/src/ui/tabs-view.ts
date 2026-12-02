import { cn } from "@maple/ui/lib/utils"
import {
	tabsIndicatorDefaultStyles,
	tabsIndicatorStyles,
	tabsIndicatorUnderlineStyles,
	tabsListDefaultStyles,
	tabsListStyles,
	tabsListUnderlineStyles,
	tabsListVerticalStyles,
	tabsPanelStyles,
	tabsStyles,
	tabsTabStyles,
} from "./tabs.styles"
import { Option, Schema, Array as Arr } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineView } from "foldkit/submodel"
import { type IndicatorRect, MeasureTabIndicator, Message, type Model, panelId, TabKey, tabId } from "./tabs"
import { tooltipTrigger } from "./tooltip-host"

// The tab strip and its panels, with roving focus. Data attributes, roles and ids match Base UI's Tabs.

export type TabsVariant = "default" | "underline"

export interface TabsViewInputs {
	readonly variant?: TabsVariant
	/** One label per `model.values` entry. */
	readonly labels: ReadonlyArray<string>
	/** A tab's children when it has more than its label (an icon before it). */
	readonly tabContent?: (value: string, label: string) => ReadonlyArray<Html | string>
	readonly className?: string
	/** Classes on the tab list. */
	readonly listClassName?: string
	readonly panelClassName?: string
	/** Extra panel classes for one value (`<TabsContent className>` differing per tab). */
	readonly panelClassNameFor?: (value: string) => string | undefined
	/** The list inside a wrapper (`<div className="border-b"><TabsList /></div>`). */
	readonly wrapList?: (list: Html) => Html
	/** Classes on every tab. */
	readonly tabClassName?: string
	/** The tab list's accessible name. */
	readonly ariaLabel?: string
	/** Panel content for a value; values without one render no panel (Base UI unmounts it). */
	readonly panel: (value: string) => ReadonlyArray<Html | string> | undefined
	/** Which values have a panel, without building them (a panel holding a Submodel renders once). */
	readonly hasPanel?: (value: string) => boolean
	/**
	 * Why the viewer may not pick a value's tab, or `undefined` when they may: a locked tab stays
	 * focusable but does not select, and shows the reason as its tooltip. The selected tab never locks.
	 */
	readonly lockedReason?: (value: string) => string | undefined
}

type H = HtmlBuilder<Message>

const stateAttributes = (h: H, model: Model) => [
	h.DataAttribute("activation-direction", model.activationDirection),
	h.DataAttribute("orientation", "horizontal"),
]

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

const isTabKey = Schema.is(TabKey)

const toTabKey = (key: string): Option.Option<Message> =>
	isTabKey(key) ? Option.some(Message.PressedTabKey({ key })) : Option.none()

const tab = (
	h: H,
	model: Model,
	index: number,
	label: string,
	hasPanel: boolean,
	className: string | undefined,
	content: TabsViewInputs["tabContent"],
	lockedReason: string | undefined,
): Html => {
	const value = model.values[index]
	const isActive = value === model.selected
	const isHighlighted = index === model.highlightedIndex
	const isLocked = lockedReason !== undefined
	return h.button(
		[
			...(isActive && hasPanel ? [h.AriaControls(panelId(model))] : []),
			h.AriaDisabled(isLocked),
			h.AriaSelected(isActive),
			h.Attribute("class", cn(tabsTabStyles, className)),
			...stateAttributes(h, model),
			...(isActive ? [h.DataAttribute("active", "")] : []),
			...(isHighlighted ? [h.DataAttribute("composite-item-active", "")] : []),
			h.DataAttribute("slot", "tabs-tab"),
			h.Id(tabId(model, index)),
			h.Role("tab"),
			h.Attribute("tabindex", isHighlighted ? "0" : "-1"),
			h.Type("button"),
			...(isLocked ? tooltipTrigger(h, lockedReason) : [h.OnClick(Message.ClickedTab({ index }))]),
			h.OnKeyDownPreventDefault(toTabKey),
		],
		content === undefined || value === undefined ? [label] : content(value, label),
	)
}

const indicator = (h: H, model: Model, variant: TabsVariant): Html =>
	h.span([
		h.Class(
			cn(
				tabsIndicatorStyles,
				variant === "underline" ? tabsIndicatorUnderlineStyles : tabsIndicatorDefaultStyles,
			),
		),
		...stateAttributes(h, model),
		h.DataAttribute("slot", "tab-indicator"),
		h.Role("presentation"),
		...Option.match(model.maybeIndicator, {
			onNone: () => [h.Hidden(true)],
			onSome: (rect) => [h.Attribute("style", indicatorStyle(rect))],
		}),
	])

const tabList = (h: H, model: Model, inputs: TabsViewInputs, panelValues: ReadonlyArray<string>): Html => {
	const variant = inputs.variant ?? "default"
	return h.div(
		[
			...(inputs.ariaLabel === undefined ? [] : [h.AriaLabel(inputs.ariaLabel)]),
			h.Class(
				cn(
					tabsListStyles,
					tabsListVerticalStyles,
					variant === "default" ? tabsListDefaultStyles : tabsListUnderlineStyles,
					inputs.listClassName,
				),
			),
			...stateAttributes(h, model),
			h.DataAttribute("slot", "tabs-list"),
			h.Role("tablist"),
			h.OnMount(MeasureTabIndicator()),
		],
		[
			...Arr.map(model.values, (value, index) =>
				tab(
					h,
					model,
					index,
					inputs.labels[index] ?? value,
					panelValues.includes(value),
					inputs.tabClassName,
					inputs.tabContent,
					value === model.selected ? undefined : inputs.lockedReason?.(value),
				),
			),
			indicator(h, model, variant),
		],
	)
}

const tabPanel = (
	h: H,
	model: Model,
	inputs: TabsViewInputs,
	index: number,
	children: ReadonlyArray<Html | string>,
): Html =>
	h.div(
		[
			h.AriaLabelledBy(tabId(model, model.values.indexOf(model.selected))),
			h.Class(cn(tabsPanelStyles, inputs.panelClassName, inputs.panelClassNameFor?.(model.selected))),
			...stateAttributes(h, model),
			h.DataAttribute("index", String(index)),
			h.DataAttribute("slot", "tabs-content"),
			h.Id(panelId(model)),
			h.Role("tabpanel"),
			h.Attribute("tabindex", "0"),
		],
		children,
	)

export const view = /* @__PURE__ */ defineView<Model, Message, TabsViewInputs>((model, inputs, h) => {
	// Each panel is built once: a panel holding a Submodel may only render it once per pass.
	const content = inputs.panel(model.selected)
	const hasPanel =
		inputs.hasPanel ??
		((value: string) =>
			value === model.selected ? content !== undefined : inputs.panel(value) !== undefined)
	const panelValues = Arr.filter(model.values, hasPanel)
	return h.div(
		[
			h.Class(cn(tabsStyles, inputs.className)),
			...stateAttributes(h, model),
			h.DataAttribute("slot", "tabs"),
		],
		[
			(inputs.wrapList ?? ((list: Html) => list))(tabList(h, model, inputs, panelValues)),
			...(content === undefined
				? []
				: [tabPanel(h, model, inputs, panelValues.indexOf(model.selected), content)]),
		],
	)
})
