import { Command, Component, Mount } from "effect/ui"
import { formatDuration } from "@maple/ui/lib/format"
import { readLocalStorage, writeLocalStorage } from "@maple/ui/lib/local-storage"
import { trySync } from "@maple/ui/lib/try-sync"
import { Number as Num, Effect, Option, Queue, Schema, Stream, String as Str } from "effect"
import { TIMELINE_KEYS } from "../../traces/timeline/derive"
import { measureScroller, requestRowScroll, type ScrollerSize } from "../../traces/timeline/measure"
import {
	MIN_VISIBLE_ABS_MS,
	SIDEBAR_WIDTH_STORAGE_KEY,
	type ViewportState,
} from "../../traces/trace-timeline-types"
import { SPAN_SEARCH_PLACEHOLDER } from "./SpanSearchBar"

// The Timeline's DOM work (Effect UI), as `../../traces/timeline/command`: the stored label width,
// focusing the search, scrolling a row into view, measuring the body, pointer/wheel gestures on the
// minimap, body and sidebar divider, and the timeline's own keys.

const HANDLE_HIT_PX = 8
const REFRAME_THRESHOLD_PX = 3
const DRAG_ZOOM_THRESHOLD_PX = 4
const WHEEL_ZOOM_FACTOR = 1.15
const GUIDE_FLIP_MARGIN_PX = 70

const clamp01 = (value: number): number => Num.ReducerMax.combine(0, Num.ReducerMin.combine(1, value))

/** The stored sidebar width; clamping happens in `update`. */
export const ReadSidebarWidth = Command.make("ReadTraceTimelineSidebarWidth", {}, () =>
	Effect.sync(() =>
		Option.getOrNull(
			Option.filter(Option.map(readLocalStorage(SIDEBAR_WIDTH_STORAGE_KEY), Number), Number.isFinite),
		),
	),
)

/** Persists the label-column width after a sidebar divider drag. */
export const WriteSidebarWidth = Command.make(
	"WriteTraceTimelineSidebarWidth",
	{ args: { width: Schema.Number } },
	({ width }) =>
		Effect.sync(() => {
			writeLocalStorage(SIDEBAR_WIDTH_STORAGE_KEY, String(width))
			return Component.noop
		}),
)

/** `/`: focus the timeline's search box (`searchInputRef.current?.focus()`). */
export const FocusTimelineSearch = Command.make("FocusTraceTimelineSearch", {}, () =>
	Effect.sync(() => {
		document.querySelector<HTMLInputElement>(`input[placeholder="${SPAN_SEARCH_PLACEHOLDER}"]`)?.focus()
		return Component.noop
	}),
)

/** Brings row `index` into view after the next paint, once the rows rendered. */
export const ScrollTimelineToRow = Command.make(
	"ScrollTraceTimelineToRow",
	{ args: { index: Schema.Number } },
	({ index }) =>
		Effect.callback<typeof Component.noop>((resume) => {
			const handle = requestAnimationFrame(() => {
				requestRowScroll(index)
				resume(Effect.succeed(Component.noop))
			})
			return Effect.sync(() => cancelAnimationFrame(handle))
		}),
)

/** On the body scroller: its size on each change; it also answers `ScrollTimelineToRow`. */
export const MeasureTimelineBody = Mount.makeStream("MeasureTraceTimelineBody", {}, (scroller: HTMLElement) =>
	measureScroller<ScrollerSize>(scroller, (size) => size),
)

/** A key the timeline takes, with Shift, Alt and the pointer's time when hovering the timeline. */
export type TimelineKey = Readonly<{
	key: string
	isShift: boolean
	isAlt: boolean
	cursorTimeMs: number | null
}>

/**
 * On the timeline: its own keys, only while it or its row list has focus (not a control in it),
 * as Foldkit's `OnKeyDownSelfPreventDefault`. Element handlers cannot tell the target apart.
 */
