// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, type Component, Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Duration, Effect, Option, Schema, Stream } from "effect"
import { OPEN_DELAY } from "./hover-card.helpers"
import { hoverCardContentStyles, hoverCardPositionerStyles } from "./hover-card.styles"
import { anchoredPopup } from "./overlay/anchored"
import { containTriggerEscape, popupId, portalId, triggerId } from "./overlay/popup-state.helpers"
import { Align, positionDefaults, Side } from "./overlay/position"
import { liftToTopLayer } from "./overlay/top-layer"
import {
	type AnchoredMountEvent,
	isPopupMounted,
	phaseOf,
	placementEvents,
	type Presence,
	presenceEvents,
	stateAttributes,
} from "./presence"

// Base UI `PreviewCard` (Effect UI), as `../ui/hover-card`: opens after the pointer rests on a
// trigger (600 ms), closes after it leaves trigger and card (300 ms). It owns `isOpen`. One card
// can serve many triggers (a table's commit cells), anchored to the last one entered. A
// non-interactive card is a readout: the pointer passes through it, and it closes on leave.

export const HoverCardProps = Schema.Struct({
	id: Schema.String,
	/** How long the pointer rests on the trigger before the card opens. */
	openDelayMs: Schema.optional(Schema.Finite),
	side: Schema.optional(Side),
	align: Schema.optional(Align),
	sideOffset: Schema.optional(Schema.Finite),
	alignOffset: Schema.optional(Schema.Finite),
	/** `false` for a readout nobody reaches into, so it never covers the triggers around it. */
	interactive: Schema.optional(Schema.Boolean),
	/** Open when mounted (a seed: later changes do not reach it). */
	initialOpen: Schema.optional(Schema.Boolean),
})
export type HoverCardProps = typeof HoverCardProps.Type

const Placement = Schema.Struct({ side: Side, align: Align })

export const HoverCardModel = Schema.Struct({
	isOpen: Schema.Boolean,
	isShowing: Schema.Boolean,
	hoverGeneration: Schema.Finite,
	triggerId: Schema.String,
	placed: Schema.NullOr(Placement),
})
export type HoverCardModel = typeof HoverCardModel.Type

export const HoverCardMessage = UiSchema.TaggedEnum({
	EnteredTrigger: { triggerId: Schema.String },
	LeftTrigger: {},
	EnteredCard: {},
	LeftCard: {},
	ElapsedHoverDelay: { generation: Schema.Finite, isOpening: Schema.Boolean },
	PressedEscape: {},
	ChangedPlacement: { side: Side, align: Align },
	PaintedEntry: {},
	SettledExit: {},
})
export type HoverCardMessage = typeof HoverCardMessage.Type

const CLOSE_DELAY = Duration.millis(300)
/** Long enough to cross the gap to a neighbouring trigger without the card closing. */
const READOUT_CLOSE_DELAY = Duration.millis(80)

/** The open or close delay; a newer pointer move bumps the generation and drops this one. */
export const WaitHoverCardDelay = Command.make(
	"WaitHoverCardDelay",
	{ args: { generation: Schema.Finite, isOpening: Schema.Boolean, delayMs: Schema.Finite } },
	({ generation, isOpening, delayMs }) =>
		Effect.sleep(Duration.millis(delayMs)).pipe(
			Effect.as(HoverCardMessage.ElapsedHoverDelay({ generation, isOpening })),
		),
)

/** Portal and placement only: a preview card neither marks the page nor moves focus. */
export const MountHoverCard = Mount.makeStream(
	"MountHoverCard",
	{
		args: {
			id: Schema.String,
			open: Schema.Boolean,
			triggerId: Schema.String,
			side: Side,
			align: Align,
			sideOffset: Schema.Finite,
			alignOffset: Schema.Finite,
		},
	},
	(
		element: HTMLElement,
		{ id, triggerId: anchorId, side, align, sideOffset, alignOffset },
		changes,
	): Stream.Stream<AnchoredMountEvent> => {
		const popup = element.querySelector(`#${CSS.escape(popupId(id))}`)
		const placement = placementEvents(
			anchoredPopup(element, {
				positionerSelector: "[role=presentation]",
				popupSelector: `#${CSS.escape(popupId(id))}`,
				config: {
					...positionDefaults,
					anchor: { _tag: "Element", id: anchorId },
					side,
					align,
					sideOffset,
					alignOffset,
				},
				lift: liftToTopLayer,
				insideSelectors: [],
				markOutside: Option.none(),
				lockScroll: false,
				focus: Option.none(),
			}),
		).pipe(Stream.merge(containTriggerEscape(anchorId)))
		return popup === null
			? placement
			: Stream.merge(
					placement,
					Stream.map(presenceEvents(popup, changes), (event): AnchoredMountEvent => event),
				)
	},
)

const toMessage = (event: AnchoredMountEvent): HoverCardMessage => {
	switch (event._tag) {
		case "Entered":
			return HoverCardMessage.PaintedEntry()
		case "Exited":
			return HoverCardMessage.SettledExit()
		case "Placed":
			return HoverCardMessage.ChangedPlacement({ side: event.side, align: event.align })
	}
}

const HoverCardDef = Html.component({
	name: "HoverCard",
	props: HoverCardProps,
	model: HoverCardModel,
	message: HoverCardMessage,
})

/** Entering cancels a pending close; leaving cancels a pending open. */
const cancelled = (model: HoverCardModel): HoverCardModel => ({
	...model,
	hoverGeneration: Num.increment(model.hoverGeneration),
})

/**
 * `HoverCard(h, { key, props: { id }, view: (hoverCard) => [hoverCard.trigger(h.a).children(label),
 * HoverCardPortal(h, hoverCard)?.children(hoverCard content)] })`.
 */
