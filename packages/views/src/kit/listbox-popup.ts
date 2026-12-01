// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Effect, Option, Schema, Stream } from "effect"
import { type AnchoredEvent, type AnchoredOptions, outsidePresses } from "../ui/overlay/anchored"
import { lockBodyScroll, manageFocus, markOutside } from "../ui/overlay/portal"
import { Align, anchorPosition, Side } from "../ui/overlay/position"
import { SR_ONLY_STYLE } from "../ui/overlay/transition"
import { styleText } from "./style-text"

// What Select and Combobox share for their popup list: Base UI's transition status as a phase,
// its data attributes, the focus guards, and the anchored mount body drawn in place.

/**
 * Base UI's transition status: `starting` is the first frame of an open (`data-starting-style`),
 * `ending` the exit transition (`data-ending-style`), during which the popup stays drawn.
 */
export const PopupPhase = Schema.Literals(["closed", "starting", "open", "ending"])
export type PopupPhase = typeof PopupPhase.Type

/** The popup fields a listbox Model holds: phase, the transition's generation, the rendered placement. */
export const PopupFields = {
	phase: PopupPhase,
	generation: Schema.Finite,
	side: Side,
	align: Align,
}

export type PopupView = Readonly<{ id: string; phase: PopupPhase; side: Side; align: Align }>

export const isPopupOpen = (phase: PopupPhase): boolean => phase === "starting" || phase === "open"

/** Drawn while open or while its exit transition runs. */
export const isPopupMounted = (phase: PopupPhase): boolean => phase !== "closed"

/** `data-open` / `data-closed` throughout, `data-starting-style` and `data-ending-style` in the transitions. */
export const stateAttributes = (phase: PopupPhase): Readonly<Record<string, string | undefined>> => ({
	"data-open": isPopupOpen(phase) ? "" : undefined,
	"data-closed": isPopupOpen(phase) ? undefined : "",
	"data-starting-style": phase === "starting" ? "" : undefined,
	"data-ending-style": phase === "ending" ? "" : undefined,
})

/** The open fields: the enter transition starts on the next generation. */
export const opening = (model: Readonly<{ phase: PopupPhase; generation: number }>) =>
	isPopupOpen(model.phase) ? undefined : { phase: "starting" as const, generation: model.generation + 1 }

/** The close fields: the exit transition starts on the next generation. */
export const closing = (model: Readonly<{ phase: PopupPhase; generation: number }>) =>
	isPopupOpen(model.phase) ? { phase: "ending" as const, generation: model.generation + 1 } : undefined

export const SR_ONLY_STYLE_TEXT = styleText(SR_ONLY_STYLE)

/** Base UI's `FocusGuard`: a visually hidden tabbable span that wraps focus at a popup's edges. */
export const FocusGuard = <M>(h: Html.H<M>, type: "inside" | "outside") =>
	h.span.attrs({
		"aria-hidden": "true",
		"data-base-ui-focus-guard": "",
		"data-type": type,
		style: SR_ONLY_STYLE_TEXT,
		tabindex: "0",
	})

/**
 * `anchoredPopup` without the move to `<body>`: Effect UI patches the nodes where it drew them, so a
 * moved portal breaks its next insert. The positioner is placed `fixed` in place instead.
 */
export const anchoredInPlace = (root: Element, options: AnchoredOptions): Stream.Stream<AnchoredEvent> =>
	Stream.unwrap(
		Effect.gen(function* () {
			if (Option.isSome(options.markOutside)) yield* markOutside(root, options.markOutside.value)
			if (options.lockScroll) yield* lockBodyScroll
			const positioner = root.querySelector(options.positionerSelector)
			const popup = root.querySelector(options.popupSelector)
			const mounted: AnchoredEvent = { _tag: "Mounted" }
			if (!(positioner instanceof HTMLElement) || !(popup instanceof HTMLElement)) {
				return Stream.make(mounted)
			}
			if (Option.isSome(options.focus)) yield* manageFocus(popup, options.focus.value)
			const { afterPlace, placeInstead } = options
			const placements = anchorPosition(
				positioner,
				{ ...options.config, positionMethod: "fixed" },
				(placed, side) => afterPlace?.(placed, popup, side),
				(placed) => placeInstead?.(placed, popup) ?? false,
			).pipe(Stream.map((placed): AnchoredEvent => ({ _tag: "Placed", placed })))
			return Stream.concat(
				Stream.make(mounted),
				Stream.merge(placements, outsidePresses(root, options.insideSelectors)),
			)
		}),
	)
