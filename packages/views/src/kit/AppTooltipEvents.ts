// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * What the app tooltip (`./AppTooltip`) hears from the document: pointer, press and focus on any
 * `data-tooltip` trigger, and while one is engaged, Escape, its text changing or its removal and
 * the end of a press. The trigger reading is `../ui/tooltip-host`'s, shared with the Foldkit host.
 */
import { UiSchema } from "@effect/ui"
import { Array as Arr, Effect, Option, Queue, Schema, Stream } from "effect"
import { Align, Side } from "../ui/overlay/position"
import {
	closestTrigger,
	CONTENT_ATTRIBUTE,
	openableTrigger,
	removedTriggerIds,
	Shown,
	shownOf,
} from "../ui/tooltip-host.helpers"

export const AppTooltipMessage = UiSchema.TaggedEnum({
	EnteredTrigger: { triggerId: Schema.String, shown: Shown },
	FocusedTrigger: { triggerId: Schema.String, shown: Shown },
	CheckedFocusVisible: { triggerId: Schema.String, isFocusVisible: Schema.Boolean },
	/** A shown trigger's text changed under it (Copy, then Copied). */
	ChangedTriggerText: { triggerId: Schema.String, text: Schema.String },
	/** A trigger left the page without a leave or blur: a re-render or a closing panel. */
	RemovedTrigger: { triggerId: Schema.String },
	/** Leave, press and blur name their trigger: another trigger's never closes this one. */
	LeftTrigger: { triggerId: Schema.String },
	PressedTrigger: { triggerId: Schema.String },
	BlurredTrigger: { triggerId: Schema.String },
	/** The press ended: a trigger that took no focus no longer holds its press. */
	ReleasedPointer: {},
	ElapsedOpenDelay: { generation: Schema.Finite },
	ElapsedWarmWindow: { generation: Schema.Finite },
	ElapsedCloseGrace: { generation: Schema.Finite },
	PressedEscape: {},
	ChangedPlacement: { side: Side, align: Align },
	PaintedEntry: {},
	SettledExit: {},
})
export type AppTooltipMessage = typeof AppTooltipMessage.Type

const isInside = (trigger: Element, node: EventTarget | null) =>
	node instanceof Node && trigger.contains(node)

/** Base UI opens on a mouse or pen resting on the trigger, never on touch. */
const isHoverPointer = (event: PointerEvent) => event.pointerType !== "touch"

/** A document listener as a Stream of the messages `toMessage` makes of its events. */
const onDocument = <K extends keyof DocumentEventMap>(
	type: K,
	toMessage: (event: DocumentEventMap[K]) => Option.Option<AppTooltipMessage>,
): Stream.Stream<AppTooltipMessage> =>
	Stream.callback<AppTooltipMessage>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const listener = (event: DocumentEventMap[K]) =>
					Option.map(toMessage(event), (message) => Queue.offerUnsafe(queue, message))
				document.addEventListener(type, listener)
				return listener
			}),
			(listener) => Effect.sync(() => document.removeEventListener(type, listener)),
		).pipe(Effect.andThen(Effect.never)),
	)

/** Pointer, press and focus on any trigger; children moving under the pointer do not count. */
export const triggerEvents: Stream.Stream<AppTooltipMessage> = Stream.mergeAll(
	[
		onDocument("pointerover", (event) =>
			Option.map(
				Option.filter(
					openableTrigger(event.target),
					(trigger) => isHoverPointer(event) && !isInside(trigger, event.relatedTarget),
				),
				(trigger) => AppTooltipMessage.EnteredTrigger(shownOf(trigger)),
			),
		),
		onDocument("pointerout", (event) =>
			Option.map(
				Option.filter(
					closestTrigger(event.target),
					(trigger) => !isInside(trigger, event.relatedTarget),
				),
				(trigger) => AppTooltipMessage.LeftTrigger({ triggerId: trigger.id }),
			),
		),
		onDocument("pointerdown", (event) =>
			Option.map(closestTrigger(event.target), (trigger) =>
				AppTooltipMessage.PressedTrigger({ triggerId: trigger.id }),
			),
		),
		onDocument("focusin", (event) =>
			Option.map(openableTrigger(event.target), (trigger) =>
				AppTooltipMessage.FocusedTrigger(shownOf(trigger)),
			),
		),
		onDocument("focusout", (event) =>
			Option.map(
				Option.filter(
					closestTrigger(event.target),
					(trigger) => !isInside(trigger, event.relatedTarget),
				),
				(trigger) => AppTooltipMessage.BlurredTrigger({ triggerId: trigger.id }),
			),
		),
	],
	{ concurrency: "unbounded" },
)

/** Trigger text changes and removals; the update keeps only the shown trigger's. */
const triggerMutations: Stream.Stream<AppTooltipMessage> = Stream.callback<AppTooltipMessage>((queue) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const observer = new MutationObserver((records) =>
				Arr.forEach(records, (record) => {
					if (record.type === "childList") {
						record.removedNodes.forEach((node) =>
							Arr.forEach(removedTriggerIds(node), (triggerId) =>
								Queue.offerUnsafe(queue, AppTooltipMessage.RemovedTrigger({ triggerId })),
							),
						)
						return
					}
					const { target } = record
					if (!(target instanceof HTMLElement) || target.id === "") return
					Queue.offerUnsafe(
						queue,
						AppTooltipMessage.ChangedTriggerText({
							triggerId: target.id,
							text: target.getAttribute(CONTENT_ATTRIBUTE) ?? "",
						}),
					)
				}),
			)
			observer.observe(document.body, {
				subtree: true,
				childList: true,
				attributeFilter: [CONTENT_ATTRIBUTE],
			})
			return observer
		}),
		(observer) => Effect.sync(() => observer.disconnect()),
	).pipe(Effect.andThen(Effect.never)),
)

/** Escape, text changes, removal of the trigger and the end of a press: only while engaged. */
export const engagedEvents: Stream.Stream<AppTooltipMessage> = Stream.mergeAll(
	[
		onDocument("keydown", (event) =>
			event.key === "Escape" ? Option.some(AppTooltipMessage.PressedEscape()) : Option.none(),
		),
		triggerMutations,
		onDocument("pointerup", () => Option.some(AppTooltipMessage.ReleasedPointer())),
	],
	{ concurrency: "unbounded" },
)
