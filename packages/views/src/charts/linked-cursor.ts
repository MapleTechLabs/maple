// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { EMPTY_VALUE, formatDuration } from "@maple/ui/lib/format"
import { getBrowserTimeZone, isValidIanaTimeZone } from "@maple/ui/lib/timezone"
import { Number as Num, Effect, Option, Queue, Schema, Stream, Array as Arr } from "effect"
import { UiSchema } from "effect/ui"
import {
	decodePlotTimeAxis,
	PLOT_TIME_AXIS_ATTRIBUTE,
	type PlotTimeAxis,
	timeAtPlotX,
} from "./plot-time-axis"

// The linked cursor: hovering one chart paints a cursor at the same x ratio on every sibling,
// through CSS variables written imperatively on the overlays. Never on the container: the canvas
// renderer rebuilds its whole scene when any ancestor's `style` or `class` changes.
// The linked zoom rides on the same listeners: a drag across a time chart paints a band on every
// sibling and, on release, reports the span it covered.

/** The container's resting cursor variables. */
export const LINKED_CURSOR_STYLE = { "--linked-cursor-ratio": "0", "--linked-cursor-visible": "0" }

/** On a zooming group's container: the crosshair that says its charts can be dragged. */
export const LINKED_ZOOM_CLASS = "[&_.ts-chart-surface]:cursor-crosshair"

const CHART_SELECTOR = "[data-linked-cursor-chart]"
const OVERLAY_SELECTOR = "[data-linked-cursor-overlay]"
const LINE_SELECTOR = "[data-linked-cursor-line]"
const LABEL_SELECTOR = "[data-linked-zoom-label]"
const PLOT_SELECTOR = "[data-chart-plot], .recharts-cartesian-grid"
const SURFACE_SELECTOR = ".ts-chart-surface"
const READOUT_SELECTOR = "[data-linked-readout]"
const CURSOR_TIME_SELECTOR = "[data-linked-cursor-time]"

export const LINKED_READOUT_ATTR = "data-linked-readout"
export const LINKED_READOUT_VALUE_ATTR = "data-linked-readout-value"
export const LINKED_READOUT_SUBLINE_ATTR = "data-linked-readout-subline"
export const LINKED_CURSOR_TIME_ATTR = "data-linked-cursor-time"
export const LINKED_READOUT_HOVER_LABEL = "at cursor"
const FIFTEEN_MINUTES_MS = 900_000
const SINGLE_POINT_TOLERANCE_MS = 3_600_000
/** A press on a control, or on what a page lays over the plot (deploy markers), is not a drag. */
const PRESSABLE_SELECTOR = "a, button, [role='button'], input, select, textarea, [data-chart-overlay]"
const TOOLTIP_UPDATE_INTERVAL_MS = Num.divideUnsafe(1000, 30)
/** A press that moves less than this is a click, not a drag. */
const DRAG_THRESHOLD_PX = 5
const DAY_MS = 86_400_000
/** A click this soon after a drag's release is the drag's own. */
const CLICK_AFTER_DRAG_MS = 50

export const LinkedCursorMessage = UiSchema.TaggedEnum({
	CompletedMountLinkedCursor: {},
	/** A drag across a time chart ended on this span, in epoch ms. */
	SelectedChartRange: { startMs: Schema.Number, endMs: Schema.Number },
})
export type LinkedCursorMessage = typeof LinkedCursorMessage.Type

export interface ChartRange {
	readonly startMs: number
	readonly endMs: number
}

/** What makes a cursor group zoom: the clock its drag label reads in, and the Message a finished drag becomes. */
export interface LinkedZoom<A> {
	readonly timeZone: string
	readonly selected: (range: ChartRange) => A
}

/** One drag: the chart it started on, that plot's left edge and width (client px), and its time axis. */
interface Drag {
	readonly chart: HTMLElement
	readonly left: number
	readonly width: number
	readonly axis: PlotTimeAxis
	readonly fromX: number
	moved: boolean
	/** Escape was pressed: no band and no zoom, but the release is still this drag's. */
	cancelled: boolean
}

export interface LinkedReadoutPoint {
	readonly ms: number
	readonly value: string
	readonly subline?: string | undefined
}

const EncodedReadoutTuple = Schema.Union([
	Schema.Tuple([Schema.Finite, Schema.String]),
	Schema.Tuple([Schema.Finite, Schema.String, Schema.String]),
])
const EncodedReadoutJson = Schema.fromJsonString(Schema.Array(EncodedReadoutTuple))
const decodeEncodedReadout = Schema.decodeUnknownOption(EncodedReadoutJson)
const encodeEncodedReadout = Schema.encodeOption(EncodedReadoutJson)