export const TrackTimelineKeys = Mount.makeStream("TrackTimelineKeys", {}, (element: HTMLElement) =>
	Stream.callback<TimelineKey>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const onKeyDown = (event: KeyboardEvent) => {
					const isOwn =
						event.target === element ||
						(event.target instanceof Element && event.target.matches("[data-timeline-scroller]"))
					if (!isOwn || !TIMELINE_KEYS.has(Str.toLowerCase(event.key))) return
					event.preventDefault()
					const body = element.querySelector<HTMLElement>("[data-timeline-body]")
					const fracRaw = body?.dataset.cursorFrac
					const frac = fracRaw === undefined ? Number.NaN : Number(fracRaw)
					const vpStart = Number(body?.dataset.vpStart)
					const vpEnd = Number(body?.dataset.vpEnd)
					const cursorTimeMs =
						Number.isFinite(frac) && Number.isFinite(vpStart) && Number.isFinite(vpEnd)
							? Num.sum(vpStart, Num.multiply(frac, Num.subtract(vpEnd, vpStart)))
							: null
					Queue.offerUnsafe(queue, {
						key: event.key,
						isShift: event.shiftKey,
						isAlt: event.altKey,
						cursorTimeMs,
					})
				}
				element.addEventListener("keydown", onKeyDown)
				return onKeyDown
			}),
			(onKeyDown) => Effect.sync(() => element.removeEventListener("keydown", onKeyDown)),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

export type SidebarResizeEvent = Readonly<{ _tag: "Moved"; delta: number }> | Readonly<{ _tag: "Ended" }>

/** Pointer drags on the vertical sidebar divider: streams horizontal pixel deltas and release. */
export const TrackSidebarResize = Mount.makeStream("TrackTraceSidebarResize", {}, (divider: HTMLElement) =>
	Stream.callback<SidebarResizeEvent>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const state = { isActive: false, lastX: 0, moved: false }
				const onMove = (event: PointerEvent) => {
					if (!state.isActive) return
					const delta = Num.subtract(event.clientX, state.lastX)
					if (delta === 0) return
					state.lastX = event.clientX
					state.moved = true
					Queue.offerUnsafe(queue, { _tag: "Moved", delta })
				}
				const onEnd = (event: PointerEvent) => {
					if (!state.isActive) return
					const hadMoved = state.moved
					state.isActive = false
					state.moved = false
					window.removeEventListener("pointermove", onMove)
					window.removeEventListener("pointerup", onEnd)
					window.removeEventListener("pointercancel", onEnd)
					trySync(() => divider.releasePointerCapture(event.pointerId))
					if (hadMoved) Queue.offerUnsafe(queue, { _tag: "Ended" })
				}
				const onDown = (event: PointerEvent) => {
					if (event.button !== 0) return
					event.preventDefault()
					state.isActive = true
					state.lastX = event.clientX
					state.moved = false
					trySync(() => divider.setPointerCapture(event.pointerId))
					window.addEventListener("pointermove", onMove)
					window.addEventListener("pointerup", onEnd)
					window.addEventListener("pointercancel", onEnd)
				}
				divider.addEventListener("pointerdown", onDown)
				return () => {
					divider.removeEventListener("pointerdown", onDown)
					window.removeEventListener("pointermove", onMove)
					window.removeEventListener("pointerup", onEnd)
					window.removeEventListener("pointercancel", onEnd)
				}
			}),
			(cleanup) => Effect.sync(cleanup),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

type MinimapDragType = "pan" | "resize-left" | "resize-right" | "reframe"

interface MinimapCoords {
	readonly vpStart: number
	readonly vpEnd: number
	readonly traceStart: number
	readonly domainStart: number
	readonly domainDuration: number
}

const readMinimapCoords = (el: HTMLElement): MinimapCoords | null => {
	const vpStart = Number(el.dataset.vpStart)
	const vpEnd = Number(el.dataset.vpEnd)
	const traceStart = Number(el.dataset.traceStart)
	const domainStart = Number(el.dataset.domainStart)
	const domainDuration = Number(el.dataset.domainDuration)
	if (
		!Number.isFinite(vpStart) ||
		!Number.isFinite(vpEnd) ||
		!Number.isFinite(traceStart) ||
		!Number.isFinite(domainStart) ||
		!Number.isFinite(domainDuration) ||
		domainDuration <= 0
	)
		return null
	return { vpStart, vpEnd, traceStart, domainStart, domainDuration }
}

