// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, type Component, Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Duration, Effect, Option, Schema, Stream } from "effect"
import { type AnchoredEvent, anchoredPopup } from "./overlay/anchored"
import { fitPositionerToPopup } from "./overlay/auto-resize"
import { popupId, portalId, triggerId } from "./overlay/popup-state.helpers"
import { Align, positionDefaults, Side } from "./overlay/position"
import { SR_ONLY_STYLE } from "./overlay/transition.helpers"
import { descriptionId, titleId } from "./popover.helpers"
import {
	popoverDescriptionStyles,
	popoverPopupStyles,
	popoverPositionerStyles,
	popoverTitleStyles,
	popoverViewportScrollStyles,
	popoverViewportStyles,
} from "./popover.styles"
import { liftToTopLayer } from "./overlay/top-layer"
import {
	FocusGuard,
	isPopupMounted,
	phaseOf,
	type Presence,
	type PresenceEvent,
	presenceEvents,
	stateAttributes,
} from "./presence"
import { styleText } from "./style-text"

// Base UI `Popover` (Effect UI), as `../ui/popover`: non-modal, placed under the trigger. Headless:
// the parent owns `open` and hears `RequestedOpen` / `RequestedClose` (the trigger, Escape, a press
// outside, a Close button, the hover delays); `PopoverWithTrigger` and `PopoverPortal` draw it.

export { descriptionId, titleId } from "./popover.helpers"

export const PopoverProps = Schema.Struct({
	id: Schema.String,
	open: Schema.Boolean,
	/** `PopoverContent`'s side and align (`bottom`, `center`); the popup may flip. */
	side: Schema.optional(Side),
	align: Schema.optional(Align),
	/** `openOnHover`: the delay before a hover opens it, 0 (the default) for click only. */
	hoverDelayMs: Schema.optional(Schema.Finite),
	/** The Positioner's `sideOffset` (4 for `PopoverContent`). */
	sideOffset: Schema.optional(Schema.Finite),
	/** A bare `PopoverPrimitive.Positioner` + `Popup` (no `PopoverContent`): translate placement. */
	isBare: Schema.optional(Schema.Boolean),
	/** Base UI `initialFocus`: the popup itself (default) or its first tabbable element. */
	initialFocus: Schema.optional(Schema.Literals(["popup", "first-tabbable"])),
	/** Placed against this element while the trigger is hidden. */
	fallbackAnchorSelector: Schema.optional(Schema.String),
})
export type PopoverProps = typeof PopoverProps.Type

const Placement = Schema.Struct({ side: Side, align: Align })

export const PopoverModel = Schema.Struct({
	isShowing: Schema.Boolean,
	hoverGeneration: Schema.Finite,
	/** A press on the trigger opened it (Base UI's `trigger-press` open reason): `data-pressed`. */
	isPressOpened: Schema.Boolean,
	/** Where the positioner last placed it (after a flip); each opening starts from the props'. */
	placed: Schema.NullOr(Placement),
})
export type PopoverModel = typeof PopoverModel.Type

export const PopoverMessage = UiSchema.TaggedEnum({
	ClickedTrigger: {},
	ClickedClose: {},
	PressedEscape: {},
	PressedOutside: {},
	ChangedPlacement: { side: Side, align: Align },
	PaintedEntry: {},
	SettledExit: {},
	EnteredTrigger: {},
	EnteredPopup: {},
	LeftHoverArea: {},
	ElapsedHoverDelay: { generation: Schema.Finite, isOpening: Schema.Boolean },
})
export type PopoverMessage = typeof PopoverMessage.Type

export const PopoverEvents = UiSchema.TaggedEnum({ RequestedOpen: {}, RequestedClose: {} })

/** The hover open delay, or the grace period for crossing from the trigger into the popup. */
export const WaitPopoverHoverDelay = Command.make(
	"WaitPopoverHoverDelay",
	{ args: { generation: Schema.Finite, millis: Schema.Finite, isOpening: Schema.Boolean } },
	({ generation, millis, isOpening }) =>
		Effect.sleep(Duration.millis(millis)).pipe(
			Effect.as(PopoverMessage.ElapsedHoverDelay({ generation, isOpening })),
		),
)

const HOVER_CLOSE_GRACE_MS = 100

export type PopoverMountEvent =
	| PresenceEvent
	| Readonly<{ _tag: "Placed"; side: Side; align: Align }>
	| Readonly<{ _tag: "PressedOutside" }>