/** Encodes chronological readout points for imperative synced hover inspection across sibling strips. */
export const encodeLinkedReadout = (points: ReadonlyArray<LinkedReadoutPoint>): string =>
	Option.getOrElse(
		encodeEncodedReadout(
			Arr.map(points, (point) =>
				point.subline === undefined || point.subline === ""
					? ([point.ms, point.value] as const)
					: ([point.ms, point.value, point.subline] as const),
			),
		),
		() => "[]",
	)

/** Decodes a `[data-linked-readout]` attribute back into readout points; empty on invalid input. */
export const decodeLinkedReadout = (raw: string | null): ReadonlyArray<LinkedReadoutPoint> => {
	if (raw === null || raw === "") return []
	const decoded = decodeEncodedReadout(raw)
	if (Option.isNone(decoded)) return []
	return Arr.map(decoded.value, (tuple) => ({
		ms: tuple[0],
		value: tuple[1],
		subline: tuple.length === 3 ? tuple[2] : undefined,
	}))
}

interface CachedReadout {
	readonly raw: string
	readonly points: ReadonlyArray<LinkedReadoutPoint>
	readonly maxDist: number
	readonly sorted: boolean
}

const readoutMetaOf = (points: ReadonlyArray<LinkedReadoutPoint>) => {
	let minStep = Number.POSITIVE_INFINITY
	let sorted = true
	for (let i = 1; i < points.length; i = Num.increment(i)) {
		const prev = points[Num.decrement(i)]
		const curr = points[i]
		if (prev === undefined || curr === undefined) continue
		if (curr.ms < prev.ms) sorted = false
		const step = Math.abs(Num.subtract(curr.ms, prev.ms))
		if (step > 0 && step < minStep) minStep = step
	}
	return {
		maxDist: Number.isFinite(minStep) ? Num.multiply(minStep, 1.5) : SINGLE_POINT_TOLERANCE_MS,
		sorted,
	}
}

const findNearest = (
	points: ReadonlyArray<LinkedReadoutPoint>,
	targetMs: number,
	maxDist: number,
	sorted: boolean,
): LinkedReadoutPoint | null => {
	if (points.length === 0 || !Number.isFinite(targetMs)) return null
	let best: LinkedReadoutPoint | undefined
	let bestDist = Number.POSITIVE_INFINITY
	if (sorted) {
		let lo = 0
		let hi = points.length
		while (lo < hi) {
			const mid = Math.floor(Num.divideUnsafe(Num.sum(lo, hi), 2))
			const midPoint = points[mid]
			if (midPoint !== undefined && midPoint.ms < targetMs) lo = Num.increment(mid)
			else hi = mid
		}
		const left = lo > 0 ? points[Num.decrement(lo)] : undefined
		const right = points[lo]
		if (left !== undefined) {
			best = left
			bestDist = Math.abs(Num.subtract(left.ms, targetMs))
		}
		if (right !== undefined) {
			const rightDist = Math.abs(Num.subtract(right.ms, targetMs))
			if (rightDist < bestDist) {
				best = right
				bestDist = rightDist
			}
		}
	} else {
		for (const point of points) {
			const dist = Math.abs(Num.subtract(point.ms, targetMs))
			if (dist < bestDist) {
				best = point
				bestDist = dist
			}
		}
	}
	return best !== undefined && bestDist <= maxDist ? best : null
}

/**
 * Nearest readout point to `targetMs`, bounded by 1.5x the series' bucket cadence so gaps in a
 * strip render as missing rather than repeating a distant bucket.
 */
export const nearestReadoutPoint = (
	points: ReadonlyArray<LinkedReadoutPoint>,
	targetMs: number,
): LinkedReadoutPoint | null => {
	const { maxDist, sorted } = readoutMetaOf(points)
	return findNearest(points, targetMs, maxDist, sorted)
}

interface LinkedClock {
	readonly format: (ms: number, withDay: boolean) => string
	readonly formatCursor: (ms: number, spanMs: number) => string
}

