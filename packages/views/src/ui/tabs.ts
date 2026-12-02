import { Effect, Option, Queue, Schema, Stream } from "effect"
import { Command, Mount, type Update } from "foldkit"
import * as Dom from "foldkit/dom"
import { defineMessageUnion } from "@maple/views/data/tagged-union"

// Base UI Tabs, horizontal, manual activation: arrow keys and Home/End move the focused tab
// (Base UI's highlight), click/Enter/Space select it. The indicator rect is measured like Base
// UI's `TabsIndicator` and written as CSS variables.

export const ActivationDirection = Schema.Literals(["none", "left", "right"])
type ActivationDirection = typeof ActivationDirection.Type

export const IndicatorRect = Schema.Struct({
	left: Schema.Number,
	right: Schema.Number,
	top: Schema.Number,
	bottom: Schema.Number,
	width: Schema.Number,
	height: Schema.Number,
})
export type IndicatorRect = typeof IndicatorRect.Type

export const Model = Schema.Struct({
	/** The id seed of this Tabs, so element ids follow Base UI's format (`base-ui-_r_<n>_`). */
	idBase: Schema.Number,
	values: Schema.Array(Schema.String),
	selected: Schema.String,
	highlightedIndex: Schema.Number,
	activationDirection: ActivationDirection,
	maybeIndicator: Schema.Option(IndicatorRect),
})
export type Model = typeof Model.Type

export const init = (config: {
	readonly idBase: number
	readonly values: ReadonlyArray<string>
	readonly selected: string
}): Model => ({
	idBase: config.idBase,
	values: config.values,
	selected: config.selected,
	highlightedIndex: Math.max(0, config.values.indexOf(config.selected)),
	activationDirection: "none",
	maybeIndicator: Option.none(),
})

export const tabId = (model: Model, index: number): string => `base-ui-_r_${model.idBase + index}_`
export const panelId = (model: Model): string => `base-ui-_r_${model.idBase + model.values.length}_`

export const TabKey = Schema.Literals(["ArrowLeft", "ArrowRight", "Home", "End"])
export type TabKey = typeof TabKey.Type

export const Message = /* @__PURE__ */ defineMessageUnion({
	ClickedTab: { index: Schema.Number },
	PressedTabKey: { key: TabKey },
	MeasuredIndicator: { rect: IndicatorRect },
	CompletedFocusTab: {},
})
export type Message = typeof Message.Type

export const FocusTab = /* @__PURE__ */ Command.define("FocusTab", {
	args: { id: Schema.String },
	messages: [Message.CompletedFocusTab],
	execute: ({ id }) =>
		Dom.focus(`[id="${id}"]`).pipe(Effect.ignore, Effect.as(Message.CompletedFocusTab())),
})

type UpdateReturn = Update.Return<Model, Message>

const wrap = (index: number, count: number): number => ((index % count) + count) % count

/** The tab a key moves the highlight to, wrapping at the ends. */
export const nextTabIndex = (highlightedIndex: number, count: number, key: TabKey): number => {
	switch (key) {
		case "ArrowLeft":
			return wrap(highlightedIndex - 1, count)
		case "ArrowRight":
			return wrap(highlightedIndex + 1, count)
		case "Home":
			return 0
		case "End":
			return count - 1
	}
}

const nextHighlight = (model: Model, key: TabKey): number =>
	nextTabIndex(model.highlightedIndex, model.values.length, key)

export const isSameRect = (a: IndicatorRect, b: IndicatorRect): boolean =>
	a.left === b.left &&
	a.right === b.right &&
	a.top === b.top &&
	a.bottom === b.bottom &&
	a.width === b.width &&
	a.height === b.height

export const update = (model: Model, message: Message): UpdateReturn =>
	Message.match<UpdateReturn>(message, {
		ClickedTab: ({ index }) => {
			const value = model.values[index]
			if (value === undefined) return { model }
			const previous = model.values.indexOf(model.selected)
			if (value === model.selected) return { model: { ...model, highlightedIndex: index } }
			return {
				model: {
					...model,
					selected: value,
					highlightedIndex: index,
					activationDirection: index > previous ? "right" : "left",
				},
			}
		},
		PressedTabKey: ({ key }) => {
			const highlightedIndex = nextHighlight(model, key)
			return {
				model: { ...model, highlightedIndex },
				commands: [FocusTab({ id: tabId(model, highlightedIndex) })],
			}
		},
		MeasuredIndicator: ({ rect }) =>
			Option.exists(model.maybeIndicator, (current) => isSameRect(current, rect))
				? { model }
				: { model: { ...model, maybeIndicator: Option.some(rect) } },
		CompletedFocusTab: () => ({ model }),
	})

