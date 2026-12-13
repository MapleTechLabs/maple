import { Virtualizer } from "@tanstack/virtual-core"
import { Number as Num, type Stream, Array as Arr, Option } from "effect"
import {
	batchedOnChange,
	DOM_OPTIONS,
	type Instance,
	measureRow,
	rowMountObserver,
	sameRows,
	splitAttribute,
	virtualizerStream,
} from "../../lib/virtualizer.helpers"
import { type VirtualRow } from "./model"

/** The scroller carries the visible rows' span ids and the selection, so the Mount sees each change. */
export const KEYS_ATTRIBUTE = "waterfall-keys"
export const SELECTED_ATTRIBUTE = "waterfall-selected"
/** The search match stepped to: scrolled into view like the selection, each time it changes. */
export const FOCUS_ATTRIBUTE = "waterfall-focus"
/** The attribute's value: the span id and the step that reached it, so a repeated step scrolls again. */
export const focusValue = (spanId: string, step: number): string => (spanId === "" ? "" : `${spanId} ${step}`)

/** Estimated row height; measured rows replace it. */
export const ROW_HEIGHT = 28
const OVERSCAN = 12
const MAX_SCROLL_ATTEMPTS = 15

const keysOf = (scroller: HTMLElement): ReadonlyArray<string> => splitAttribute(scroller, KEYS_ATTRIBUTE, " ")

const rowsOf = (scroller: HTMLElement): ReadonlyArray<HTMLElement> =>
	Array.from(scroller.querySelectorAll<HTMLElement>(":scope > div > [data-index]"))

/** What the virtualizer reports, built by each framework's binding. */
export type WindowReport<A> = (window: { rows: ReadonlyArray<VirtualRow>; totalSize: number }) => A

/**
 * The waterfall's scroll-to-selected: retry across frames, latch only once
 * a later frame sees the row in view. It stops on estimated row heights when the rows were not
 * measured first (a known race).
 */
const scrollToSelected = (
	scroller: HTMLElement,
	instance: Instance,
	index: number,
	onLatch: () => void,
	setHandle: (handle: number) => void,
): void => {
	const state = { attempts: 0 }
	const attempt = (): void => {
		if (scroller.clientHeight > 0) {
			const row = Option.getOrUndefined(
				Arr.findFirst(instance.getVirtualItems(), (item) => item.index === index),
			)
			const start = row?.start ?? Num.multiply(index, ROW_HEIGHT)
			const end = row?.end ?? Num.sum(start, ROW_HEIGHT)
			const viewTop = scroller.scrollTop
			const viewBottom = Num.sum(viewTop, scroller.clientHeight)
			const isComfortablyVisible =
				start >= Num.sum(viewTop, ROW_HEIGHT) && end <= Num.subtract(viewBottom, ROW_HEIGHT)
			if (row !== undefined && isComfortablyVisible) return onLatch()
			const target = Num.ReducerMax.combine(
				0,
				Num.ReducerMin.combine(
					Num.subtract(
						start,
						Num.divideUnsafe(Num.subtract(scroller.clientHeight, Num.subtract(end, start)), 2),
					),
					Num.subtract(scroller.scrollHeight, scroller.clientHeight),
				),
			)
			if (Math.abs(Num.subtract(viewTop, target)) <= 1) {
				if (row !== undefined) return onLatch()
			} else {
				scroller.scrollTop = target
			}
		}
		state.attempts = Num.increment(state.attempts)
		if (state.attempts < MAX_SCROLL_ATTEMPTS) setHandle(requestAnimationFrame(attempt))
	}
	attempt()
}

interface Parts {
	readonly state: { keys: ReadonlyArray<string>; handle: number }
	readonly virtualizer: Instance
	readonly emitWindow: (instance: Instance) => void
	readonly options: () => ConstructorParameters<typeof Virtualizer<HTMLElement, HTMLElement>>[0]
	readonly measure: (node: HTMLElement) => void
	readonly runScrollEffect: () => void
}

