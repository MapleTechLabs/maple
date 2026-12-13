import { Array, Effect, Number, Option, Queue, Schema, Stream } from "effect"
import { defineMessageUnion } from "@maple/views/data/tagged-union"

// Framework-free state, ids and helpers the Effect UI kit reads.

/**
 * `Resizable`: panels split by drag handles, sizes in percent of the group. Dragging a handle moves
 * the boundary between its two panels; arrows move it by 5, Home and End to the ends.
 */

export const Orientation = Schema.Literals(["horizontal", "vertical"])
export type Orientation = typeof Orientation.Type

export const Drag = Schema.Struct({ handleIndex: Schema.Number, startLayout: Schema.Array(Schema.Number) })

export const Model = Schema.Struct({
	id: Schema.String,
	orientation: Orientation,
	/** Panel sizes in percent, summing to 100 (`defaultSize`). */
	layout: Schema.Array(Schema.Number),
	drag: Schema.NullOr(Drag),
	focusedHandle: Schema.NullOr(Schema.Number),
})
export type Model = typeof Model.Type

const KEYBOARD_STEP = 5

export const panelId = (id: string, index: number): string => `${id}-panel-${index}`
export const handleId = (id: string, index: number): string => `${id}-handle-${index}`

export const init = (id: string, orientation: Orientation, layout: ReadonlyArray<number>): Model => ({
	id,
	orientation,
	layout,
	drag: null,
	focusedHandle: null,
})

export const Message = /* @__PURE__ */ defineMessageUnion({
	StartedDrag: { handleIndex: Schema.Number },
	Dragged: { deltaPercent: Schema.Number },
	EndedDrag: {},
	PressedHandleKey: { handleIndex: Schema.Number, key: Schema.String },
	FocusedHandle: { handleIndex: Schema.Number },
	BlurredHandle: {},
})
export type Message = typeof Message.Type

/** The library's `parseFloat(toFixed(3))` precision. */
const precise = (value: number): number => parseFloat(value.toFixed(3))

/** Moves the boundary after panel `handleIndex` by `delta` percent, within the pair's total. */
export const resize = (
	layout: ReadonlyArray<number>,
	handleIndex: number,
	delta: number,
): ReadonlyArray<number> => {
	const before = layout[handleIndex]
	const after = layout[Number.increment(handleIndex)]
	if (before === undefined || after === undefined) return layout
	const total = Number.sum(before, after)
	const next = precise(Number.clamp(Number.sum(before, delta), { minimum: 0, maximum: total }))
	return Array.map(layout, (size, index) =>
		index === handleIndex
			? next
			: index === Number.increment(handleIndex)
				? precise(Number.subtract(total, next))
				: size,
	)
}

const keyDelta = (orientation: Orientation, key: string): Option.Option<number> => {
	if (key === "Home") return Option.some(-100)
	if (key === "End") return Option.some(100)
	const [decrease, increase] =
		orientation === "horizontal" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"]
	return key === decrease
		? Option.some(-KEYBOARD_STEP)
		: key === increase
			? Option.some(KEYBOARD_STEP)
			: Option.none()
}

export const update = (model: Model, message: Message): Readonly<{ model: Model }> =>
	Message.match<Readonly<{ model: Model }>>(message, {
		StartedDrag: ({ handleIndex }) => ({
			model: { ...model, drag: { handleIndex, startLayout: model.layout } },
		}),
		Dragged: ({ deltaPercent }) =>
			model.drag === null
				? { model }
				: {
						model: {
							...model,
							layout: resize(model.drag.startLayout, model.drag.handleIndex, deltaPercent),
						},
					},
		EndedDrag: () => ({ model: { ...model, drag: null } }),
		PressedHandleKey: ({ handleIndex, key }) =>
			Option.match(keyDelta(model.orientation, key), {
				onNone: () => ({ model }),
				onSome: (delta) => ({
					model: { ...model, layout: resize(model.layout, handleIndex, delta) },
				}),
			}),
		FocusedHandle: ({ handleIndex }) => ({ model: { ...model, focusedHandle: handleIndex } }),
		BlurredHandle: () => ({ model: { ...model, focusedHandle: null } }),
	})

export type DragMessage =
	| ReturnType<typeof Message.StartedDrag>
	| ReturnType<typeof Message.Dragged>
	| ReturnType<typeof Message.EndedDrag>

/** This group's own handles (a nested group's handles are its own). */
const ownHandles = (group: Element): ReadonlyArray<Element> =>
	Array.filter(Array.fromIterable(group.children), (child) => child.hasAttribute("data-separator"))

/**
 * Pointer drags on the group's handles: the press reports the handle, each move the percent
 * moved along the group's axis since the press, the release the end.
 */
export const resizeDrags = (element: Element, orientation: Orientation): Stream.Stream<DragMessage> =>
	Stream.callback<DragMessage>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const isHorizontal = orientation === "horizontal"
				const drag = { start: 0, size: 1, isActive: false }
				const onMove = (event: PointerEvent) => {
					if (!drag.isActive) return
					const position = isHorizontal ? event.clientX : event.clientY
					Queue.offerUnsafe(
						queue,
						Message.Dragged({
							deltaPercent: Number.multiply(
								Number.divideUnsafe(Number.subtract(position, drag.start), drag.size),
								100,
							),
						}),
					)
				}
				const onUp = () => {
					if (!drag.isActive) return
					drag.isActive = false
					Queue.offerUnsafe(queue, Message.EndedDrag())
				}
				const onDown = (event: Event) => {
					if (!(event instanceof PointerEvent)) return
					const handle =
						event.target instanceof Element ? event.target.closest("[data-separator]") : null
					const handleIndex = handle === null ? -1 : ownHandles(element).indexOf(handle)
					if (handleIndex === -1) return
					const box = element.getBoundingClientRect()
					drag.start = isHorizontal ? event.clientX : event.clientY
					drag.size = Number.ReducerMax.combine(1, isHorizontal ? box.width : box.height)
					drag.isActive = true
					event.preventDefault()
					Queue.offerUnsafe(queue, Message.StartedDrag({ handleIndex }))
				}
				element.addEventListener("pointerdown", onDown)
				document.addEventListener("pointermove", onMove)
				document.addEventListener("pointerup", onUp)
				return () => {
					element.removeEventListener("pointerdown", onDown)
					document.removeEventListener("pointermove", onMove)
					document.removeEventListener("pointerup", onUp)
				}
			}),
			(stop) => Effect.sync(stop),
		).pipe(Effect.andThen(Effect.never)),
	)

export const HANDLE_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"])
