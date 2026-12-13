import { Number as Num, Array as Arr, Effect, Option, Queue, Schema, Stream } from "effect"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { type Hsv, hexToHsv, hsvToHex, normalizeHex } from "./color-hsv"
import { anchorPosition, positionDefaults } from "./overlay/position"

// Framework-free state, ids and helpers the Effect UI kit reads.

// `ColorPicker`: a swatch that opens a picker for a `#rrggbb` colour. The popup is a native
// `popover`, so the browser owns open, close, Escape and presses outside; the Mount owns the
// picker's HSV (a grey keeps the hue it came from), the drags, the arrow keys and the hex field.

export const triggerIdOf = (id: string): string => `${id}-trigger`
export const popupIdOf = (id: string): string => `${id}-popup`

/** What the picker's Mount sends: once when mounted, then each picked colour. */
export const ColorPickerMessage = /* @__PURE__ */ defineMessageUnion({
	CompletedMountColorPicker: {},
	PickedColor: { hex: Schema.String },
})
export type ColorPickerMessage = typeof ColorPickerMessage.Type

const hueHex = (hue: number): string => hsvToHex({ hue, saturation: 1, value: 1 })
export const WHITE = hsvToHex({ hue: 0, saturation: 0, value: 1 })
const BLACK = hsvToHex({ hue: 0, saturation: 0, value: 0 })
export const HUE_RAIL = `linear-gradient(to right, ${Arr.join(Arr.map([0, 60, 120, 180, 240, 300, 360], hueHex), ", ")})`
export const AREA = `linear-gradient(to top, ${BLACK}, transparent), linear-gradient(to right, ${WHITE}, var(--color-picker-hue))`

const clampUnit = (value: number): number => Num.ReducerMin.combine(1, Num.ReducerMax.combine(0, value))

/** Where a pointer sits across `element`, 0 to 1 on each axis. */
const ratioAt = (element: Element, event: PointerEvent): Readonly<{ x: number; y: number }> => {
	const rect = element.getBoundingClientRect()
	return {
		x:
			rect.width === 0
				? 0
				: clampUnit(Num.divideUnsafe(Num.subtract(event.clientX, rect.left), rect.width)),
		y:
			rect.height === 0
				? 0
				: clampUnit(Num.divideUnsafe(Num.subtract(event.clientY, rect.top), rect.height)),
	}
}

/** The saturation/value square's arrow keys: one percent a press, ten with Shift. */
const areaKey = (hsv: Hsv, key: string, isShift: boolean): Option.Option<Hsv> => {
	const step = isShift ? 0.1 : 0.01
	switch (key) {
		case "ArrowLeft":
			return Option.some({ ...hsv, saturation: clampUnit(Num.subtract(hsv.saturation, step)) })
		case "ArrowRight":
			return Option.some({ ...hsv, saturation: clampUnit(Num.sum(hsv.saturation, step)) })
		case "ArrowUp":
			return Option.some({ ...hsv, value: clampUnit(Num.sum(hsv.value, step)) })
		case "ArrowDown":
			return Option.some({ ...hsv, value: clampUnit(Num.subtract(hsv.value, step)) })
		default:
			return Option.none()
	}
}

/** The hue slider's keys: one degree a press, ten with Shift, Home and End for its ends. */
const hueKey = (hsv: Hsv, key: string, isShift: boolean): Option.Option<Hsv> => {
	const step = isShift ? 10 : 1
	const at = (hue: number) =>
		Option.some({ ...hsv, hue: Num.ReducerMin.combine(360, Num.ReducerMax.combine(0, hue)) })
	switch (key) {
		case "ArrowLeft":
		case "ArrowDown":
			return at(Num.subtract(hsv.hue, step))
		case "ArrowRight":
		case "ArrowUp":
			return at(Num.sum(hsv.hue, step))
		case "Home":
			return at(0)
		case "End":
			return at(360)
		default:
			return Option.none()
	}
}

/** The picked colour as HSV (a grey keeps its hue) and hex, and the frame a pick waits for. */
type PickerState = { hsv: Hsv; hex: string; frame: number }