const makeClock = (timeZone?: string): LinkedClock => {
	const zone = timeZone !== undefined && isValidIanaTimeZone(timeZone) ? timeZone : getBrowserTimeZone()
	const time = new Intl.DateTimeFormat(undefined, { timeZone: zone, hour: "numeric", minute: "2-digit" })
	const seconds = new Intl.DateTimeFormat(undefined, {
		timeZone: zone,
		hour: "numeric",
		minute: "2-digit",
		second: "2-digit",
	})
	const dayTime = new Intl.DateTimeFormat(undefined, {
		timeZone: zone,
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	})
	return {
		format: (ms, withDay) => (withDay ? dayTime : time).format(ms),
		formatCursor: (ms, spanMs) =>
			spanMs >= Num.divideUnsafe(DAY_MS, 2)
				? dayTime.format(ms)
				: spanMs <= FIFTEEN_MINUTES_MS
					? seconds.format(ms)
					: time.format(ms),
	}
}

/** The hovered chart, the last tooltip-forwarding move, the overlays placed on their plots (null until aligned), whether they show, whether readouts are hovering, and the drag in flight. */
interface CursorState {
	active: HTMLElement | null
	lastTooltip: number
	overlays: ReadonlyArray<HTMLElement> | null
	visible: boolean
	readoutsActive: boolean
	drag: Drag | null
	/** When the last drag was released (an event timestamp), to tell its trailing click from a real one. */
	dragEndedAt: number
}

/** The span between two client x positions on a plot whose left edge is `plotLeft`, in order. */
export const draggedRange = (
	axis: PlotTimeAxis,
	plotLeft: number,
	fromX: number,
	toX: number,
): ChartRange => {
	const from = timeAtPlotX(axis, Num.subtract(fromX, plotLeft))
	const to = timeAtPlotX(axis, Num.subtract(toX, plotLeft))
	return { startMs: Num.ReducerMin.combine(from, to), endMs: Num.ReducerMax.combine(from, to) }
}

/** Where the label's left edge goes to centre it on the band without leaving the plot (all px). */
export const labelLeft = (bandCentre: number, labelWidth: number, plotWidth: number): number => {
	const half = Num.divideUnsafe(labelWidth, 2)
	return Num.subtract(
		Num.ReducerMin.combine(
			Num.ReducerMax.combine(bandCentre, half),
			Num.ReducerMax.combine(half, Num.subtract(plotWidth, half)),
		),
		half,
	)
}

/** The drag's label: both ends on the clock, then how long the span is. */
export const zoomLabel = (range: ChartRange, clock: (ms: number, withDay: boolean) => string): string => {
	const span = Num.subtract(range.endMs, range.startMs)
	const withDay = span >= Num.divideUnsafe(DAY_MS, 2)
	return `${clock(range.startMs, withDay)} to ${clock(range.endMs, withDay)} · ${formatDuration(span)}`
}

const alignOverlays = (container: HTMLElement) => {
	const placements = Arr.flatMap([...container.querySelectorAll<HTMLElement>(CHART_SELECTOR)], (chart) => {
		const overlay = chart.querySelector<HTMLElement>(OVERLAY_SELECTOR)
		const plot = chart.querySelector(PLOT_SELECTOR)
		const host = overlay?.offsetParent
		if (!overlay || !plot || !(host instanceof HTMLElement)) return []
		const plotBounds = plot.getBoundingClientRect()
		if (plotBounds.width === 0) return []
		const hostBounds = host.getBoundingClientRect()
		return [
			{
				overlay,
				left: Num.subtract(Num.subtract(plotBounds.left, hostBounds.left), host.clientLeft),
				top: Num.subtract(Num.subtract(plotBounds.top, hostBounds.top), host.clientTop),
				width: plotBounds.width,
				height: plotBounds.height,
			},
		]
	})
	Arr.forEach(placements, ({ overlay, left, top, width, height }) => {
		overlay.style.left = `${left}px`
		overlay.style.top = `${top}px`
		overlay.style.width = `${width}px`
		overlay.style.height = `${height}px`
	})
	return Arr.map(placements, ({ overlay }) => overlay)
}

const ratioOf = (x: number, left: number, width: number) =>
	Num.ReducerMin.combine(1, Num.ReducerMax.combine(0, Num.divideUnsafe(Num.subtract(x, left), width)))

/**
 * Pointer tracking on the container; emits `attached` once listening. A page with its own Message
 * wraps this in its Mount. With `zoom`, a drag across a time chart also emits `zoom.selected`.
 */
