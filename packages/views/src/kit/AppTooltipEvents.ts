/**
 * What the app tooltip (`./AppTooltip`) hears from the document: pointer, press and focus on any
 * `data-tooltip` trigger, and while one is engaged, Escape, its text changing or its removal and
 * the end of a press. The trigger reading is `../ui/tooltip-host`'s, shared with the Foldkit host.
 */
import { UiSchema } from "effect/ui"
import { Array as Arr, Effect, Option, Queue, Schema, Stream } from "effect"
import { Align, Side } from "./overlay/position"
import {
	closestTrigger,
	coveredTrigger,
	CONTENT_ATTRIBUTE,
	hoveredTrigger,
	isOnRowLink,
	isOpenable,
	removedTriggerIds,
	Shown,
	shownOf,
} from "./tooltip-host.helpers"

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

/** The pointer stays on `trigger`: inside it, or elsewhere in the row that opens it. */
const isStillOn = (trigger: HTMLElement, node: EventTarget | null) =>
	isInside(trigger, node) || Option.exists(hoveredTrigger(node), (next) => next === trigger)

/** Base UI opens on a mouse or pen resting on the trigger, never on touch. */
const isHoverPointer = (event: PointerEvent) => event.pointerType !== "touch"

/** A document listener as a Stream of what `toMessage` makes of its events. */
const onDocument = <K extends keyof DocumentEventMap, A = AppTooltipMessage>(
	type: K,
	toMessage: (event: DocumentEventMap[K]) => Option.Option<A>,
): Stream.Stream<A> =>
	Stream.callback<A>((queue) =>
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

type Covered = Option.Option<HTMLElement>

/** Enter and leave for triggers under a stretched row link, which gets the pointer in their place. */
const coveredEvents: Stream.Stream<AppTooltipMessage> = Stream.mergeAll(
	[
		onDocument("pointerover", (event) =>
			isHoverPointer(event) ? Option.some(coveredTrigger(event)) : Option.none(),
		),
		// Out of the window: nothing else is entered, so nothing else would close it.
		onDocument("pointerout", (event) =>
			event.relatedTarget === null ? Option.some<Covered>(Option.none()) : Option.none(),
		),
		onDocument("pointermove", (event) =>
			isOnRowLink(event.target) && isHoverPointer(event)
				? Option.some(coveredTrigger(event))
				: Option.none(),
		),
	],
	{ concurrency: "unbounded" },
).pipe(
	Stream.mapAccum(
		(): Covered => Option.none(),
		(previous: Covered, next: Covered) => {
			const isSame = Option.getOrNull(previous) === Option.getOrNull(next)
			return [
				next,
				isSame
					? []
					: [
							...Arr.map(Option.toArray(previous), (trigger) =>
								AppTooltipMessage.LeftTrigger({ triggerId: trigger.id }),
							),
							...Arr.map(Option.toArray(Option.filter(next, isOpenable)), (trigger) =>
								AppTooltipMessage.EnteredTrigger(shownOf(trigger)),
							),
						],
			]
		},
	),
)

/** Pointer, press and focus on any trigger; children moving under the pointer do not count. */
export const triggerEvents: Stream.Stream<AppTooltipMessage> = Stream.mergeAll(
	[
		coveredEvents,
		onDocument("pointerover", (event) =>
			Option.map(
				Option.filter(
					hoveredTrigger(event.target),
					(trigger) =>
						isOpenable(trigger) &&
						isHoverPointer(event) &&
						!isStillOn(trigger, event.relatedTarget),
				),
				(trigger) => AppTooltipMessage.EnteredTrigger(shownOf(trigger)),
			),
		),
		onDocument("pointerout", (event) =>
			Option.map(
				Option.filter(
					hoveredTrigger(event.target),
					(trigger) => !isStillOn(trigger, event.relatedTarget),
				),
				(trigger) => AppTooltipMessage.LeftTrigger({ triggerId: trigger.id }),
			),
		),
		onDocument("pointerdown", (event) =>
			Option.map(
				Option.orElse(hoveredTrigger(event.target), () => coveredTrigger(event)),
				(trigger) => AppTooltipMessage.PressedTrigger({ triggerId: trigger.id }),
			),
		),
		onDocument("focusin", (event) =>
			Option.map(Option.filter(closestTrigger(event.target), isOpenable), (trigger) =>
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
