// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The grid's DOM side: presses and keys on its grips and resize corners (one Mount per grid), and a
 * gesture's window listeners with the per-frame pointer step. As the Foldkit view's, with neutral events.
 */
import { Mount, UiSchema } from "effect/ui"
import { Effect, Queue, Stream, Schema } from "effect"
import { installGridFlip } from "./lib/grid-flip"

/** Shared by dashboard messages and the personal Overview grid. */
export const gridEventFields = {
	PressedGrip: { widgetId: Schema.String, clientX: Schema.Number, clientY: Schema.Number },
	PressedResizeHandle: { widgetId: Schema.String, clientX: Schema.Number, clientY: Schema.Number },
	/** One animation frame of a gesture: the pointer, and where the grid now sits (it scrolls). */
	MovedPointer: {
		clientX: Schema.Number,
		clientY: Schema.Number,
		gridLeft: Schema.Number,
		gridTop: Schema.Number,
	},
	ReleasedPointer: {},
	/** `pointercancel`, Escape or the window losing focus: the gesture ends where it began. */
	CancelledPointer: {},
	PressedGripKey: {
		widgetId: Schema.String,
		label: Schema.String,
		key: Schema.String,
		isShift: Schema.Boolean,
	},
	BlurredGrip: { widgetId: Schema.String },
}
export const GridInput = UiSchema.TaggedEnum(gridEventFields)
export type HandleEvent = Extract<typeof GridInput.Type, { widgetId: string }>
export type PointerEvent_ = Exclude<typeof GridInput.Type, HandleEvent>

/** This grid's own cell for an event target on one of its handles (`cellOf`). */
const handleCellOf = (container: Element, target: EventTarget | null, selector: string) => {
	if (!(target instanceof Element)) return null
	const handle = target.closest<HTMLElement>(selector)
	const cell = handle?.closest<HTMLElement>("[data-grid-item]")
	const widgetId = cell?.dataset.gridItem
	return handle == null || cell == null || cell.parentElement !== container || widgetId === undefined
		? null
		: { handle, widgetId }
}