const minimapHitTest = (xFrac: number, start: number, end: number, handleFrac: number): MinimapDragType => {
	const isFull = Num.subtract(end, start) >= 0.999
	if (Math.abs(Num.subtract(xFrac, start)) <= handleFrac) return "resize-left"
	if (Math.abs(Num.subtract(xFrac, end)) <= handleFrac) return "resize-right"
	if (!isFull && xFrac > start && xFrac < end) return "pan"
	return "reframe"
}

const minimapCursorFor = (mode: MinimapDragType, isDragging: boolean): string =>
	mode === "pan" ? (isDragging ? "grabbing" : "grab") : mode === "reframe" ? "crosshair" : "col-resize"

const hideElement = (el: HTMLElement | null) => {
	if (el !== null) el.style.display = "none"
}

const updateGuide = (guide: HTMLElement | null, x: number, width: number, offsetMs: number) => {
	if (guide === null) return
	guide.style.display = "block"
	guide.style.transform = `translateX(${x}px)`
	const label = guide.firstElementChild
	if (label instanceof HTMLElement) {
		const sign = offsetMs < 0 ? "−" : "+"
		label.textContent = `${sign}${formatDuration(Math.abs(offsetMs))}`
		label.style.transform =
			x > Num.subtract(width, GUIDE_FLIP_MARGIN_PX)
				? "translateX(calc(-100% - 5px))"
				: "translateX(5px)"
	}
}

/**
 * Minimap gestures: drag to select a range (reframe), click outside the viewport to jump, drag
 * inside a zoomed viewport to pan, drag the left/right edges to resize, and hover for the time
 * guide. Reads the live viewport/domain from `data-*` attributes so the mount never tears down.
 */
