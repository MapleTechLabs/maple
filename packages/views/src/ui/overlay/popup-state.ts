import * as Animation from "@foldkit/ui/animation"
import { Effect, Option, Queue, Schema, Stream } from "effect"
import { Command, Dom, Update } from "foldkit"
import { Align, Side } from "./position"

/**
 * Open state shared by every anchored popup's Model: open flag, Base UI transition status and
 * the side and alignment the positioner rendered on (after any flip).
 */
export const PopupState = Schema.Struct({
	id: Schema.String,
	isOpen: Schema.Boolean,
	animation: Animation.Model,
	side: Side,
	align: Align,
})
export type PopupState = typeof PopupState.Type

export const popupId = (id: string): string => `${id}-popup`
export const triggerId = (id: string): string => `${id}-trigger`
export const portalId = (id: string): string => `${id}-portal`

/**
 * Escape on a hover-opened popup's trigger stops there while the trigger is marked
 * `data-popup-open`, so an enclosing dialog stays open (`containEscape` for the trigger).
 */
export const containTriggerEscape = (triggerElementId: string): Stream.Stream<never> =>
	Stream.callback<never>(() =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const trigger = document.getElementById(triggerElementId)
				const onKeyDown = (event: KeyboardEvent) => {
					if (event.key === "Escape" && trigger?.hasAttribute("data-popup-open") === true) {
						event.stopPropagation()
					}
				}
				trigger?.addEventListener("keydown", onKeyDown)
				return { trigger, onKeyDown }
			}),
			({ trigger, onKeyDown }) => Effect.sync(() => trigger?.removeEventListener("keydown", onKeyDown)),
		).pipe(Effect.andThen(Effect.never)),
	)

/**
 * Escape anywhere in `document`, for a hover popup's life: Base UI dismisses a tooltip from the
 * document, so one the pointer opened closes too, not only one whose trigger holds focus.
 */
export const documentEscapes = (document: Document): Stream.Stream<void> =>
	Stream.callback<void>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const onKeyDown = (event: KeyboardEvent) => {
					if (event.key === "Escape") Queue.offerUnsafe(queue, undefined)
				}
				document.addEventListener("keydown", onKeyDown)
				return onKeyDown
			}),
			(onKeyDown) => Effect.sync(() => document.removeEventListener("keydown", onKeyDown)),
		).pipe(Effect.andThen(Effect.never)),
	)

export const initPopup = (
	id: string,
	options: Readonly<{ isOpen?: boolean | undefined; side: Side; align: Align }>,
): PopupState => ({
	id,
	isOpen: options.isOpen ?? false,
	animation: Animation.init({ id: popupId(id), isShowing: options.isOpen ?? false }),
	side: options.side,
	align: options.align,
})

/**
 * Lifts the Animation transition into a component whose Model embeds `PopupState` fields and
 * whose Message has `GotAnimationMessage`: show/hide on open/close, wait for the exit transition.
 * `exitSelector` names the element that carries the exit transition when it is not the popup.
 */
export const makeTransition = <Model extends PopupState, Message>(
	toParentMessage: (message: Animation.Message) => Message,
	commandName: string,
	exitSelector: (id: string) => string = (id) => `#${CSS.escape(popupId(id))}`,
) => {
	const WaitForExit = Command.define(commandName, {
		args: { id: Schema.String, generation: Schema.Number },
		messages: [Animation.Message.EndedAnimation],
		execute: ({ id, generation }) =>
			Dom.waitForAnimationSettled(exitSelector(id)).pipe(
				Effect.as(Animation.Message.EndedAnimation({ generation })),
			),
	})
	const fold = {
		read: (model: Model) => Option.some(model.animation),
		write: (model: Model, animation: Animation.Model): Model => ({ ...model, animation }),
		toParentMessage,
	}
	const foldAnimation = Update.foldChild({
		...fold,
		update: Animation.update,
		foldOutMessage: Animation.OutMessage.match<Update.Step<Model, Message>>({
			StartedLeaveAnimating:
				({ generation }) =>
				(model) => ({
					model,
					commands: [
						Command.mapMessage(WaitForExit({ id: model.id, generation }), toParentMessage),
					],
				}),
			TransitionedOut: () => (model) => ({ model }),
		}),
	})
	const show = Update.foldChildStep({ ...fold, update: Animation.show })
	const hide = Update.foldChildStep({ ...fold, update: Animation.hide })
	return {
		WaitForExit,
		foldAnimation,
		open: (model: Model): Update.Return<Model, Message> =>
			model.isOpen ? { model } : show({ ...model, isOpen: true }),
		close: (model: Model): Update.Return<Model, Message> =>
			model.isOpen ? hide({ ...model, isOpen: false }) : { model },
	}
}