/** Listens until the returned release runs. */
const on = <K extends keyof HTMLElementEventMap>(
	target: HTMLElement,
	type: K,
	listener: (event: HTMLElementEventMap[K]) => void,
): (() => void) => {
	target.addEventListener(type, listener)
	return () => target.removeEventListener(type, listener)
}

/** The picker's own state and input: drags, keys, the hex field and presets. Emits once a frame. */
const picks = (popup: HTMLElement, triggerId: string): Stream.Stream<ColorPickerMessage> =>
	Stream.callback<ColorPickerMessage>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const area = popup.querySelector("[data-slot=color-picker-area]")
				const hue = popup.querySelector("[data-slot=color-picker-hue]")
				const field = popup.querySelector("[data-slot=color-picker-hex] input")
				if (!(area instanceof HTMLElement) || !(hue instanceof HTMLElement)) return () => undefined
				const hexField = field instanceof HTMLInputElement ? field : null
				const state: PickerState = {
					hsv: { hue: 0, saturation: 0, value: 0 },
					hex: "",
					frame: 0,
				}
				const paint = () => {
					popup.style.setProperty("--color-picker-hue", hueHex(state.hsv.hue))
					popup.style.setProperty("--color-picker-color", state.hex)
					popup.style.setProperty("--color-picker-x", `${Num.multiply(state.hsv.saturation, 100)}%`)
					popup.style.setProperty(
						"--color-picker-y",
						`${Num.multiply(Num.subtract(1, state.hsv.value), 100)}%`,
					)
					popup.style.setProperty(
						"--color-picker-hue-x",
						`${Num.multiply(Num.divideUnsafe(state.hsv.hue, 360), 100)}%`,
					)
					// The number is the horizontal axis (saturation); the text names both axes.
					area.setAttribute(
						"aria-valuenow",
						String(Num.round(Num.multiply(state.hsv.saturation, 100), 0)),
					)
					area.setAttribute(
						"aria-valuetext",
						`Saturation ${Num.round(Num.multiply(state.hsv.saturation, 100), 0)}%, brightness ${Num.round(Num.multiply(state.hsv.value, 100), 0)}%`,
					)
					hue.setAttribute("aria-valuenow", String(Num.round(state.hsv.hue, 0)))
					if (hexField !== null && document.activeElement !== hexField) hexField.value = state.hex
				}
				/** The picked colour from the page's `value`; the same colour keeps the hue it had. */
				const syncFromValue = () => {
					const value = popup.getAttribute("data-value") ?? ""
					if (Option.contains(normalizeHex(value), state.hex)) return paint()
					Option.map(hexToHsv(value, state.hsv), (hsv) => {
						state.hsv = hsv
						state.hex = hsvToHex(hsv)
					})
					paint()
				}
				const emit = () => {
					if (state.frame !== 0) return
					state.frame = requestAnimationFrame(() => {
						state.frame = 0
						Queue.offerUnsafe(queue, ColorPickerMessage.PickedColor({ hex: state.hex }))
					})
				}
				const pick = (hsv: Hsv) => {
					state.hsv = hsv
					state.hex = hsvToHex(hsv)
					paint()
					emit()
				}
				const pickHex = (text: string) =>
					Option.map(hexToHsv(text, state.hsv), (hsv) => {
						state.hsv = hsv
						state.hex = Option.getOrElse(normalizeHex(text), () => hsvToHex(hsv))
						paint()
						emit()
					})
				const pickArea = (event: PointerEvent) => {
					const { x, y } = ratioAt(area, event)
					pick({ ...state.hsv, saturation: x, value: Num.subtract(1, y) })
				}
				const pickHue = (event: PointerEvent) =>
					pick({ ...state.hsv, hue: Num.multiply(ratioAt(hue, event).x, 360) })
				const dragging = (target: HTMLElement, onPoint: (event: PointerEvent) => void) => ({
					down: (event: PointerEvent) => {
						if (event.button !== 0) return
						event.preventDefault()
						target.setPointerCapture(event.pointerId)
						target.focus()
						onPoint(event)
					},
					move: (event: PointerEvent) => {
						if (target.hasPointerCapture(event.pointerId)) onPoint(event)
					},
				})
				const areaDrag = dragging(area, pickArea)
				const hueDrag = dragging(hue, pickHue)
				const keyed =
					(step: (hsv: Hsv, key: string, isShift: boolean) => Option.Option<Hsv>) =>
					(event: KeyboardEvent) =>
						Option.map(step(state.hsv, event.key, event.shiftKey), (hsv) => {
							event.preventDefault()
							pick(hsv)
						})
				const onAreaKey = keyed(areaKey)
				const onHueKey = keyed(hueKey)
				const onFieldInput = () => {
					if (hexField !== null) pickHex(hexField.value)
				}
				const onFieldChange = () => {
					if (hexField !== null) hexField.value = state.hex
				}
				const onFieldKey = (event: KeyboardEvent) => {
					// Enter commits the field instead of submitting a surrounding form.
					if (event.key === "Enter") {
						event.preventDefault()
						onFieldChange()
					}
				}
				const onPresetClick = (event: MouseEvent) => {
					const preset =
						event.target instanceof Element
							? event.target.closest("[data-color-picker-preset]")
							: null
					const color = preset?.getAttribute("data-color-picker-preset")
					if (color != null) pickHex(color)
				}
				// Escape closes the picker only: a surrounding sheet or dialog keeps its own Escape.
				const onPopupKey = (event: KeyboardEvent) => {
					if (event.key !== "Escape") return
					event.preventDefault()
					event.stopPropagation()
					popup.hidePopover()
					document.getElementById(triggerId)?.focus()
				}
				const onBeforeToggle = () => {
					if (!popup.matches(":popover-open")) syncFromValue()
				}
				syncFromValue()
				const releases = [
					on(area, "pointerdown", areaDrag.down),
					on(area, "pointermove", areaDrag.move),
					on(area, "keydown", onAreaKey),
					on(hue, "pointerdown", hueDrag.down),
					on(hue, "pointermove", hueDrag.move),
					on(hue, "keydown", onHueKey),
					...(hexField === null
						? []
						: [
								on(hexField, "input", onFieldInput),
								on(hexField, "change", onFieldChange),
								on(hexField, "keydown", onFieldKey),
							]),
					on(popup, "click", onPresetClick),
					on(popup, "keydown", onPopupKey),
					on(popup, "beforetoggle", onBeforeToggle),
				]
				return () => {
					cancelAnimationFrame(state.frame)
					for (const release of releases) release()
				}
			}),
			(release) => Effect.sync(release),
		).pipe(Effect.andThen(Effect.never)),
	)