/** Portal, the marker on the page outside, placement under the trigger, outside presses, the transition. */
export const MountPopover = Mount.makeStream(
	"MountPopover",
	{
		args: {
			id: Schema.String,
			open: Schema.Boolean,
			align: Align,
			side: Side,
			sideOffset: Schema.Finite,
			isBare: Schema.Boolean,
			initialFocus: Schema.Literals(["popup", "first-tabbable"]),
			fallbackAnchorSelector: Schema.NullOr(Schema.String),
		},
	},
	(
		element: HTMLElement,
		{ id, align, side, sideOffset, isBare, initialFocus, fallbackAnchorSelector },
		changes,
	): Stream.Stream<PopoverMountEvent> => {
		const popup = element.querySelector(`#${CSS.escape(popupId(id))}`)
		const placement = anchoredPopup(element, {
			positionerSelector: "[data-slot=popover-positioner]",
			popupSelector: `#${CSS.escape(popupId(id))}`,
			config: {
				...positionDefaults,
				anchor: {
					_tag: "Element",
					id: triggerId(id),
					fallbackSelector: fallbackAnchorSelector ?? undefined,
				},
				side,
				align,
				sideOffset,
				adaptiveOrigin: !isBare,
			},
			// A child popup portalled out of this one (`nestedIn`) counts as inside, as a FloatingTree child does.
			lift: liftToTopLayer,
			insideSelectors: [`#${CSS.escape(triggerId(id))}`, `[data-nested-in="${CSS.escape(id)}"]`],
			markOutside: Option.some({ mark: true, ariaHidden: false }),
			lockScroll: false,
			focus: Option.some({ returnFocusId: Option.some(triggerId(id)), initialFocus }),
			afterPlace: (positioner, placedPopup, placedSide) => {
				if (isBare) return
				// Top and left popups anchor to the trigger-facing edge, measured as Base UI does.
				if (placedSide === "top" || placedSide === "left")
					return fitPositionerToPopup(positioner, placedPopup, placedSide)
				positioner.style.setProperty("--positioner-width", `${placedPopup.offsetWidth}px`)
				positioner.style.setProperty("--positioner-height", `${placedPopup.offsetHeight}px`)
			},
		}).pipe(
			Stream.filter(
				(event): event is Exclude<AnchoredEvent, { _tag: "Mounted" }> => event._tag !== "Mounted",
			),
			Stream.map((event): PopoverMountEvent =>
				event._tag === "Placed"
					? { _tag: "Placed", side: event.placed.side, align: event.placed.align }
					: { _tag: "PressedOutside" },
			),
		)
		return popup === null
			? placement
			: Stream.merge(
					placement,
					Stream.map(presenceEvents(popup, changes), (event): PopoverMountEvent => event),
				)
	},
)

const toMessage = (event: PopoverMountEvent): PopoverMessage => {
	switch (event._tag) {
		case "Entered":
			return PopoverMessage.PaintedEntry()
		case "Exited":
			return PopoverMessage.SettledExit()
		case "Placed":
			return PopoverMessage.ChangedPlacement({ side: event.side, align: event.align })
		case "PressedOutside":
			return PopoverMessage.PressedOutside()
	}
}

const PopoverDef = Html.component({
	name: "Popover",
	props: PopoverProps,
	model: PopoverModel,
	message: PopoverMessage,
	events: PopoverEvents,
})

const bumped = ($: { readonly model: PopoverModel }) => ({
	hoverGeneration: Num.increment($.model.hoverGeneration),
})

/**
 * `Popover(h, { key, props: { id, open }, onEmit, view: (popover) => PopoverWithTrigger(h, popover,
 * popover.trigger(h.button).children(label), PopoverPortal(h, popover, options).children(content)) })`.
 */
