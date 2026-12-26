import { Number as Num, Schema } from "effect"
import { defineMessageUnion } from "@maple/views/data/tagged-union"

// Framework-free state, ids and helpers the Effect UI kit reads.

// Base UI Tabs, manual activation: arrow keys and Home/End move the focused tab
// (Base UI's highlight), click/Enter/Space select it. The indicator rect is measured like Base
// UI's `TabsIndicator` and written as CSS variables.

export const ActivationDirection = Schema.Literals(["none", "left", "right", "up", "down"])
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

export const TabKey = Schema.Literals(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"])
export type TabKey = typeof TabKey.Type

const wrap = (index: number, count: number): number =>
	Num.remainder(Num.sum(Num.remainder(index, count), count), count)

/** The tab a key moves the highlight to, wrapping at the ends. */
export const nextTabIndex = (highlightedIndex: number, count: number, key: TabKey): number => {
	switch (key) {
		case "ArrowUp":
		case "ArrowLeft":
			return wrap(Num.decrement(highlightedIndex), count)
		case "ArrowDown":
		case "ArrowRight":
			return wrap(Num.increment(highlightedIndex), count)
		case "Home":
			return 0
		case "End":
			return Num.decrement(count)
	}
}

export const isSameRect = (a: IndicatorRect, b: IndicatorRect): boolean =>
	a.left === b.left &&
	a.right === b.right &&
	a.top === b.top &&
	a.bottom === b.bottom &&
	a.width === b.width &&
	a.height === b.height

/** Base UI's `getCssDimensions`: the computed size unless it disagrees with the offset size. */
const cssDimensions = (element: HTMLElement): { width: number; height: number } => {
	const css = getComputedStyle(element)
	const parsedWidth = Number.parseFloat(css.width)
	const parsedHeight = Number.parseFloat(css.height)
	const width = Number.isNaN(parsedWidth) ? 0 : parsedWidth
	const height = Number.isNaN(parsedHeight) ? 0 : parsedHeight
	const fallback =
		Num.round(width, 0) !== element.offsetWidth || Num.round(height, 0) !== element.offsetHeight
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
	const scaleX = listSize.width > 0 ? Num.divideUnsafe(listRect.width, listSize.width) : 1
	const scaleY = listSize.height > 0 ? Num.divideUnsafe(listRect.height, listSize.height) : 1
	const rectLeft = Num.subtract(
		Num.sum(Num.divideUnsafe(Num.subtract(tabRect.left, listRect.left), scaleX), list.scrollLeft),
		list.clientLeft,
	)
	const rectTop = Num.subtract(
		Num.sum(Num.divideUnsafe(Num.subtract(tabRect.top, listRect.top), scaleY), list.scrollTop),
		list.clientTop,
	)
	const isNear =
		Math.abs(Num.subtract(rectLeft, tab.offsetLeft)) <= 2 &&
		Math.abs(Num.subtract(rectTop, tab.offsetTop)) <= 2
	const left = isNear ? rectLeft : tab.offsetLeft
	const top = isNear ? rectTop : tab.offsetTop
	return {
		left,
		top,
		width,
		height,
		right: Num.subtract(Num.subtract(list.scrollWidth, left), width),
		bottom: Num.subtract(Num.subtract(list.scrollHeight, top), height),
	}
}

/** Scrolls a strip wider than its box to its selected tab, and moves nothing but the strip. */
const revealSelected = (list: HTMLElement, { left, width }: IndicatorRect): void => {
	const isInView =
		left >= list.scrollLeft && Num.sum(left, width) <= Num.sum(list.scrollLeft, list.clientWidth)
	if (!isInView)
		// A tab wider than the strip shows from its start.
		list.scrollLeft = Num.subtract(
			left,
			Num.ReducerMax.combine(0, Num.divideUnsafe(Num.subtract(list.clientWidth, width), 2)),
		)
}

/** Calls `onRect` now, on resize and when the selection moves; returns the cleanup. */
export const watchIndicator = (list: HTMLElement, onRect: (rect: IndicatorRect) => void): (() => void) => {
	let revealed: Element | null = null
	const emit = () => {
		const rect = measureIndicator(list)
		if (rect === undefined) return
		// Once per selection: after that the strip stays where the person scrolls it.
		const selected = list.querySelector(':scope > [role="tab"][aria-selected="true"]')
		// A strip that is hidden has no widths yet: it waits for the resize that shows it.
		if (selected !== revealed && rect.width > 0) {
			revealed = selected
			revealSelected(list, rect)
		}
		onRect(rect)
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

export const Message = /* @__PURE__ */ defineMessageUnion({
	ClickedTab: { index: Schema.Number },
	PressedTabKey: { key: TabKey },
	MeasuredIndicator: { rect: IndicatorRect },
	CompletedFocusTab: {},
})
export type Message = typeof Message.Type