/** Wires the observers: rows measured as they mount, keys and selection re-read on change. */
const attach = (scroller: HTMLElement, parts: Parts): (() => void) => {
	const { state, virtualizer } = parts
	const rowObserver = rowMountObserver(virtualizer, parts.measure)
	const observeBody = (): void => {
		const body = scroller.firstElementChild
		if (body !== null) rowObserver.observe(body, { childList: true })
	}
	const attributeObserver = new MutationObserver(() => {
		state.keys = keysOf(scroller)
		virtualizer.setOptions(parts.options())
		virtualizer._willUpdate()
		parts.emitWindow(virtualizer)
		queueMicrotask(parts.runScrollEffect)
	})
	attributeObserver.observe(scroller, {
		attributes: true,
		attributeFilter: [`data-${KEYS_ATTRIBUTE}`, `data-${SELECTED_ATTRIBUTE}`, `data-${FOCUS_ATTRIBUTE}`],
	})
	observeBody()
	Arr.forEach(rowsOf(scroller), parts.measure)
	const unmount = virtualizer._didMount()
	virtualizer._willUpdate()
	parts.emitWindow(virtualizer)
	queueMicrotask(parts.runScrollEffect)
	return () => {
		cancelAnimationFrame(state.handle)
		attributeObserver.disconnect()
		rowObserver.disconnect()
		unmount()
	}
}

/** The virtualizer's running state between its measure, scroll and scroll-to callbacks. */
type VirtualizerState = {
	keys: ReadonlyArray<string>
	rows: ReadonlyArray<VirtualRow>
	totalSize: number
	isMeasuring: boolean
	scrolledTo: string
	focusedTo: string
	handle: number
}

/** The row virtualizer keyed by span id, measuring every mounted row, plus the scroll effect. */
export const virtualize = <A>(scroller: HTMLElement, report: WindowReport<A>): Stream.Stream<A> =>
	virtualizerStream<A>((offer) => {
		const state: VirtualizerState = {
			keys: keysOf(scroller),
			rows: [],
			totalSize: -1,
			isMeasuring: false,
			scrolledTo: "",
			focusedTo: "",
			handle: 0,
		}
		const emitWindow = (instance: Instance): void => {
			const rows = Arr.map(instance.getVirtualItems(), (item) => ({
				index: item.index,
				start: item.start,
			}))
			const totalSize = instance.getTotalSize()
			if (totalSize === state.totalSize && sameRows(rows, state.rows)) return
			state.rows = rows
			state.totalSize = totalSize
			offer(report({ rows, totalSize }))
		}
		const onChange = batchedOnChange(state, emitWindow)
		const options = () => ({
			count: state.keys.length,
			getScrollElement: () => scroller,
			estimateSize: () => ROW_HEIGHT,
			getItemKey: (index: number) => state.keys[index] ?? index,
			overscan: OVERSCAN,
			...DOM_OPTIONS,
			onChange,
		})
		const virtualizer: Instance = new Virtualizer<HTMLElement, HTMLElement>(options())
		const measure = measureRow(state, virtualizer)
		const scrollTo = (id: string, onLatch: () => void): void => {
			const index = state.keys.indexOf(id)
			if (index === -1) return
			scrollToSelected(scroller, virtualizer, index, onLatch, (handle) => {
				state.handle = handle
			})
		}
		// The effect's deps are the search focus, the selection and the visible rows: re-run on
		// any, unless latched. A focus that is set wins; clearing it leaves the scroll where it is.
		const runScrollEffect = (): void => {
			cancelAnimationFrame(state.handle)
			const focus = scroller.getAttribute(`data-${FOCUS_ATTRIBUTE}`) ?? ""
			if (focus === "") state.focusedTo = ""
			else if (focus !== state.focusedTo)
				return scrollTo(splitAttribute(scroller, FOCUS_ATTRIBUTE, " ")[0] ?? "", () => {
					state.focusedTo = focus
				})
			const selected = scroller.getAttribute(`data-${SELECTED_ATTRIBUTE}`) ?? ""
			if (selected === "" || selected === state.scrolledTo) return
			scrollTo(selected, () => {
				state.scrolledTo = selected
			})
		}
		return attach(scroller, { state, virtualizer, emitWindow, options, measure, runScrollEffect })
	})