export const Popover = PopoverDef.make({
	init: ($) => ({ isShowing: $.props.open, hoverGeneration: 0, isPressOpened: false, placed: null }),
	update: {
		// A click, close, Escape or outside press drops any hover open or close still pending.
		ClickedTrigger: ($) =>
			$.props.open
				? $.evolve(bumped($)).emit(PopoverEvents.RequestedClose())
				: $.evolve({ ...bumped($), isPressOpened: true }).emit(PopoverEvents.RequestedOpen()),
		ClickedClose: ($) => $.evolve(bumped($)).emit(PopoverEvents.RequestedClose()),
		PressedEscape: ($) => $.evolve(bumped($)).emit(PopoverEvents.RequestedClose()),
		PressedOutside: ($) => $.evolve(bumped($)).emit(PopoverEvents.RequestedClose()),
		ChangedPlacement: ($, { side, align }) => $.evolve({ placed: { side, align } }),
		PaintedEntry: ($) => ($.props.open ? $.evolve({ isShowing: true }) : $.model),
		// Each opening is placed afresh from the requested side, as Base UI's positioner does.
		SettledExit: ($) => ($.props.open ? $.model : $.evolve({ isShowing: false, placed: null })),
		EnteredTrigger: ($) => {
			const delay = $.props.hoverDelayMs ?? 0
			if (delay === 0 || $.props.open) return $.evolve(bumped($))
			const generation = Num.increment($.model.hoverGeneration)
			return $.evolve({ hoverGeneration: generation }).run(
				WaitPopoverHoverDelay.make({ generation, millis: delay, isOpening: true }),
			)
		},
		EnteredPopup: ($) => $.evolve(bumped($)),
		LeftHoverArea: ($) => {
			if (($.props.hoverDelayMs ?? 0) === 0) return $.model
			const generation = Num.increment($.model.hoverGeneration)
			return $.evolve({ hoverGeneration: generation }).run(
				WaitPopoverHoverDelay.make({ generation, millis: HOVER_CLOSE_GRACE_MS, isOpening: false }),
			)
		},
		ElapsedHoverDelay: ($, { generation, isOpening }) =>
			generation !== $.model.hoverGeneration
				? $.model
				: isOpening
					? $.evolve({ isPressOpened: false }).emit(PopoverEvents.RequestedOpen())
					: $.props.open
						? $.emit(PopoverEvents.RequestedClose())
						: $.model,
	},
	parts: (p, model) => {
		const { id, open } = p.props
		const presence: Presence = { open, isShowing: model.isShowing }
		const mounted = isPopupMounted(phaseOf(presence))
		const isHovering = (p.props.hoverDelayMs ?? 0) > 0
		const requested = { side: p.props.side ?? "bottom", align: p.props.align ?? "center" }
		const placed = model.placed ?? requested
		return {
			id,
			open,
			presence,
			isMounted: mounted,
			side: placed.side,
			align: placed.align,
			isBare: p.props.isBare ?? false,
			/** The parent's button that opens and closes the popover. */
			trigger: p.part("button", (b) => {
				const trigger = b
					.attrs({
						"aria-controls": mounted ? popupId(id) : undefined,
						"aria-expanded": open ? "true" : "false",
						"aria-haspopup": "dialog",
						"data-base-ui-click-trigger": "",
						"data-popup-open": open ? "" : undefined,
						// Base UI marks a trigger pressed when a press opened it (`pressableTriggerOpenStateMapping`).
						"data-pressed": open && model.isPressOpened ? "" : undefined,
						"data-slot": "popover-trigger",
						id: triggerId(id),
						tabindex: "0",
					})
					.on("click", PopoverMessage.ClickedTrigger())
				return isHovering
					? trigger
							.on("pointerenter", PopoverMessage.EnteredTrigger())
							.on("pointerleave", PopoverMessage.LeftHoverArea())
					: trigger
			}),
			/** A button in the content that closes the popover. */
			close: p.part("button", (b) => b.on("click", PopoverMessage.ClickedClose())),
			/** The portal root, which its Mount lifts to the top layer. */
			portal: p.part("div", (b) =>
				b
					.attrs({ "data-base-ui-portal": "", id: portalId(id) })
					.onMount(
						MountPopover({
							id,
							open,
							align: requested.align,
							side: requested.side,
							sideOffset: p.props.sideOffset ?? 4,
							isBare: p.props.isBare ?? false,
							initialFocus: p.props.initialFocus ?? "popup",
							fallbackAnchorSelector: p.props.fallbackAnchorSelector ?? null,
						}).pipe(Mount.map(toMessage)),
					)
					.on(
						"keydown",
						({ key }) => (key === "Escape" ? PopoverMessage.PressedEscape() : undefined),
						{
							preventDefault: true,
						},
					),
			),
			/** The popup: hovering it holds a hover-opened popover open. */
			popup: p.part("div", (b) =>
				isHovering
					? b
							.on("pointerenter", PopoverMessage.EnteredPopup())
							.on("pointerleave", PopoverMessage.LeftHoverArea())
					: b,
			),
		}
	},
})

