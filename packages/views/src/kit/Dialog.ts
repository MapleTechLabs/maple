// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Option, Schema, Stream } from "effect"
import { Kind, nestedPopups, popupId, triggerId } from "../ui/dialog.helpers"
import { outsidePresses, unclaimedEscapes } from "../ui/overlay/anchored"
import { lockBodyScroll, manageFocus, markOutside, trapFocus } from "../ui/overlay/portal"
import { liftToTopLayer } from "../ui/overlay/top-layer"
import { isPopupMounted, phaseOf, type Presence, type PresenceEvent, presenceEvents } from "./presence"

// Base UI `Dialog` / `AlertDialog` (Effect UI), as `../ui/dialog`. Headless: the parent owns `open`
// and hears `RequestedOpen` / `RequestedClose` (trigger, Escape, outside press, Close buttons), and
// draws the popup with `DialogPortal` (`./DialogView`) from the parts. The Dialog keeps only the
// transition, so the exit plays before the portal leaves.

export { descriptionId, Kind, popupId, titleId, triggerId } from "../ui/dialog.helpers"

export const DialogProps = Schema.Struct({
	id: Schema.String,
	kind: Kind,
	open: Schema.Boolean,
	/** `false` for a dialog opened from code: focus goes back to what had it, not to a trigger. */
	hasTrigger: Schema.optional(Schema.Boolean),
	/** `initialFocus={popupRef}`: focus lands on the popup itself, not its first control. */
	isPopupFocused: Schema.optional(Schema.Boolean),
	/** `false`: closing does not hand focus back (focus ends on the body). */
	isReturningFocus: Schema.optional(Schema.Boolean),
})
export type DialogProps = typeof DialogProps.Type

export const DialogMessage = UiSchema.TaggedEnum({
	ClickedTrigger: {},
	ClickedClose: {},
	PressedEscape: {},
	PressedOutside: {},
	PaintedEntry: {},
	SettledExit: {},
})
export type DialogMessage = typeof DialogMessage.Type

/** What the dialog asks of the parent, which owns `open` and may refuse (a write in flight). */
export const DialogEvents = UiSchema.TaggedEnum({ RequestedOpen: {}, RequestedClose: {} })

/** What the portal's Mount reports: the transition, and dismissals the page hears. */
export type DialogMountEvent =
	| PresenceEvent
	| Readonly<{ _tag: "PressedOutside" }>
	| Readonly<{ _tag: "PressedEscape" }>

const pressedOutside = (): DialogMountEvent => ({ _tag: "PressedOutside" })
const pressedEscape = (): DialogMountEvent => ({ _tag: "PressedEscape" })

/**
 * On the portal root: lifts it to the top layer (`liftToTopLayer`), hides the rest of the page from assistive tech, locks
 * scroll, traps focus and moves it in; releasing (unmount) undoes each and returns focus. Each
 * change of `open` waits for the entry paint or the exit transition.
 */
export const MountDialog = Mount.makeStream(
	"MountDialog",
	{
		args: {
			id: Schema.String,
			open: Schema.Boolean,
			hasTrigger: Schema.Boolean,
			isPopupFocused: Schema.Boolean,
			isReturningFocus: Schema.Boolean,
		},
	},
	(element: HTMLElement, { id, hasTrigger, isPopupFocused, isReturningFocus }, changes) =>
		Stream.unwrap(
			Effect.gen(function* () {
				yield* liftToTopLayer(element)
				yield* markOutside(element, { mark: true, ariaHidden: true })
				yield* lockBodyScroll
				const popup = element.querySelector(`#${CSS.escape(popupId(id))}`)
				if (!(popup instanceof HTMLElement)) return Stream.empty
				yield* trapFocus(element, popup)
				yield* manageFocus(popup, {
					returnFocusId: hasTrigger ? Option.some(triggerId(id)) : Option.none(),
					initialFocus: isPopupFocused ? "popup" : "first-tabbable",
					isReturningFocus,
				})
				return Stream.mergeAll<DialogMountEvent, never, never>(
					[
						presenceEvents(popup, changes),
						outsidePresses(popup, [nestedPopups(element)]).pipe(Stream.map(pressedOutside)),
						unclaimedEscapes(element).pipe(Stream.map(pressedEscape)),
					],
					{ concurrency: "unbounded" },
				)
			}),
		),
)

