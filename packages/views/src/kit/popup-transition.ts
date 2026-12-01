// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Renderer } from "@effect/ui"
import { HtmlCommand } from "@effect/ui/html"
import { Schema } from "effect"

// Base UI's transition status for an anchored popup (Effect UI), as `../ui/overlay/transition` keeps
// it on a Foldkit Animation: `data-starting-style` on the first frame of an open, `data-ending-style`
// while it closes, `data-open` / `data-closed` throughout. Shared by the menu family's popups.

export const TransitionState = Schema.Literals([
	"Idle",
	"EnterStart",
	"EnterAnimating",
	"LeaveStart",
	"LeaveAnimating",
])
export type TransitionState = typeof TransitionState.Type

/** The fields a popup's Model spreads in. */
export const PopupTransition = {
	isOpen: Schema.Boolean,
	transition: TransitionState,
	transitionGeneration: Schema.Finite,
}
const PopupTransitionSchema = Schema.Struct(PopupTransition)
export type PopupTransition = typeof PopupTransitionSchema.Type

export const initTransition = (isOpen: boolean): PopupTransition => ({
	isOpen,
	transition: "Idle",
	transitionGeneration: 0,
})

export const isLeaving = (transition: TransitionState): boolean =>
	transition === "LeaveStart" || transition === "LeaveAnimating"

/** Rendered while open or while its exit transition runs. */
export const isMounted = (model: PopupTransition): boolean => model.isOpen || isLeaving(model.transition)

/** `stateAttributes` as a record for `.attrs(...)`. */
export const stateAttributes = (model: PopupTransition): Readonly<Record<string, string | undefined>> => ({
	"data-open": model.isOpen ? "" : undefined,
	"data-closed": model.isOpen ? undefined : "",
	"data-starting-style": model.transition === "EnterStart" ? "" : undefined,
	"data-ending-style": isLeaving(model.transition) ? "" : undefined,
})

/** Opens: the enter starts on the next paint. Unchanged when already open. */
export const openTransition = <A extends PopupTransition>(model: A): A =>
	model.isOpen
		? model
		: {
				...model,
				isOpen: true,
				transition: "EnterStart",
				transitionGeneration: model.transitionGeneration + 1,
			}

/** Closes: the exit starts on the next paint and keeps the popup rendered until it settles. */
export const closeTransition = <A extends PopupTransition>(model: A): A =>
	!model.isOpen || isLeaving(model.transition)
		? model
		: {
				...model,
				isOpen: false,
				transition: "LeaveStart",
				transitionGeneration: model.transitionGeneration + 1,
			}

/** Whether `next` started a transition `before` was not in: it then waits for a paint. */
export const startedTransition = (before: PopupTransition, next: PopupTransition): boolean =>
	before.transitionGeneration !== next.transitionGeneration

/** The wait for the start style to paint. */
export const waitForPaint = <Msg>(generation: number, toMessage: (generation: number) => Msg) =>
	HtmlCommand.waitForPaint(() => toMessage(generation))

/** After the paint: the transition runs; the popup's animations then settle it. */
export const paintedTransition = <A extends PopupTransition>(model: A, generation: number): A =>
	generation !== model.transitionGeneration
		? model
		: model.transition === "EnterStart"
			? { ...model, transition: "EnterAnimating" }
			: model.transition === "LeaveStart"
				? { ...model, transition: "LeaveAnimating" }
				: model

/** The wait for the popup's running transition. */
export const waitForSettle = <N extends Element, Msg>(
	popup: Renderer.Ref<N>,
	generation: number,
	toMessage: (generation: number) => Msg,
) => HtmlCommand.waitForAnimations(popup, () => toMessage(generation))

export const settledTransition = <A extends PopupTransition>(model: A, generation: number): A =>
	generation !== model.transitionGeneration ||
	(model.transition !== "EnterAnimating" && model.transition !== "LeaveAnimating")
		? model
		: { ...model, transition: "Idle" }