export type PopoverParts = Component.Headless.Parts<typeof Popover>

export type PopoverPortalOptions = Readonly<{
	className?: string | undefined
	/** With `isBare`: the Positioner's and the Popup's own classes. */
	bare?: Readonly<{ positionerClassName: string; popupClassName: string }> | undefined
	/** The content renders `PopoverTitle`, which then names the popup. */
	hasTitle?: boolean | undefined
	/** The content renders `PopoverDescription`, which then describes the popup. */
	hasDescription?: boolean | undefined
	/** The popup's name when it has no `PopoverTitle`. */
	ariaLabel?: string | undefined
}>

/**
 * The content hole inside the portal, positioner and popup (and, unless bare, its viewport): chain
 * `.children(content)` and pass it to `PopoverWithTrigger`.
 */
export const PopoverPortal = <M>(h: Html.H<M>, popover: PopoverParts, options: PopoverPortalOptions = {}) => {
	const { id } = popover
	const state = stateAttributes(phaseOf(popover.presence))
	const placement = { "data-align": popover.align, ...state, "data-side": popover.side }
	const isBare = options.bare !== undefined
	const popup = popover.popup(
		h.div.attrs({
			"aria-describedby": options.hasDescription === true ? descriptionId(id) : undefined,
			"aria-labelledby": options.hasTitle === true ? titleId(id) : undefined,
			"aria-label": options.ariaLabel,
			class: options.bare?.popupClassName ?? cn(popoverPopupStyles, options.className),
			...placement,
			"data-base-ui-focusable": "",
			"data-slot": "popover-popup",
			id: popupId(id),
			role: "dialog",
			style: isBare ? undefined : styleText({ "--popup-width": "auto", "--popup-height": "auto" }),
			tabindex: "-1",
		}),
	)
	const frame = (filled: typeof popup) =>
		popover.portal(h.div.key(portalId(id))).children(
			h.div
				.attrs({
					class: cn(
						options.bare?.positionerClassName ?? popoverPositionerStyles,
						!popover.open && "pointer-events-none",
					),
					...placement,
					"data-slot": "popover-positioner",
					role: "presentation",
				})
				.children(FocusGuard(h, "inside"), filled, FocusGuard(h, "inside")),
		)
	return isBare
		? popup.forward(frame)
		: h.div.attr("data-current", "true").forward((current) =>
				frame(
					popup.children(
						h.div
							.attrs({
								class: cn(popoverViewportStyles, popoverViewportScrollStyles),
								"data-slot": "popover-viewport",
							})
							.children(current),
					),
				),
			)
}

/**
 * The trigger with Base UI's focus guards and `aria-owns` owner around it, and the portal last,
 * while the popover is drawn; the trigger alone once it is closed and settled. The trigger is keyed,
 * so the guards coming and going never rebuild it (focus returns to the same node).
 */
export const PopoverWithTrigger = <M, T extends { readonly key: (key: string) => T }, P>(
	h: Html.H<M>,
	popover: PopoverParts,
	trigger: T,
	portal: P,
) => {
	const keyed = trigger.key("trigger")
	return popover.isMounted
		? [
				FocusGuard(h, undefined).key("guard-before"),
				keyed,
				FocusGuard(h, undefined).key("guard-after"),
				FocusGuard(h, "outside").key("guard-outside-before"),
				h.span.key("owner").attrs({
					"aria-owns": portalId(popover.id),
					style: styleText({
						clipPath: SR_ONLY_STYLE.clipPath,
						position: "fixed",
						top: "0px",
						left: "0px",
					}),
				}),
				FocusGuard(h, "outside").key("guard-outside-after"),
				portal,
			]
		: [keyed]
}

export const PopoverTitle = <M>(h: Html.H<M>, id: string, className?: string) =>
	h.h2.attrs({
		class: cn(popoverTitleStyles, "font-display tracking-tight", className),
		"data-slot": "popover-title",
		id: titleId(id),
	})

export const PopoverDescription = <M>(h: Html.H<M>, id: string, className?: string) =>
	h.p.attrs({
		class: cn(popoverDescriptionStyles, "font-prose", className),
		"data-slot": "popover-description",
		id: descriptionId(id),
	})