export const linkedCursorStream = <A>(
	element: Element,
	attached: A,
	zoom?: LinkedZoom<A>,
): Stream.Stream<A> =>
	Stream.callback<A>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				if (!(element instanceof HTMLElement)) return () => undefined
				const container = element
				// Mutable listener state lives only as long as this Mount.
				const state: CursorState = {
					active: null,
					lastTooltip: 0,
					overlays: null,
					visible: false,
					readoutsActive: false,
					drag: null,
					dragEndedAt: Number.NEGATIVE_INFINITY,
				}
				const readoutCache = new WeakMap<HTMLElement, CachedReadout>()
				const clock = makeClock(zoom?.timeZone)
				const readoutOf = (readout: HTMLElement): CachedReadout => {
					const raw = readout.getAttribute(LINKED_READOUT_ATTR) ?? ""
					const cached = readoutCache.get(readout)
					if (cached !== undefined && cached.raw === raw) return cached
					const points = decodeLinkedReadout(raw)
					const { maxDist, sorted } = readoutMetaOf(points)
					const entry: CachedReadout = { raw, points, maxDist, sorted }
					readoutCache.set(readout, entry)
					return entry
				}
				const updateReadouts = (hoveredMs: number, spanMs: number) => {
					const readouts = [...container.querySelectorAll<HTMLElement>(READOUT_SELECTOR)]
					let snappedMs: number | null = null
					let snappedDist = Number.POSITIVE_INFINITY
					for (const readout of readouts) {
						const { points, maxDist, sorted } = readoutOf(readout)
						const point = findNearest(points, hoveredMs, maxDist, sorted)
						if (point !== null) {
							const dist = Math.abs(Num.subtract(point.ms, hoveredMs))
							if (dist < snappedDist) {
								snappedDist = dist
								snappedMs = point.ms
							}
						}
						// Only mutate dedicated childless live nodes so renderer-owned default text nodes stay attached.
						const valueEl = readout.querySelector<HTMLElement>(`[${LINKED_READOUT_VALUE_ATTR}]`)
						if (valueEl !== null) valueEl.textContent = point === null ? EMPTY_VALUE : point.value
						const sublineEl = readout.querySelector<HTMLElement>(
							`[${LINKED_READOUT_SUBLINE_ATTR}]`,
						)
						if (sublineEl !== null) sublineEl.textContent = point?.subline ?? ""
						readout.setAttribute("data-hovering", "true")
					}
					const timeText = `@ ${clock.formatCursor(snappedMs ?? hoveredMs, spanMs)}`
					for (const el of container.querySelectorAll<HTMLElement>(CURSOR_TIME_SELECTOR)) {
						el.textContent = timeText
					}
					state.readoutsActive = true
				}
				const clearReadouts = () => {
					if (!state.readoutsActive) return
					state.readoutsActive = false
					for (const el of container.querySelectorAll<HTMLElement>(CURSOR_TIME_SELECTOR)) {
						el.textContent = ""
					}
					for (const readout of container.querySelectorAll<HTMLElement>(READOUT_SELECTOR)) {
						readout.removeAttribute("data-hovering")
					}
				}
				const setVisible = (visible: boolean) => {
					if (!visible) clearReadouts()
					if (state.visible === visible) return
					state.visible = visible
					Arr.forEach(state.overlays ?? [], (overlay) =>
						overlay.style.setProperty("--linked-cursor-visible", visible ? "1" : "0"),
					)
				}
				// The hovered chart draws its own cursor, so its overlay line is hidden; its band still shows.
				const setSource = (next: HTMLElement | null) => {
					if (state.active === next) return
					state.active?.querySelector<HTMLElement>(LINE_SELECTOR)?.removeAttribute("hidden")
					state.active?.removeAttribute("data-linked-cursor-source")
					state.active = next
					next?.setAttribute("data-linked-cursor-source", "")
					next?.querySelector<HTMLElement>(LINE_SELECTOR)?.setAttribute("hidden", "")
				}
				const hide = () => {
					setVisible(false)
					setSource(null)
				}
				const hitOf = (event: PointerEvent) => {
					const target = event.target
					const chart =
						target instanceof Element ? target.closest<HTMLElement>(CHART_SELECTOR) : null
					const plot = chart?.querySelector(PLOT_SELECTOR) ?? null
					const bounds = plot?.getBoundingClientRect()
					return chart !== null &&
						plot !== null &&
						bounds !== undefined &&
						container.contains(chart) &&
						bounds.width !== 0 &&
						event.clientX >= bounds.left &&
						event.clientX <= bounds.right &&
						event.clientY >= bounds.top &&
						event.clientY <= bounds.bottom
						? { chart, plot, bounds }
						: null
				}
				const onMouseMove = (event: MouseEvent) => {
					// A drag in flight holds the chart's own tooltip where it was.
					if (state.drag?.moved === true) {
						event.stopPropagation()
						return
					}
					const elapsed = Num.subtract(event.timeStamp, state.lastTooltip)
					if (state.lastTooltip === 0 || elapsed >= TOOLTIP_UPDATE_INTERVAL_MS) {
						state.lastTooltip = event.timeStamp
						return
					}
					event.stopPropagation()
				}
				const onPointerMove = (event: PointerEvent) => {
					if (state.drag?.moved === true) return
					const hit = hitOf(event)
					if (hit === null) {
						hide()
						state.overlays = null
						return
					}
					const hitOverlay = hit.chart.querySelector<HTMLElement>(OVERLAY_SELECTOR)
					const overlays =
						state.overlays !== null &&
						(hitOverlay === null || state.overlays.includes(hitOverlay))
							? state.overlays
							: alignOverlays(container)
					state.overlays = overlays
					const ratio = String(ratioOf(event.clientX, hit.bounds.left, hit.bounds.width))
					setSource(hit.chart)
					Arr.forEach(overlays, (overlay) =>
						overlay.style.setProperty("--linked-cursor-ratio", ratio),
					)
					const axis = decodePlotTimeAxis(hit.plot.getAttribute(PLOT_TIME_AXIS_ATTRIBUTE))
					if (Option.isSome(axis)) {
						const hoveredMs = timeAtPlotX(
							axis.value,
							Num.subtract(event.clientX, hit.bounds.left),
						)
						const spanMs = Num.subtract(axis.value.domainEndMs, axis.value.domainStartMs)
						updateReadouts(hoveredMs, spanMs)
					} else {
						clearReadouts()
					}
					setVisible(true)
				}
				const onPointerLeave = () => {
					state.lastTooltip = 0
					hide()
					if (state.drag === null) state.overlays = null
				}
				container.addEventListener("mousemove", onMouseMove, true)
				container.addEventListener("pointermove", onPointerMove)
				container.addEventListener("pointerleave", onPointerLeave)
				const stopZoom =
					zoom === undefined
						? () => undefined
						: listenForDrags(container, state, clock.format, hitOf, setVisible, (range) =>
								Queue.offerUnsafe(queue, zoom.selected(range)),
							)
				Queue.offerUnsafe(queue, attached)
				return () => {
					clearReadouts()
					stopZoom()
					container.removeEventListener("mousemove", onMouseMove, true)
					container.removeEventListener("pointermove", onPointerMove)
					container.removeEventListener("pointerleave", onPointerLeave)
				}
			}),
			(release) => Effect.sync(release),
		).pipe(Effect.flatMap(() => Effect.never)),
	)

