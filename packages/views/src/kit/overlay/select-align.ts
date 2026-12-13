/**
 * Base UI Select's `alignItemWithTrigger` (select/popup/SelectPopup.mjs, @base-ui/react 1.8): the
 * popup opens over the trigger so the selected item's text sits on the trigger's value. Returns
 * false where Base UI falls back to anchoring below the trigger (too close to an edge, too short).
 */

import * as Num from "effect/Number"
import { ceil } from "@maple/math"
import { nonZeroOr } from "@maple/ui/lib/number"

const SCROLL_EDGE_TOLERANCE_PX = 1
const clamp = (value: number, min: number, max: number) =>
	Num.ReducerMin.combine(Num.ReducerMax.combine(value, min), max)
const maxScrollTop = (element: HTMLElement) =>
	Num.ReducerMax.combine(0, Num.subtract(element.scrollHeight, element.clientHeight))

export type AlignElements = Readonly<{
	trigger: HTMLElement
	positioner: HTMLElement
	popup: HTMLElement
	scroller: HTMLElement
	value: HTMLElement | null
	text: HTMLElement | null
}>

export const alignItemWithTrigger = (elements: AlignElements): boolean => {
	const { trigger, positioner, popup, scroller } = elements
	const positionerStyles = getComputedStyle(positioner)
	const popupStyles = getComputedStyle(popup)
	const triggerRect = trigger.getBoundingClientRect()
	const positionerRect = positioner.getBoundingClientRect()
	const scrollHeight = scroller.scrollHeight
	const borderBottom = parseFloat(popupStyles.borderBottomWidth)
	const marginTop = nonZeroOr(parseFloat(positionerStyles.marginTop), 10)
	const marginBottom = nonZeroOr(parseFloat(positionerStyles.marginBottom), 10)
	const minHeight = nonZeroOr(parseFloat(positionerStyles.minHeight), 100)
	const viewportHeight = Num.subtract(
		Num.subtract(document.documentElement.clientHeight, marginTop),
		marginBottom,
	)
	const viewportWidth = document.documentElement.clientWidth
	const availableSpaceBeneathTrigger = Num.sum(
		Num.subtract(viewportHeight, triggerRect.bottom),
		triggerRect.height,
	)
	const textRect = elements.text?.getBoundingClientRect()
	const valueRect = elements.value?.getBoundingClientRect()
	const isTextAligned = textRect !== undefined && valueRect !== undefined
	const alignedLeft = isTextAligned
		? Num.sum(positionerRect.left, Num.subtract(valueRect.left, textRect.left))
		: triggerRect.left
	const offsetY = isTextAligned
		? Num.subtract(
				Num.sum(Num.subtract(textRect.top, positionerRect.top), Num.divideUnsafe(textRect.height, 2)),
				Num.sum(Num.subtract(valueRect.top, triggerRect.top), Num.divideUnsafe(valueRect.height, 2)),
			)
		: 0
	const idealHeight = Num.sum(
		Num.sum(Num.sum(availableSpaceBeneathTrigger, offsetY), marginBottom),
		borderBottom,
	)
	const firstHeight = Num.ReducerMin.combine(viewportHeight, idealHeight)
	const maxHeight = Num.subtract(Num.subtract(viewportHeight, marginTop), marginBottom)
	const scrollTop = Num.subtract(idealHeight, firstHeight)
	positioner.style.left = `${clamp(alignedLeft, 5, Num.subtract(Num.subtract(viewportWidth, 5), positionerRect.width))}px`
	positioner.style.height = `${firstHeight}px`
	positioner.style.maxHeight = "none"
	positioner.style.marginTop = `${marginTop}px`
	positioner.style.marginBottom = `${marginBottom}px`
	popup.style.height = "100%"
	const maxScroll = maxScrollTop(scroller)
	const isTopPositioned = scrollTop >= Num.subtract(maxScroll, SCROLL_EDGE_TOLERANCE_PX)
	const height = isTopPositioned
		? Num.subtract(
				Num.ReducerMin.combine(viewportHeight, positionerRect.height),
				Num.subtract(scrollTop, maxScroll),
			)
		: firstHeight
	const isFallback =
		triggerRect.top < 20 ||
		triggerRect.bottom > Num.subtract(viewportHeight, 20) ||
		Num.sum(ceil(height), SCROLL_EDGE_TOLERANCE_PX) < Num.ReducerMin.combine(scrollHeight, minHeight)
	if (isFallback) {
		positioner.style.removeProperty("left")
		positioner.style.removeProperty("height")
		positioner.style.removeProperty("max-height")
		positioner.style.removeProperty("margin-top")
		positioner.style.removeProperty("margin-bottom")
		popup.style.removeProperty("height")
		return false
	}
	if (isTopPositioned) {
		const topOffset = Num.ReducerMax.combine(0, Num.subtract(viewportHeight, idealHeight))
		positioner.style.top = positionerRect.height >= maxHeight ? "0" : `${topOffset}px`
		positioner.style.height = `${height}px`
		scroller.scrollTop = maxScrollTop(scroller)
	} else {
		positioner.style.removeProperty("top")
		positioner.style.bottom = "0"
		scroller.scrollTop = scrollTop
	}
	if (textRect !== undefined) {
		const textCenterY = Num.sum(textRect.top, Num.divideUnsafe(textRect.height, 2))
		const ratio =
			positionerRect.height > 0
				? Num.multiply(
						Num.divideUnsafe(
							Num.subtract(textCenterY, positionerRect.top),
							positionerRect.height,
						),
						100,
					)
				: 50
		popup.style.setProperty("--transform-origin", `50% ${clamp(ratio, 0, 100)}%`)
	}
	return true
}