const GRIP = ".widget-drag-handle"
const GRIP_KEYS = new Set([" ", "Enter", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"])

/**
 * A primary press on a grip or resize corner starts a gesture, default prevented so it neither selects
 * text nor moves focus. Grip keys drive the keyboard move, by whether a tile is picked up.
 */
export const WatchGridHandles = Mount.makeStream("WatchDashboardViewGridHandles", {}, (element: Element) =>
	Stream.callback<HandleEvent>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const session = { pickedUp: "" }
				const onKey = (event: Event) => {
					if (!(event instanceof KeyboardEvent)) return
					const target = handleCellOf(element, event.target, GRIP)
					if (target === null) return
					// A move the model ended (edit mode left, grip unmounted without a blur) frees the session.
					if (!element.hasAttribute("data-keyboard-moving")) session.pickedUp = ""
					const isPickKey = event.key === " " || event.key === "Enter"
					if (session.pickedUp === "" ? !isPickKey : session.pickedUp !== target.widgetId) return
					if (!GRIP_KEYS.has(event.key)) return
					event.preventDefault()
					if (session.pickedUp === "") session.pickedUp = target.widgetId
					else if (isPickKey || event.key === "Escape") session.pickedUp = ""
					Queue.offerUnsafe(queue, {
						_tag: "PressedGripKey",
						widgetId: target.widgetId,
						label: target.handle.dataset.gridLabel ?? "",
						key: event.key,
						isShift: event.shiftKey,
					})
				}
				const onBlur = (event: Event) => {
					if (!(event instanceof FocusEvent) || session.pickedUp === "") return
					const next = handleCellOf(element, event.relatedTarget, GRIP)
					if (next?.widgetId === session.pickedUp) return
					const widgetId = session.pickedUp
					session.pickedUp = ""
					Queue.offerUnsafe(queue, { _tag: "BlurredGrip", widgetId })
				}
				const onDown = (event: Event) => {
					if (
						!(event instanceof PointerEvent) ||
						event.button !== 0 ||
						!(event.target instanceof Element)
					)
						return
					const handle = event.target.closest(".widget-drag-handle, [data-grid-resize-handle]")
					const cell = handle?.closest<HTMLElement>("[data-grid-item]")
					const widgetId = cell?.dataset.gridItem
					if (
						handle == null ||
						cell == null ||
						cell.parentElement !== element ||
						widgetId === undefined
					)
						return
					event.preventDefault()
					const pressed = { widgetId, clientX: event.clientX, clientY: event.clientY }
					Queue.offerUnsafe(
						queue,
						handle.matches("[data-grid-resize-handle]")
							? { _tag: "PressedResizeHandle", ...pressed }
							: { _tag: "PressedGrip", ...pressed },
					)
				}
				element.addEventListener("pointerdown", onDown)
				element.addEventListener("keydown", onKey)
				element.addEventListener("focusout", onBlur)
				const removeFlip = element instanceof HTMLElement ? installGridFlip(element) : () => undefined
				return () => {
					removeFlip()
					element.removeEventListener("pointerdown", onDown)
					element.removeEventListener("keydown", onKey)
					element.removeEventListener("focusout", onBlur)
				}
			}),
			(detach) => Effect.sync(detach),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

/** Auto-scroll while the pointer is this close to the scroller's edge, this far per frame. */
const EDGE_PX = 50
const EDGE_STEP_PX = 12

const nearestScroller = (element: HTMLElement): HTMLElement => {
	const scrolling = (node: HTMLElement | null): HTMLElement | null => {
		if (node === null) return null
		const overflowY = getComputedStyle(node).overflowY
		return (overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight
			? node
			: scrolling(node.parentElement)
	}
	return (
		scrolling(element.parentElement) ??
		(document.scrollingElement instanceof HTMLElement
			? document.scrollingElement
			: document.documentElement)
	)
}

/** One step if the pointer is near the scroller's edge; whether it moved. */
const autoScroll = (scroller: HTMLElement, clientY: number): boolean => {
	const isDocument = scroller === document.scrollingElement || scroller === document.documentElement
	const top = isDocument ? 0 : scroller.getBoundingClientRect().top
	const bottom = isDocument ? window.innerHeight : scroller.getBoundingClientRect().bottom
	const before = scroller.scrollTop
	if (clientY < top + EDGE_PX) scroller.scrollTop -= EDGE_STEP_PX
	else if (clientY > bottom - EDGE_PX) scroller.scrollTop += EDGE_STEP_PX
	return scroller.scrollTop !== before
}

/**
 * The gesture's window listeners and its per-frame step: each frame auto-scrolls if the pointer
 * is near the edge and reports the pointer with the grid's position, so the tile stays under it.
 */
export const pointerEvents = (widgetId: string): Stream.Stream<PointerEvent_> =>
	Stream.callback<PointerEvent_>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				// The gesture's own grid: a sectioned board has one per container.
				const grid =
					document
						.querySelector<HTMLElement>(`[data-grid-item="${CSS.escape(widgetId)}"]`)
						?.closest<HTMLElement>("[data-dashboard-grid]") ?? null
				const scroller = grid === null ? null : nearestScroller(grid)
				const pointer = { x: 0, y: 0, frame: 0 }
				const step = () => {
					pointer.frame = 0
					if (grid === null) return
					const isScrolled = scroller !== null && autoScroll(scroller, pointer.y)
					const rect = grid.getBoundingClientRect()
					Queue.offerUnsafe(queue, {
						_tag: "MovedPointer",
						clientX: pointer.x,
						clientY: pointer.y,
						gridLeft: rect.left,
						gridTop: rect.top,
					})
					if (isScrolled) pointer.frame = requestAnimationFrame(step)
				}
				const onMove = (event: PointerEvent) => {
					// No button held: the release came before these listeners attached (a quick tap).
					if (event.buttons === 0) {
						Queue.offerUnsafe(queue, { _tag: "ReleasedPointer" })
						return
					}
					pointer.x = event.clientX
					pointer.y = event.clientY
					if (pointer.frame === 0) pointer.frame = requestAnimationFrame(step)
				}
				const onUp = () => Queue.offerUnsafe(queue, { _tag: "ReleasedPointer" })
				const onCancel = () => Queue.offerUnsafe(queue, { _tag: "CancelledPointer" })
				// Switching windows mid-drag: the release would land elsewhere, so the tile goes back.
				const onWindowBlur = () => Queue.offerUnsafe(queue, { _tag: "CancelledPointer" })
				const onKey = (event: KeyboardEvent) => {
					if (event.key !== "Escape") return
					event.preventDefault()
					Queue.offerUnsafe(queue, { _tag: "CancelledPointer" })
				}
				window.addEventListener("pointermove", onMove)
				window.addEventListener("pointerup", onUp)
				window.addEventListener("pointercancel", onCancel)
				window.addEventListener("keydown", onKey)
				window.addEventListener("blur", onWindowBlur)
				return () => {
					cancelAnimationFrame(pointer.frame)
					window.removeEventListener("pointermove", onMove)
					window.removeEventListener("pointerup", onUp)
					window.removeEventListener("pointercancel", onCancel)
					window.removeEventListener("keydown", onKey)
					window.removeEventListener("blur", onWindowBlur)
				}
			}),
			(detach) => Effect.sync(detach),
		).pipe(Effect.flatMap(() => Effect.never)),
	)

/** The canvas width now and on every resize: the grid tier follows it. */
export const MeasureViewGrid = Mount.makeStream("MeasureDashboardViewGrid", {}, (element: Element) =>
	Stream.callback<number>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				Queue.offerUnsafe(queue, Math.round(element.getBoundingClientRect().width))
				const observer = new ResizeObserver((entries) => {
					const entry = entries.at(-1)
					if (entry !== undefined) Queue.offerUnsafe(queue, Math.round(entry.contentRect.width))
				})
				observer.observe(element)
				return observer
			}),
			(observer) => Effect.sync(() => observer.disconnect()),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)