export const HoverCard = HoverCardDef.make({
	init: ($) => {
		const isOpen = $.props.initialOpen ?? false
		return {
			isOpen,
			isShowing: isOpen,
			hoverGeneration: 0,
			triggerId: triggerId($.props.id),
			placed: null,
		}
	},
	update: ($, message) => {
		const schedule = (model: HoverCardModel, isOpening: boolean) => {
			const generation = Num.increment(model.hoverGeneration)
			const delay = isOpening
				? Duration.millis($.props.openDelayMs ?? Duration.toMillis(OPEN_DELAY))
				: ($.props.interactive ?? true)
					? CLOSE_DELAY
					: READOUT_CLOSE_DELAY
			return $.set({ ...model, hoverGeneration: generation }).run(
				WaitHoverCardDelay.make({ generation, isOpening, delayMs: Duration.toMillis(delay) }),
			)
		}
		return HoverCardMessage.match(message, {
			// Moving to another trigger of an open card re-anchors it at once.
			EnteredTrigger: ({ triggerId: nextTriggerId }) =>
				$.model.isOpen
					? cancelled({ ...$.model, triggerId: nextTriggerId })
					: schedule({ ...$.model, triggerId: nextTriggerId }, true),
			LeftTrigger: () => ($.model.isOpen ? schedule($.model, false) : cancelled($.model)),
			EnteredCard: () => cancelled($.model),
			LeftCard: () => schedule($.model, false),
			ElapsedHoverDelay: ({ generation, isOpening }) =>
				generation !== $.model.hoverGeneration ? $.model : $.evolve({ isOpen: isOpening }),
			// Escape also drops a pending open or close, so a queued delay cannot undo it.
			PressedEscape: () => $.set({ ...cancelled($.model), isOpen: false }),
			ChangedPlacement: ({ side, align }) => $.evolve({ placed: { side, align } }),
			PaintedEntry: () => ($.model.isOpen ? $.evolve({ isShowing: true }) : $.model),
			SettledExit: () => ($.model.isOpen ? $.model : $.evolve({ isShowing: false, placed: null })),
		})
	},
	parts: (p, model) => {
		const { id } = p.props
		const presence: Presence = { open: model.isOpen, isShowing: model.isShowing }
		const requested = { side: p.props.side ?? "bottom", align: p.props.align ?? "center" }
		const placed = model.placed ?? requested
		return {
			id,
			isOpen: model.isOpen,
			presence,
			isMounted: isPopupMounted(phaseOf(presence)),
			isInteractive: p.props.interactive ?? true,
			triggerId: model.triggerId,
			side: placed.side,
			align: placed.align,
			/** The default trigger, or the one with `triggerElementId`. */
			trigger: p.part(["a", "button", "span", "div"], (b, triggerElementId: string = triggerId(id)) =>
				b
					.attrs({
						"data-popup-open":
							model.isOpen && triggerElementId === model.triggerId ? "" : undefined,
						"data-slot": "hover-card-trigger",
						id: triggerElementId,
					})
					.on("pointerenter", HoverCardMessage.EnteredTrigger({ triggerId: triggerElementId }))
					.on("pointerleave", HoverCardMessage.LeftTrigger())
					.on(
						"keydown",
						({ key }) =>
							key === "Escape" && model.isOpen ? HoverCardMessage.PressedEscape() : undefined,
						{ preventDefault: true },
					),
			),
			portal: p.part("div", (b) =>
				b
					.attrs({ "data-base-ui-portal": "", "data-slot": "hover-card-portal", id: portalId(id) })
					.onMount(
						MountHoverCard({
							id,
							open: model.isOpen,
							triggerId: model.triggerId,
							side: requested.side,
							align: requested.align,
							sideOffset: p.props.sideOffset ?? 4,
							alignOffset: p.props.alignOffset ?? 4,
						}).pipe(Mount.map(toMessage)),
					),
			),
			card: p.part("div", (b) =>
				b
					.on("pointerenter", HoverCardMessage.EnteredCard())
					.on("pointerleave", HoverCardMessage.LeftCard())
					.on(
						"keydown",
						({ key }) => (key === "Escape" ? HoverCardMessage.PressedEscape() : undefined),
						{
							preventDefault: true,
						},
					),
			),
		}
	},
})

export type HoverCardParts = Component.Headless.Parts<typeof HoverCard>

/**
 * The card's builder inside the portal and positioner while open (or closing), else `null`: place
 * it last, `HoverCardPortal(h, hoverCard)?.children(content for hoverCard.triggerId)`.
 */
export const HoverCardPortal = <M>(h: Html.H<M>, hoverCard: HoverCardParts, className?: string) => {
	if (!hoverCard.isMounted) return null
	const state = stateAttributes(phaseOf(hoverCard.presence))
	return hoverCard
		.card(
			h.div.attrs({
				class: cn(hoverCardContentStyles, className),
				"data-align": hoverCard.align,
				"data-base-ui-focusable": "",
				...state,
				"data-side": hoverCard.side,
				"data-slot": "hover-card-content",
				id: popupId(hoverCard.id),
				tabindex: "-1",
			}),
		)
		.forward((card) =>
			// Keyed by the trigger, so moving to another trigger re-runs the Mount against it.
			hoverCard.portal(h.div.key(`${portalId(hoverCard.id)}-${hoverCard.triggerId}`)).children(
				h.div
					.attrs({
						class: cn(
							hoverCardPositionerStyles,
							!hoverCard.isInteractive && "pointer-events-none",
						),
						"data-align": hoverCard.align,
						...state,
						"data-side": hoverCard.side,
						role: "presentation",
					})
					.children(card),
			),
		)
}