export const TrackMinimapInteractions = Mount.makeStream(
	"TrackTraceMinimapInteractions",
	{},
	(element: HTMLElement) =>
		Stream.callback<ViewportState>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					interface MinimapDrag {
						readonly type: MinimapDragType
						readonly startX: number
						moved: boolean
						readonly startStartMs: number
						readonly startEndMs: number
						readonly domainStart: number
						readonly domainDuration: number
						readonly rect: DOMRect
					}
					interface MinimapDragState {
						drag: MinimapDrag | null
					}
					const state: MinimapDragState = { drag: null }
					const guide = () => element.querySelector<HTMLElement>("[data-minimap-guide]")
					const brush = () => element.querySelector<HTMLElement>("[data-minimap-brush]")

					const onDragMove = (event: PointerEvent) => {
						const d = state.drag
						if (d === null) return
						const deltaMs = Num.multiply(
							Num.divideUnsafe(Num.subtract(event.clientX, d.startX), d.rect.width),
							d.domainDuration,
						)
						switch (d.type) {
							case "pan":
								Queue.offerUnsafe(queue, {
									startMs: Num.sum(d.startStartMs, deltaMs),
									endMs: Num.sum(d.startEndMs, deltaMs),
								})
								break
							case "resize-left":
								Queue.offerUnsafe(queue, {
									startMs: Num.ReducerMin.combine(
										Num.sum(d.startStartMs, deltaMs),
										Num.subtract(d.startEndMs, MIN_VISIBLE_ABS_MS),
									),
									endMs: d.startEndMs,
								})
								break
							case "resize-right":
								Queue.offerUnsafe(queue, {
									startMs: d.startStartMs,
									endMs: Num.ReducerMax.combine(
										Num.sum(d.startEndMs, deltaMs),
										Num.sum(d.startStartMs, MIN_VISIBLE_ABS_MS),
									),
								})
								break
							case "reframe": {
								if (
									!d.moved &&
									Math.abs(Num.subtract(event.clientX, d.startX)) <= REFRAME_THRESHOLD_PX
								)
									return
								d.moved = true
								const a = Num.multiply(
									clamp01(
										Num.divideUnsafe(Num.subtract(d.startX, d.rect.left), d.rect.width),
									),
									100,
								)
								const b = Num.multiply(
									clamp01(
										Num.divideUnsafe(
											Num.subtract(event.clientX, d.rect.left),
											d.rect.width,
										),
									),
									100,
								)
								const brushEl = brush()
								if (brushEl !== null) {
									brushEl.style.display = "block"
									brushEl.style.left = `${Num.ReducerMin.combine(a, b)}%`
									brushEl.style.width = `${Math.abs(Num.subtract(b, a))}%`
								}
								break
							}
						}
					}

					const onDragEnd = (event: PointerEvent) => {
						const d = state.drag
						if (d === null) return
						state.drag = null
						window.removeEventListener("pointermove", onDragMove)
						window.removeEventListener("pointerup", onDragEnd)
						window.removeEventListener("pointercancel", onDragEnd)
						trySync(() => element.releasePointerCapture(event.pointerId))
						hideElement(brush())
						element.style.cursor = ""
						if (d.type !== "reframe") return
						const frac = (clientX: number) =>
							clamp01(Num.divideUnsafe(Num.subtract(clientX, d.rect.left), d.rect.width))
						if (d.moved) {
							const a = frac(d.startX)
							const b = frac(event.clientX)
							Queue.offerUnsafe(queue, {
								startMs: Num.sum(
									d.domainStart,
									Num.multiply(Num.ReducerMin.combine(a, b), d.domainDuration),
								),
								endMs: Num.sum(
									d.domainStart,
									Num.multiply(Num.ReducerMax.combine(a, b), d.domainDuration),
								),
							})
						} else {
							const clickMs = Num.sum(
								d.domainStart,
								Num.multiply(frac(event.clientX), d.domainDuration),
							)
							const half = Num.divideUnsafe(Num.subtract(d.startEndMs, d.startStartMs), 2)
							Queue.offerUnsafe(queue, {
								startMs: Num.subtract(clickMs, half),
								endMs: Num.sum(clickMs, half),
							})
						}
					}

					const onPointerDown = (event: PointerEvent) => {
						if (event.button !== 0) return
						const coords = readMinimapCoords(element)
						const rect = element.getBoundingClientRect()
						if (coords === null || rect.width <= 0) return
						const start = clamp01(
							Num.divideUnsafe(
								Num.subtract(coords.vpStart, coords.domainStart),
								coords.domainDuration,
							),
						)
						const end = clamp01(
							Num.divideUnsafe(
								Num.subtract(coords.vpEnd, coords.domainStart),
								coords.domainDuration,
							),
						)
						const xFrac = clamp01(
							Num.divideUnsafe(Num.subtract(event.clientX, rect.left), rect.width),
						)
						const handleFrac = Num.divideUnsafe(HANDLE_HIT_PX, rect.width)
						const type = minimapHitTest(xFrac, start, end, handleFrac)
						state.drag = {
							type,
							startX: event.clientX,
							moved: false,
							startStartMs: Num.sum(
								coords.domainStart,
								Num.multiply(start, coords.domainDuration),
							),
							startEndMs: Num.sum(coords.domainStart, Num.multiply(end, coords.domainDuration)),
							domainStart: coords.domainStart,
							domainDuration: coords.domainDuration,
							rect,
						}
						trySync(() => element.setPointerCapture(event.pointerId))
						element.style.cursor = minimapCursorFor(type, true)
						hideElement(guide())
						event.preventDefault()
						window.addEventListener("pointermove", onDragMove)
						window.addEventListener("pointerup", onDragEnd)
						window.addEventListener("pointercancel", onDragEnd)
					}

					const onPointerMove = (event: PointerEvent) => {
						if (state.drag !== null) return
						const coords = readMinimapCoords(element)
						const rect = element.getBoundingClientRect()
						if (coords === null || rect.width <= 0) return
						const x = Num.subtract(event.clientX, rect.left)
						const frac = clamp01(Num.divideUnsafe(x, rect.width))
						const start = clamp01(
							Num.divideUnsafe(
								Num.subtract(coords.vpStart, coords.domainStart),
								coords.domainDuration,
							),
						)
						const end = clamp01(
							Num.divideUnsafe(
								Num.subtract(coords.vpEnd, coords.domainStart),
								coords.domainDuration,
							),
						)
						const handleFrac = Num.divideUnsafe(HANDLE_HIT_PX, rect.width)
						element.style.cursor = minimapCursorFor(
							minimapHitTest(frac, start, end, handleFrac),
							false,
						)
						const offsetMs = Num.subtract(
							Num.sum(coords.domainStart, Num.multiply(frac, coords.domainDuration)),
							coords.traceStart,
						)
						updateGuide(guide(), x, rect.width, offsetMs)
					}

					const onPointerLeave = () => {
						if (state.drag === null) hideElement(guide())
					}

					element.addEventListener("pointerdown", onPointerDown)
					element.addEventListener("pointermove", onPointerMove)
					element.addEventListener("pointerleave", onPointerLeave)
					return () => {
						element.removeEventListener("pointerdown", onPointerDown)
						element.removeEventListener("pointermove", onPointerMove)
						element.removeEventListener("pointerleave", onPointerLeave)
						window.removeEventListener("pointermove", onDragMove)
						window.removeEventListener("pointerup", onDragEnd)
						window.removeEventListener("pointercancel", onDragEnd)
					}
				}),
				(cleanup) => Effect.sync(cleanup),
			).pipe(Effect.flatMap(() => Effect.never)),
		),
)