/** Base UI's `getCssDimensions`: the computed size unless it disagrees with the offset size. */
const cssDimensions = (element: HTMLElement): { width: number; height: number } => {
	const css = getComputedStyle(element)
	const parsedWidth = Number.parseFloat(css.width)
	const parsedHeight = Number.parseFloat(css.height)
	const width = Number.isNaN(parsedWidth) ? 0 : parsedWidth
	const height = Number.isNaN(parsedHeight) ? 0 : parsedHeight
	const fallback = Math.round(width) !== element.offsetWidth || Math.round(height) !== element.offsetHeight
	return fallback ? { width: element.offsetWidth, height: element.offsetHeight } : { width, height }
}

/** `TabsIndicator`'s rect for the selected tab of `list` (tabs are untransformed list children). */
const measureIndicator = (list: HTMLElement): IndicatorRect | undefined => {
	const tab = list.querySelector<HTMLElement>(':scope > [role="tab"][aria-selected="true"]')
	if (tab === null) return undefined
	const { width, height } = cssDimensions(tab)
	const tabRect = tab.getBoundingClientRect()
	const listRect = list.getBoundingClientRect()
	const listSize = cssDimensions(list)
	const scaleX = listSize.width > 0 ? listRect.width / listSize.width : 1
	const scaleY = listSize.height > 0 ? listRect.height / listSize.height : 1
	const rectLeft = (tabRect.left - listRect.left) / scaleX + list.scrollLeft - list.clientLeft
	const rectTop = (tabRect.top - listRect.top) / scaleY + list.scrollTop - list.clientTop
	const isNear = Math.abs(rectLeft - tab.offsetLeft) <= 2 && Math.abs(rectTop - tab.offsetTop) <= 2
	const left = isNear ? rectLeft : tab.offsetLeft
	const top = isNear ? rectTop : tab.offsetTop
	return {
		left,
		top,
		width,
		height,
		right: list.scrollWidth - left - width,
		bottom: list.scrollHeight - top - height,
	}
}

type MeasuredIndicator = typeof Message.MeasuredIndicator.Type

/** Calls `onRect` now, on resize and when the selection moves; returns the cleanup. */
export const watchIndicator = (list: HTMLElement, onRect: (rect: IndicatorRect) => void): (() => void) => {
	const emit = () => {
		const rect = measureIndicator(list)
		if (rect !== undefined) onRect(rect)
	}
	const resizes = new ResizeObserver(emit)
	resizes.observe(list)
	list.querySelectorAll(':scope > [role="tab"]').forEach((tab) => resizes.observe(tab))
	const selection = new MutationObserver(emit)
	selection.observe(list, {
		subtree: true,
		attributes: true,
		attributeFilter: ["aria-selected", "style", "hidden"],
	})
	emit()
	return () => {
		resizes.disconnect()
		selection.disconnect()
	}
}

const observeIndicator = (list: HTMLElement): Stream.Stream<MeasuredIndicator> =>
	Stream.callback<MeasuredIndicator>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() =>
				watchIndicator(list, (rect) => Queue.offerUnsafe(queue, Message.MeasuredIndicator({ rect }))),
			),
			(cleanup) => Effect.sync(cleanup),
		).pipe(Effect.flatMap(() => Effect.never)),
	)

/** On the tab list: reports the indicator rect on mount, on resize and when the selection moves. */
export const MeasureTabIndicator = /* @__PURE__ */ Mount.defineStream("MeasureTabIndicator", {
	messages: [Message.MeasuredIndicator],
	execute: ({ element, viewStateChanges }) =>
		viewStateChanges.pipe(
			Stream.switchMap((viewState) =>
				viewState === "Live" && element instanceof HTMLElement
					? observeIndicator(element)
					: Stream.never,
			),
		),
})