type Hit = { readonly chart: HTMLElement; readonly plot: Element; readonly bounds: DOMRect }

/** The drag half of the stream: press on a time plot, move past the threshold, release. Returns its teardown. */
const listenForDrags = (
	container: HTMLElement,
	state: CursorState,
	clock: (ms: number, withDay: boolean) => string,
	hitOf: (event: PointerEvent) => Hit | null,
	setCursorVisible: (visible: boolean) => void,
	selected: (range: ChartRange) => void,
): (() => void) => {
	const paintBand = (drag: Drag, toX: number) => {
		const overlays = state.overlays ?? alignOverlays(container)
		state.overlays = overlays
		const from = ratioOf(drag.fromX, drag.left, drag.width)
		const to = ratioOf(toX, drag.left, drag.width)
		Arr.forEach(overlays, (overlay) => {
			overlay.style.setProperty("--linked-zoom-start", String(Num.ReducerMin.combine(from, to)))
			overlay.style.setProperty("--linked-zoom-end", String(Num.ReducerMax.combine(from, to)))
			overlay.style.setProperty("--linked-zoom-visible", "1")
		})
		const label = drag.chart.querySelector<HTMLElement>(LABEL_SELECTOR)
		if (label === null) return
		label.textContent = zoomLabel(draggedRange(drag.axis, drag.left, drag.fromX, toX), clock)
		const centre = Num.multiply(Num.divideUnsafe(Num.sum(from, to), 2), drag.width)
		label.style.left = `${labelLeft(centre, label.offsetWidth, drag.width)}px`
	}
	const clearBand = (drag: Drag) => {
		Arr.forEach(state.overlays ?? [], (overlay) =>
			overlay.style.setProperty("--linked-zoom-visible", "0"),
		)
		const label = drag.chart.querySelector<HTMLElement>(LABEL_SELECTOR)
		if (label !== null) label.textContent = ""
	}
	/** The drag's release will never be seen (a missed pointerup, a pointercancel): forget it. */
	const drop = () => {
		const drag = state.drag
		state.drag = null
		if (drag?.moved === true && !drag.cancelled) clearBand(drag)
	}
	/** Escape: the band goes now; the drag stays until its release, so that click is still swallowed. */
	const cancel = () => {
		const drag = state.drag
		if (drag === null || drag.cancelled) return
		if (!drag.moved) {
			state.drag = null
			return
		}
		drag.cancelled = true
		clearBand(drag)
	}
	// The click that follows a drag's release would land on whatever is under the pointer.
	const swallowClick = (event: MouseEvent) => {
		if (Num.subtract(event.timeStamp, state.dragEndedAt) > CLICK_AFTER_DRAG_MS) return
		event.stopPropagation()
		event.preventDefault()
	}
	const onPointerDown = (event: PointerEvent) => {
		const target = event.target
		if (event.button !== 0 || event.pointerType === "touch" || !(target instanceof Element)) return
		if (target.closest(PRESSABLE_SELECTOR) !== null) return
		const hit = hitOf(event)
		if (hit === null) return
		const axis = decodePlotTimeAxis(hit.plot.getAttribute(PLOT_TIME_AXIS_ATTRIBUTE))
		if (Option.isNone(axis)) return
		state.drag = {
			chart: hit.chart,
			left: hit.bounds.left,
			width: hit.bounds.width,
			axis: axis.value,
			fromX: event.clientX,
			moved: false,
			cancelled: false,
		}
	}
	const onDragMove = (event: PointerEvent) => {
		const drag = state.drag
		if (drag === null) return
		// A release the page never saw (the window lost focus mid-drag): no button is down any more.
		if ((event.buttons & 1) === 0) {
			drop()
			return
		}
		if (drag.cancelled) return
		if (!drag.moved) {
			if (Math.abs(Num.subtract(event.clientX, drag.fromX)) < DRAG_THRESHOLD_PX) return
			drag.moved = true
			setCursorVisible(false)
			getSelection()?.removeAllRanges()
			// The chart clears its own cursor and tooltip on a leave; moves are held back until release.
			drag.chart.querySelector(SURFACE_SELECTOR)?.dispatchEvent(new MouseEvent("mouseleave"))
		}
		paintBand(drag, event.clientX)
	}
	const onDragEnd = (event: PointerEvent) => {
		const drag = state.drag
		state.drag = null
		if (drag === null || !drag.moved) return
		state.dragEndedAt = event.timeStamp
		if (drag.cancelled) return
		clearBand(drag)
		if (Math.abs(Num.subtract(event.clientX, drag.fromX)) < DRAG_THRESHOLD_PX) return
		const range = draggedRange(drag.axis, drag.left, drag.fromX, event.clientX)
		if (range.endMs > range.startMs) selected(range)
	}
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key === "Escape") cancel()
	}
	const onSelectStart = (event: Event) => {
		if (state.drag !== null) event.preventDefault()
	}
	// The chart follows `pointermove` for its own cursor and tooltip: none reach it mid-drag.
	const holdChart = (event: PointerEvent) => {
		if (state.drag?.moved === true) event.stopPropagation()
	}
	container.addEventListener("pointerdown", onPointerDown)
	container.addEventListener("selectstart", onSelectStart)
	container.addEventListener("click", swallowClick, true)
	container.addEventListener("pointermove", holdChart, true)
	// Capture on the document: these run before `holdChart` stops the event.
	document.addEventListener("pointermove", onDragMove, true)
	document.addEventListener("pointerup", onDragEnd)
	document.addEventListener("pointercancel", drop)
	document.addEventListener("keydown", onKeyDown)
	return () => {
		container.removeEventListener("pointerdown", onPointerDown)
		container.removeEventListener("selectstart", onSelectStart)
		container.removeEventListener("click", swallowClick, true)
		container.removeEventListener("pointermove", holdChart, true)
		document.removeEventListener("pointermove", onDragMove, true)
		document.removeEventListener("pointerup", onDragEnd)
		document.removeEventListener("pointercancel", drop)
		document.removeEventListener("keydown", onKeyDown)
	}
}