export type TimelineInteractionEvent =
	| Readonly<{ _tag: "ZoomedToRange"; startMs: number; endMs: number }>
	| Readonly<{ _tag: "ZoomedAt"; anchorMs: number; factor: number }>
	| Readonly<{ _tag: "PannedByMs"; deltaMs: number }>

interface BodyCoords {
	readonly sidebarWidth: number
	readonly timelineWidth: number
	readonly vpStart: number
	readonly vpEnd: number
	readonly traceStart: number
}

const readBodyCoords = (body: HTMLElement, scroller: HTMLElement): BodyCoords | null => {
	const sidebarWidth = Number(body.dataset.sidebarWidth)
	const vpStart = Number(body.dataset.vpStart)
	const vpEnd = Number(body.dataset.vpEnd)
	const traceStart = Number(body.dataset.traceStart)
	const timelineWidth = Num.subtract(scroller.clientWidth, sidebarWidth)
	if (
		!Number.isFinite(sidebarWidth) ||
		!Number.isFinite(vpStart) ||
		!Number.isFinite(vpEnd) ||
		!Number.isFinite(traceStart) ||
		timelineWidth <= 0
	)
		return null
	return { sidebarWidth, timelineWidth, vpStart, vpEnd, traceStart }
}

const pxToMs = (px: number, left: number, width: number, startMs: number, endMs: number): number =>
	Num.sum(
		startMs,
		Num.multiply(Num.divideUnsafe(Num.subtract(px, left), width), Num.subtract(endMs, startMs)),
	)

/**
 * Timeline body gestures: drag to zoom-to-selection (with marquee), Shift+drag or middle-drag to
 * pan, Cmd/Ctrl+wheel to zoom at cursor, Shift/horizontal wheel to pan, and hover crosshair that
 * also feeds cursor-anchored W/S zoom.
 */