const toMessage = (event: DialogMountEvent): DialogMessage => {
	switch (event._tag) {
		case "Entered":
			return DialogMessage.PaintedEntry()
		case "Exited":
			return DialogMessage.SettledExit()
		case "PressedOutside":
			return DialogMessage.PressedOutside()
		case "PressedEscape":
			return DialogMessage.PressedEscape()
	}
}

/** An alert dialog ignores presses outside it; Escape and its buttons still close it. */
const isDismissedByOutsidePress = (kind: Kind): boolean => kind !== "alert-dialog"

const DialogDef = Html.component({
	name: "Dialog",
	props: DialogProps,
	model: Schema.Struct({ isShowing: Schema.Boolean }),
	message: DialogMessage,
	events: DialogEvents,
})

/**
 * `Dialog(h, { key, props: { id, kind, open }, onEmit, view: (dialog) => [...] })`: put
 * `dialog.trigger` on the parent's button, `dialog.close` on Close buttons, and draw the popup with
 * `DialogPortal(h, dialog, options).children(content)`.
 */
export const Dialog = DialogDef.make({
	// A dialog mounted open is `defaultOpen`: shown at once, with no entry transition.
	init: ($) => ({ isShowing: $.props.open }),
	update: {
		ClickedTrigger: ($) =>
			$.emit($.props.open ? DialogEvents.RequestedClose() : DialogEvents.RequestedOpen()),
		ClickedClose: ($) => $.emit(DialogEvents.RequestedClose()),
		PressedEscape: ($) => $.emit(DialogEvents.RequestedClose()),
		PressedOutside: ($) =>
			isDismissedByOutsidePress($.props.kind) ? $.emit(DialogEvents.RequestedClose()) : $.model,
		// A paint or a settle that a newer change of `open` overtook changes nothing.
		PaintedEntry: ($) => ($.props.open ? $.evolve({ isShowing: true }) : $.model),
		SettledExit: ($) => ($.props.open ? $.model : $.evolve({ isShowing: false })),
	},
	parts: (p, model) => {
		const { id, kind, open } = p.props
		const presence: Presence = { open, isShowing: model.isShowing }
		const mounted = isPopupMounted(phaseOf(presence))
		return {
			id,
			kind,
			presence,
			isMounted: mounted,
			/** The parent's button that opens and closes the dialog. */
			trigger: p.part("button", (b) =>
				b
					.attrs({
						"aria-controls": mounted ? popupId(id) : undefined,
						"aria-expanded": open ? "true" : "false",
						"aria-haspopup": "dialog",
						"data-base-ui-click-trigger": "",
						"data-popup-open": open ? "" : undefined,
						"data-slot": `${kind}-trigger`,
						id: triggerId(id),
						tabindex: "0",
					})
					.on("click", DialogMessage.ClickedTrigger()),
			),
			/** A button in the content that closes the dialog (Cancel, the close icon). */
			close: p.part("button", (b) => b.on("click", DialogMessage.ClickedClose())),
			/** The portal root, which its Mount lifts to the top layer. */
			portal: p.part("div", (b) =>
				b
					.attrs({ "data-base-ui-portal": "", id: `${id}-portal` })
					.onMount(
						MountDialog({
							id,
							open,
							hasTrigger: p.props.hasTrigger ?? true,
							isPopupFocused: p.props.isPopupFocused ?? false,
							isReturningFocus: p.props.isReturningFocus ?? true,
						}).pipe(Mount.map(toMessage)),
					)
					.on(
						"keydown",
						({ key }) => (key === "Escape" ? DialogMessage.PressedEscape() : undefined),
						{
							preventDefault: true,
						},
					),
			),
		}
	},
})
