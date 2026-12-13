// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Renderer } from "effect/ui"
import { type Html, HtmlCommand } from "effect/ui/html"
import { Number as Num, Array as Arr, Effect, Schema, Stream } from "effect"
import type { AnchoredEvent } from "./overlay/anchored"
import type { Align, Side } from "./overlay/position"
import { SR_ONLY_STYLE } from "./overlay/transition.helpers"
import { styleText } from "./style-text"

// Base UI's transition status for every popup of the kit (Effect UI): dialogs, sheets, popovers,
// tooltips, hover cards, menus, selects and comboboxes. One phase, its data attributes, the
// waits that move it on, and the focus guards at a popup's edges.

/**
 * `starting` is the first frame of an open (`data-starting-style`), `ending` the exit transition
 * (`data-ending-style`), during which the popup stays drawn.
 */
export const PopupPhase = Schema.Literals(["closed", "starting", "open", "ending"])
export type PopupPhase = typeof PopupPhase.Type

/** The fields a popup that owns its open state spreads into its Model. */
export const PopupPresence = { phase: PopupPhase, generation: Schema.Finite }
const PopupPresenceSchema = Schema.Struct(PopupPresence)
export type PopupPresence = typeof PopupPresenceSchema.Type

/** Mounted open (a restored popup, a lab state) is shown at once, with no entry transition. */
export const initPresence = (isOpen: boolean): PopupPresence => ({
	phase: isOpen ? "open" : "closed",
	generation: 0,
})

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

/** The open fields: the enter transition starts on the next generation. Undefined when already open. */
export const opening = (model: PopupPresence) =>
	isPopupOpen(model.phase)
		? undefined
		: { phase: "starting" as const, generation: Num.increment(model.generation) }

/** The close fields: the exit transition starts on the next generation. Undefined when not open. */
export const closing = (model: PopupPresence) =>
	isPopupOpen(model.phase)
		? { phase: "ending" as const, generation: Num.increment(model.generation) }
		: undefined

/** After the entry frame painted: open, unless a newer transition overtook it. */
export const painted = <A extends PopupPresence>(model: A, generation: number): A =>
	generation === model.generation && model.phase === "starting" ? { ...model, phase: "open" } : model

/** After the exit transition settled: closed, unless a newer transition overtook it. */
export const settled = <A extends PopupPresence>(model: A, generation: number): A =>
	generation === model.generation && model.phase === "ending" ? { ...model, phase: "closed" } : model

/** The wait for the entry frame to paint (`data-starting-style` first). */
export const waitForEnter = <Msg>(generation: number, toMessage: (generation: number) => Msg) =>
	HtmlCommand.waitForPaint(() => toMessage(generation))

/** The wait for the popup's exit transition, which keeps it drawn until it settles. */
export const waitForExit = <N extends Element, Msg>(
	popup: Renderer.Ref<N>,
	generation: number,
	toMessage: (generation: number) => Msg,
) => HtmlCommand.waitForAnimations(popup, () => toMessage(generation))

/**
 * A popup whose parent owns `open` (dialog, popover, tooltip, hover card) keeps `isShowing`, what
 * has painted: open and not yet shown is the entry frame, shown and no longer open is the exit.
 */
export type Presence = Readonly<{ open: boolean; isShowing: boolean }>

export const phaseOf = ({ open, isShowing }: Presence): PopupPhase =>
	open ? (isShowing ? "open" : "starting") : isShowing ? "ending" : "closed"

/** What a controlled popup's Mount reports about its transition. */
export type PresenceEvent = Readonly<{ _tag: "Entered" }> | Readonly<{ _tag: "Exited" }>

const entered = (): PresenceEvent => ({ _tag: "Entered" })
const exited = (): PresenceEvent => ({ _tag: "Exited" })

const nextFrame: Effect.Effect<void> = Effect.callback<void>((resume) => {
	const handle = requestAnimationFrame(() => resume(Effect.void))
	return Effect.sync(() => cancelAnimationFrame(handle))
})

/** Two frames: the entry frame's `data-starting-style` paints before it is lifted. */
const paint = Effect.andThen(nextFrame, nextFrame)

const isFinite = (animation: Animation): boolean => {
	const end = animation.effect?.getComputedTiming().endTime
	return typeof end === "number" && Number.isFinite(end)
}

/** The popup's running transitions and animations end (a cancelled one is looked for again). */
const animationsSettled = (element: Element): Effect.Effect<void> =>
	Effect.suspend(() => {
		const running =
			element.isConnected && typeof element.getAnimations === "function"
				? Arr.filter(element.getAnimations({ subtree: true }), isFinite)
				: []
		if (running.length === 0) return Effect.void
		return Effect.forEach(
			running,
			(animation) =>
				Effect.promise(() =>
					animation.finished.then(
						() => true,
						() => false,
					),
				),
			{ concurrency: "unbounded" },
		).pipe(
			Effect.flatMap((results) =>
				Arr.every(results, (finished) => finished) || !element.isConnected
					? Effect.void
					: Effect.andThen(nextFrame, animationsSettled(element)),
			),
		)
	})

/**
 * Each change of `open` a controlled popup's Mount sees: opening waits for the entry frame to
 * paint, closing for the popup's exit transition. A newer change drops the wait of the one before.
 */
export const presenceEvents = <A extends Readonly<{ open: boolean }>>(
	popup: Element,
	changes: Stream.Stream<A>,
): Stream.Stream<PresenceEvent> =>
	changes.pipe(
		Stream.map(({ open }) => open),
		Stream.changes,
		Stream.switchMap((open) =>
			Stream.fromEffect(
				open ? Effect.map(paint, entered) : Effect.map(animationsSettled(popup), exited),
			),
		),
	)

/** What a hover popup's Mount reports: where it landed, and its transition. */
export type AnchoredMountEvent = PresenceEvent | Readonly<{ _tag: "Placed"; side: Side; align: Align }>

/** Placement and the transition only from an anchored popup: no outside presses, no mount marker. */
export const placementEvents = (events: Stream.Stream<AnchoredEvent>): Stream.Stream<AnchoredMountEvent> =>
	events.pipe(
		Stream.filter(
			(event): event is Extract<AnchoredEvent, { _tag: "Placed" }> => event._tag === "Placed",
		),
		Stream.map((event): AnchoredMountEvent => ({
			_tag: "Placed",
			side: event.placed.side,
			align: event.placed.align,
		})),
	)

export const SR_ONLY_STYLE_TEXT = styleText(SR_ONLY_STYLE)

/** Base UI's `FocusGuard`: a visually hidden tabbable span that wraps focus at a popup's edges. */
export const FocusGuard = <M>(h: Html.H<M>, type: "inside" | "outside" | undefined) =>
	h.span.attrs({
		"aria-hidden": "true",
		"data-base-ui-focus-guard": "",
		"data-type": type,
		style: SR_ONLY_STYLE_TEXT,
		tabindex: "0",
	})