export const TrackTimelineInteractions = Mount.makeStream(
	"TrackTraceTimelineInteractions",
	{},
	(body: HTMLElement) =>
		Stream.callback<TimelineInteractionEvent>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const scroller = body.querySelector<HTMLElement>("[data-timeline-scroller]")
					if (scroller === null) return () => undefined
					const crosshair = () => body.querySelector<HTMLElement>("[data-timeline-crosshair]")
					const marquee = () => body.querySelector<HTMLElement>("[data-timeline-marquee]")

					interface BodyDrag {
						readonly mode: "pan" | "zoom"
						readonly startX: number
						lastX: number
						moved: boolean
						readonly bodyLeft: number
						readonly timelineLeft: number
						readonly timelineWidth: number
						readonly startStartMs: number
						readonly startEndMs: number
					}
					interface BodyDragState {
						drag: BodyDrag | null
						suppressClick: boolean
					}
					const state: BodyDragState = {
						drag: null,
						suppressClick: false,
					}

					const onCaptureClick = (event: MouseEvent) => {
						if (!state.suppressClick) return
						state.suppressClick = false
						if (event.target instanceof Node && scroller.contains(event.target)) {
							event.stopPropagation()
							event.preventDefault()
						}
					}

					const onDragMove = (event: PointerEvent) => {
						const d = state.drag
						if (d === null) return
						const px = Num.subtract(event.clientX, d.bodyLeft)
						if (!d.moved && Math.abs(Num.subtract(px, d.startX)) > DRAG_ZOOM_THRESHOLD_PX) {
							d.moved = true
							hideElement(crosshair())
							scroller.style.cursor = d.mode === "pan" ? "grabbing" : "crosshair"
						}
						if (!d.moved) return
						if (d.mode === "pan") {
							const deltaPx = Num.subtract(px, d.lastX)
							d.lastX = px
							const live = readBodyCoords(body, scroller)
							if (live === null) return
							const deltaMs = Num.multiply(
								-Num.divideUnsafe(deltaPx, d.timelineWidth),
								Num.subtract(live.vpEnd, live.vpStart),
							)
							Queue.offerUnsafe(queue, { _tag: "PannedByMs", deltaMs })
						} else {
							const lo = Num.ReducerMax.combine(
								d.timelineLeft,
								Num.ReducerMin.combine(d.startX, px),
							)
							const hi = Num.ReducerMin.combine(
								Num.sum(d.timelineLeft, d.timelineWidth),
								Num.ReducerMax.combine(d.startX, px),
							)
							const marqueeEl = marquee()
							if (marqueeEl !== null) {
								marqueeEl.style.display = "block"
								marqueeEl.style.left = `${lo}px`
								marqueeEl.style.width = `${Num.ReducerMax.combine(0, Num.subtract(hi, lo))}px`
							}
						}
					}

					const onDragEnd = (event: PointerEvent) => {
						const d = state.drag
						if (d === null) return
						state.drag = null
						window.removeEventListener("pointermove", onDragMove)
						window.removeEventListener("pointerup", onDragEnd)
						window.removeEventListener("pointercancel", onDragEnd)
						hideElement(marquee())
						scroller.style.cursor = ""
						if (!d.moved) return
						state.suppressClick = true
						if (d.mode === "zoom") {
							const px = Num.clamp(Num.subtract(event.clientX, d.bodyLeft), {
								minimum: d.timelineLeft,
								maximum: Num.sum(d.timelineLeft, d.timelineWidth),
							})
							const a = pxToMs(
								d.startX,
								d.timelineLeft,
								d.timelineWidth,
								d.startStartMs,
								d.startEndMs,
							)
							const b = pxToMs(
								px,
								d.timelineLeft,
								d.timelineWidth,
								d.startStartMs,
								d.startEndMs,
							)
							Queue.offerUnsafe(queue, {
								_tag: "ZoomedToRange",
								startMs: Num.ReducerMin.combine(a, b),
								endMs: Num.ReducerMax.combine(a, b),
							})
						}
					}

					const onPointerDown = (event: PointerEvent) => {
						state.suppressClick = false
						if (event.button !== 0 && event.button !== 1) return
						if (
							event.target instanceof Element &&
							event.target.closest("[data-toggle-span], [data-span-event], button") !== null
						)
							return
						const coords = readBodyCoords(body, scroller)
						if (coords === null) return
						const rect = scroller.getBoundingClientRect()
						const x = Num.subtract(event.clientX, rect.left)
						if (x < coords.sidebarWidth) return
						const mode = event.shiftKey || event.button === 1 ? "pan" : "zoom"
						if (event.button === 1) event.preventDefault()
						state.drag = {
							mode,
							startX: x,
							lastX: x,
							moved: false,
							bodyLeft: rect.left,
							timelineLeft: coords.sidebarWidth,
							timelineWidth: coords.timelineWidth,
							startStartMs: coords.vpStart,
							startEndMs: coords.vpEnd,
						}
						window.addEventListener("pointermove", onDragMove)
						window.addEventListener("pointerup", onDragEnd)
						window.addEventListener("pointercancel", onDragEnd)
					}

					const onPointerMove = (event: PointerEvent) => {
						if (state.drag !== null) return
						const coords = readBodyCoords(body, scroller)
						if (coords === null) return
						const rect = scroller.getBoundingClientRect()
						const x = Num.subtract(event.clientX, rect.left)
						if (Num.between(x, { minimum: coords.sidebarWidth, maximum: scroller.clientWidth })) {
							const frac = clamp01(
								Num.divideUnsafe(Num.subtract(x, coords.sidebarWidth), coords.timelineWidth),
							)
							const cursorMs = pxToMs(
								x,
								coords.sidebarWidth,
								coords.timelineWidth,
								coords.vpStart,
								coords.vpEnd,
							)
							body.dataset.cursorFrac = String(frac)
							updateGuide(
								crosshair(),
								x,
								scroller.clientWidth,
								Num.subtract(cursorMs, coords.traceStart),
							)
						} else {
							delete body.dataset.cursorFrac
							hideElement(crosshair())
						}
					}

					const onPointerLeave = () => {
						if (state.drag !== null) return
						delete body.dataset.cursorFrac
						hideElement(crosshair())
					}

					const onWheel = (event: WheelEvent) => {
						const coords = readBodyCoords(body, scroller)
						if (coords === null) return
						const rect = scroller.getBoundingClientRect()
						const x = Num.subtract(event.clientX, rect.left)
						if (x < coords.sidebarWidth) return
						if (event.ctrlKey || event.metaKey) {
							event.preventDefault()
							if (event.deltaY === 0) return
							const anchorMs = pxToMs(
								x,
								coords.sidebarWidth,
								coords.timelineWidth,
								coords.vpStart,
								coords.vpEnd,
							)
							const factor =
								event.deltaY < 0 ? WHEEL_ZOOM_FACTOR : Num.divideUnsafe(1, WHEEL_ZOOM_FACTOR)
							Queue.offerUnsafe(queue, { _tag: "ZoomedAt", anchorMs, factor })
						} else if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
							event.preventDefault()
							const delta = event.deltaX !== 0 ? event.deltaX : event.deltaY
							const deltaMs = Num.multiply(
								Num.divideUnsafe(delta, Num.ReducerMax.combine(1, coords.timelineWidth)),
								Num.subtract(coords.vpEnd, coords.vpStart),
							)
							Queue.offerUnsafe(queue, { _tag: "PannedByMs", deltaMs })
						}
					}

					// Capture on `window`, above Effect UI's capture-phase delegated root listener.
					window.addEventListener("click", onCaptureClick, { capture: true })
					scroller.addEventListener("pointerdown", onPointerDown)
					scroller.addEventListener("pointermove", onPointerMove)
					scroller.addEventListener("pointerleave", onPointerLeave)
					scroller.addEventListener("wheel", onWheel, { passive: false })
					return () => {
						window.removeEventListener("click", onCaptureClick, { capture: true })
						scroller.removeEventListener("pointerdown", onPointerDown)
						scroller.removeEventListener("pointermove", onPointerMove)
						scroller.removeEventListener("pointerleave", onPointerLeave)
						scroller.removeEventListener("wheel", onWheel)
						window.removeEventListener("pointermove", onDragMove)
						window.removeEventListener("pointerup", onDragEnd)
						window.removeEventListener("pointercancel", onDragEnd)
					}
				}),
				(cleanup) => Effect.sync(cleanup),
			).pipe(Effect.flatMap(() => Effect.never)),
		),
)