/** Whether the popup is open, on every toggle. */
const openings = (popup: HTMLElement): Stream.Stream<boolean> =>
	Stream.callback<boolean>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const onToggle = () => Queue.offerUnsafe(queue, popup.matches(":popover-open"))
				popup.addEventListener("toggle", onToggle)
				return onToggle
			}),
			(onToggle) => Effect.sync(() => popup.removeEventListener("toggle", onToggle)),
		).pipe(Effect.andThen(Effect.never)),
	)

/** The picker popup's work: its drags, keys, hex field and presets, and its placement under the swatch while open. */
export const colorPickerInput = (
	popup: HTMLElement,
	triggerId: string,
): Stream.Stream<ColorPickerMessage> => {
	const placement = openings(popup).pipe(
		Stream.switchMap((isOpen) =>
			isOpen
				? anchorPosition(popup, {
						...positionDefaults,
						anchor: { _tag: "Element", id: triggerId },
						side: "bottom",
						align: "start",
						sideOffset: 4,
						positionMethod: "fixed",
					}).pipe(Stream.drain)
				: Stream.empty,
		),
	)
	return Stream.merge(picks(popup, triggerId), placement)
}

export const TRIGGER =
	"relative size-8 shrink-0 cursor-pointer rounded-sm border bg-transparent p-0.5 outline-none hover:border-border-strong active:border-border-strong focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
export const POPUP =
	"inset-auto m-0 w-60 origin-top-left overflow-visible rounded-lg border bg-popover p-3 text-popover-foreground shadow-popup outline-none transition-[opacity,scale] duration-100 starting:scale-98 starting:opacity-0"
export const PRESET =
	"relative size-5 cursor-pointer rounded-xs border outline-none after:absolute after:-inset-1 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:border-border-strong active:border-border-strong focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
export const SLIDER_FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring"
export const THUMB =
	"pointer-events-none absolute size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 shadow-raised"
