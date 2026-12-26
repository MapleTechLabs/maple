import { Command, type Component, Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	Number as Num,
	Array as Arr,
	Duration,
	Effect,
	Option,
	Queue,
	Record as Rec,
	Schema,
	Stream,
} from "effect"
import { iconButtonTooltipStyles } from "./icon-button.styles"
import { anchoredPopup } from "./overlay/anchored"
import { fitPositionerToPopup } from "./overlay/auto-resize"
import {
	containTriggerEscape,
	documentEscapes,
	popupId,
	portalId,
	triggerId,
} from "./overlay/popup-state.helpers"
import { Align, positionDefaults, Side } from "./overlay/position"
import { OPEN_DELAY } from "./tooltip.helpers"
import { tooltipPopupStyles, tooltipPositionerStyles, tooltipViewportStyles } from "./tooltip.styles"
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
import { styleText } from "./style-text"

// Base UI `Tooltip` (Effect UI), as `../ui/tooltip`: the explicit tooltip component. Opens after the
// pointer rests on a trigger (600 ms), or at once on keyboard focus; closes when the pointer leaves,
// on a press of the trigger and on Escape. Nobody outside decides it, so it owns `isOpen`. One
// tooltip can serve many triggers (a collapsed rail): it is anchored to the last one entered.
// The app's delegated tooltip (`data-tooltip`, `./TooltipTrigger`) stays the common path.

export const TooltipProps = Schema.Struct({
	id: Schema.String,
	/** `<TooltipPopup>`'s defaults: above the trigger, centred, 4px away. */
	side: Schema.optional(Side),
	align: Schema.optional(Align),
	sideOffset: Schema.optional(Schema.Finite),
	/** The provider's `delay` (`TooltipProvider delay={250}`); Base UI's default is 600. */
	openDelayMs: Schema.optional(Schema.Finite),
	/** Open when mounted (a seed: later changes do not reach it). */
	initialOpen: Schema.optional(Schema.Boolean),
})
export type TooltipProps = typeof TooltipProps.Type

const Placement = Schema.Struct({ side: Side, align: Align })

export const TooltipModel = Schema.Struct({
	isOpen: Schema.Boolean,
	isShowing: Schema.Boolean,
	hoverGeneration: Schema.Finite,
	/** The trigger it is anchored to. */
	triggerId: Schema.String,
	/** A press on a trigger is under way: the focus it brings is not keyboard focus. */
	isPressingTrigger: Schema.Boolean,
	placed: Schema.NullOr(Placement),
})
export type TooltipModel = typeof TooltipModel.Type

export const TooltipMessage = UiSchema.TaggedEnum({
	EnteredTrigger: { triggerId: Schema.String },
	LeftTrigger: {},
	PressedTrigger: {},
	FocusedTrigger: { triggerId: Schema.String },
	BlurredTrigger: {},
	CheckedFocusVisible: { triggerId: Schema.String, isFocusVisible: Schema.Boolean },
	ElapsedOpenDelay: { generation: Schema.Finite },
	PressedEscape: {},
	ChangedPlacement: { side: Side, align: Align },
	PaintedEntry: {},
	SettledExit: {},
})
export type TooltipMessage = typeof TooltipMessage.Type

/** The open delay; a newer pointer move bumps the generation and drops this one. */
export const WaitTooltipOpenDelay = Command.make(
	"WaitTooltipOpenDelay",
	{ args: { generation: Schema.Finite, millis: Schema.Finite } },
	({ generation, millis }) =>
		Effect.sleep(Duration.millis(millis)).pipe(
			Effect.as(TooltipMessage.ElapsedOpenDelay({ generation })),
		),
)

/** Base UI opens on focus only when it is `:focus-visible`: focus returned by a closing popup is not. */
export const CheckTooltipFocusVisible = Command.make(
	"CheckTooltipFocusVisible",
	{ args: { triggerId: Schema.String } },
	({ triggerId: focusedId }) =>
		Effect.sync(() =>
			TooltipMessage.CheckedFocusVisible({
				triggerId: focusedId,
				// The trigger or what it wraps (a menu item) holds keyboard focus.
				isFocusVisible:
					document.getElementById(focusedId)?.matches(":focus-visible, :has(:focus-visible)") ===
					true,
			}),
		),
)

/** What the tooltip's Mount reports: the placement and transition, and Escape anywhere on the page. */
export type TooltipMountEvent = AnchoredMountEvent | Readonly<{ _tag: "PressedEscape" }>

/** Portal and placement only: a tooltip neither marks the page nor moves focus. */
export const MountTooltip = Mount.makeStream(
	"MountTooltip",
	{
		args: {
			id: Schema.String,
			open: Schema.Boolean,
			triggerId: Schema.String,
			side: Side,
			align: Align,
			sideOffset: Schema.Finite,
		},
	},
	(element: HTMLElement, { id }, changes): Stream.Stream<TooltipMountEvent> => {
		const popup = element.querySelector(`#${CSS.escape(popupId(id))}`)
		// Lifted once, then placed against each trigger it moves to.
		const placement = Stream.unwrap(
			Effect.as(
				liftToTopLayer(element),
				changes.pipe(
					Stream.changesWith((a, b) => a.triggerId === b.triggerId && a.side === b.side),
					Stream.switchMap(({ triggerId: anchorId, side, align, sideOffset }) =>
						placementEvents(
							anchoredPopup(element, {
								positionerSelector: "[data-slot=tooltip-positioner]",
								popupSelector: `#${CSS.escape(popupId(id))}`,
								config: {
									...positionDefaults,
									anchor: { _tag: "Element", id: anchorId },
									side,
									align,
									sideOffset,
									adaptiveOrigin: true,
								},
								lift: () => Effect.void,
								insideSelectors: [],
								markOutside: Option.none(),
								lockScroll: false,
								focus: Option.none(),
								afterPlace: fitPositionerToPopup,
							}),
						).pipe(Stream.merge(containTriggerEscape(anchorId))),
					),
				),
			),
		)
		const placed = Stream.merge(
			Stream.map(placement, (event): TooltipMountEvent => event),
			Stream.map(documentEscapes(element.ownerDocument), (): TooltipMountEvent => ({
				_tag: "PressedEscape",
			})),
		)
		return popup === null
			? placed
			: Stream.merge(
					placed,
					Stream.map(presenceEvents(popup, changes), (event): TooltipMountEvent => event),
				)
	},
)

/** Marks an element as a delegated trigger of the tooltip whose `targets` part holds it. */
const TOOLTIP_TARGET_ATTRIBUTE = "data-base-ui-tooltip-trigger"

/**
 * The `targets` part's listeners: pointer and focus moves on the `[data-base-ui-tooltip-trigger]`
 * elements inside it, reported by the target's `id`, as a trigger part reports its own.
 */
export const MountTooltipTargets = Mount.makeStream(
	"MountTooltipTargets",
	{},
	(element: HTMLElement): Stream.Stream<TooltipMessage> =>
		Stream.callback<TooltipMessage>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const scope = element
					const targetOf = (node: EventTarget | null): Element | null => {
						const target =
							node instanceof Element ? node.closest(`[${TOOLTIP_TARGET_ATTRIBUTE}]`) : null
						return target !== null && target.id !== "" && scope.contains(target) ? target : null
					}
					// A move between two nodes of one target is no enter or leave.
					const crossed = (event: Event, related: EventTarget | null): Element | null => {
						const target = targetOf(event.target)
						return target === null || target === targetOf(related) ? null : target
					}
					const offer = (message: TooltipMessage) => Queue.offerUnsafe(queue, message)
					const listeners = {
						pointerover: (event: Event) => {
							const target =
								event instanceof PointerEvent ? crossed(event, event.relatedTarget) : null
							if (target !== null)
								offer(TooltipMessage.EnteredTrigger({ triggerId: target.id }))
						},
						// Onto another target the tooltip stays open, and its `pointerover` re-anchors it.
						pointerout: (event: Event) => {
							if (
								event instanceof PointerEvent &&
								crossed(event, event.relatedTarget) !== null &&
								targetOf(event.relatedTarget) === null
							)
								offer(TooltipMessage.LeftTrigger())
						},
						pointerdown: (event: Event) => {
							if (targetOf(event.target) !== null) offer(TooltipMessage.PressedTrigger())
						},
						focusin: (event: Event) => {
							const target =
								event instanceof FocusEvent ? crossed(event, event.relatedTarget) : null
							if (target !== null)
								offer(TooltipMessage.FocusedTrigger({ triggerId: target.id }))
						},
						focusout: (event: Event) => {
							if (event instanceof FocusEvent && crossed(event, event.relatedTarget) !== null)
								offer(TooltipMessage.BlurredTrigger())
						},
					}
					Arr.forEach(Rec.toEntries(listeners), ([type, listener]) =>
						scope.addEventListener(type, listener),
					)
					return { scope, listeners }
				}),
				({ scope, listeners }) =>
					Effect.sync(() =>
						Arr.forEach(Rec.toEntries(listeners), ([type, listener]) =>
							scope.removeEventListener(type, listener),
						),
					),
			).pipe(Effect.flatMap(() => Effect.never)),
		),
)

const toMessage = (event: TooltipMountEvent): TooltipMessage => {
	switch (event._tag) {
		case "PressedEscape":
			return TooltipMessage.PressedEscape()
		case "Entered":
			return TooltipMessage.PaintedEntry()
		case "Exited":
			return TooltipMessage.SettledExit()
		case "Placed":
			return TooltipMessage.ChangedPlacement({ side: event.side, align: event.align })
	}
}

const TooltipDef = Html.component({
	name: "Tooltip",
	props: TooltipProps,
	model: TooltipModel,
	message: TooltipMessage,
})

const cancelled = (model: TooltipModel): TooltipModel => ({
	...model,
	hoverGeneration: Num.increment(model.hoverGeneration),
})

/** Closes and drops any pending open. */
const closed = (model: TooltipModel): TooltipModel => ({ ...cancelled(model), isOpen: false })

/**
 * `Tooltip(h, { key, props: { id }, view: (tooltip) => [tooltip.trigger(h.button).children(label),
 * TooltipPortal(h, tooltip)?.children(content)] })`; `tooltip.trigger(builder, triggerId)` for each of
 * several triggers, or `tooltip.targets(h.div)` around many `data-base-ui-tooltip-trigger` elements.
 */
export const Tooltip = TooltipDef.make({
	init: ($) => {
		const isOpen = $.props.initialOpen ?? false
		return {
			isOpen,
			isShowing: isOpen,
			hoverGeneration: 0,
			triggerId: triggerId($.props.id),
			isPressingTrigger: false,
			placed: null,
		}
	},
	update: {
		EnteredTrigger: ($, { triggerId: nextTriggerId }) => {
			// Moving between triggers of one open tooltip re-anchors it at once, like a Base UI handle.
			if ($.model.isOpen) return { ...cancelled($.model), triggerId: nextTriggerId }
			const generation = Num.increment($.model.hoverGeneration)
			return $.evolve({ hoverGeneration: generation, triggerId: nextTriggerId }).run(
				WaitTooltipOpenDelay.make({
					generation,
					millis: $.props.openDelayMs ?? Duration.toMillis(OPEN_DELAY),
				}),
			)
		},
		LeftTrigger: ($) => closed({ ...$.model, isPressingTrigger: false }),
		PressedTrigger: ($) => closed({ ...$.model, isPressingTrigger: true }),
		// Base UI opens on keyboard focus (focus-visible) at once; a press's focus does not open it.
		FocusedTrigger: ($, { triggerId: focusedId }) =>
			$.model.isPressingTrigger
				? $.evolve({ isPressingTrigger: false })
				: $.run(CheckTooltipFocusVisible.make({ triggerId: focusedId })),
		CheckedFocusVisible: ($, { triggerId: focusedId, isFocusVisible }) =>
			isFocusVisible ? { ...cancelled($.model), isOpen: true, triggerId: focusedId } : $.model,
		BlurredTrigger: ($) => ($.model.isOpen ? closed($.model) : $.model),
		ElapsedOpenDelay: ($, { generation }) =>
			generation === $.model.hoverGeneration ? $.evolve({ isOpen: true }) : $.model,
		PressedEscape: ($) => closed($.model),
		ChangedPlacement: ($, { side, align }) => $.evolve({ placed: { side, align } }),
		PaintedEntry: ($) => ($.model.isOpen ? $.evolve({ isShowing: true }) : $.model),
		SettledExit: ($) => ($.model.isOpen ? $.model : $.evolve({ isShowing: false, placed: null })),
	},
	parts: (p, model) => {
		const { id } = p.props
		const presence: Presence = { open: model.isOpen, isShowing: model.isShowing }
		const requested = { side: p.props.side ?? "top", align: p.props.align ?? "center" }
		const placed = model.placed ?? requested
		return {
			id,
			isOpen: model.isOpen,
			presence,
			isMounted: isPopupMounted(phaseOf(presence)),
			/** The trigger it is anchored to now. */
			triggerId: model.triggerId,
			side: placed.side,
			align: placed.align,
			/** `<TooltipTrigger>`: the default trigger, or the one with `triggerElementId`. */
			trigger: p.part(["button", "a", "span", "div"], (b, triggerElementId: string = triggerId(id)) =>
				b
					.attrs({
						"aria-describedby":
							model.isOpen && triggerElementId === model.triggerId ? popupId(id) : undefined,
						"data-base-ui-tooltip-trigger": "",
						// Owned here: an empty `data-tooltip` keeps the delegated host (`tooltip-host.ts`) off it.
						"data-tooltip": "",
						"data-popup-open":
							model.isOpen && triggerElementId === model.triggerId ? "" : undefined,
						id: triggerElementId,
					})
					.on("pointerenter", TooltipMessage.EnteredTrigger({ triggerId: triggerElementId }))
					.on("pointerleave", TooltipMessage.LeftTrigger())
					.on("pointerdown", TooltipMessage.PressedTrigger())
					// Focus entering the trigger or anything in it (a `render={<div />}` trigger around a menu item).
					.on("focusin", ({ within }) =>
						within ? undefined : TooltipMessage.FocusedTrigger({ triggerId: triggerElementId }),
					)
					.on("focusout", ({ within }) => (within ? undefined : TooltipMessage.BlurredTrigger()))
					// Escape from the focused trigger: the popup itself never takes focus (WCAG 1.4.13).
					.on(
						"keydown",
						({ key }) =>
							key === "Escape" && model.isOpen ? TooltipMessage.PressedEscape() : undefined,
						{ preventDefault: true },
					),
			),
			/**
			 * A container whose `[data-base-ui-tooltip-trigger]` descendants are triggers, by their `id`.
			 * They carry no handlers of the tooltip's, so `h.lazy` can keep them while it opens and closes.
			 */
			targets: p.part(["div", "span"], (b) => b.onMount(MountTooltipTargets({}))),
			/** The portal root, which its Mount lifts to the top layer and places against the trigger. */
			portal: p.part("div", (b) =>
				b.attrs({ "data-base-ui-portal": "", id: portalId(id) }).onMount(
					MountTooltip({
						id,
						open: model.isOpen,
						triggerId: model.triggerId,
						side: requested.side,
						align: requested.align,
						sideOffset: p.props.sideOffset ?? 4,
					}).pipe(Mount.map(toMessage)),
				),
			),
			popup: p.part("div", (b) =>
				b.on(
					"keydown",
					({ key }) => (key === "Escape" ? TooltipMessage.PressedEscape() : undefined),
					{
						preventDefault: true,
					},
				),
			),
		}
	},
})

export type TooltipParts = Component.Headless.Parts<typeof Tooltip>

export type TooltipPortalOptions = Readonly<{
	/** `"icon-button"`: an icon button's popup layout (its label beside a shortcut). */
	layout?: "icon-button" | undefined
	className?: string | undefined
}>

/**
 * The content hole inside the portal, positioner, popup and viewport while open (or closing), else
 * `null`: place it last, `TooltipPortal(h, tooltip)?.children(content)`.
 */
export const TooltipPortal = <M>(h: Html.H<M>, tooltip: TooltipParts, options: TooltipPortalOptions = {}) => {
	if (!tooltip.isMounted) return null
	const placement = {
		"data-align": tooltip.align,
		...stateAttributes(phaseOf(tooltip.presence)),
		"data-side": tooltip.side,
	}
	return h.div.attr("data-current", "true").forward((current) =>
		// Keyed by the trigger, so moving to another trigger re-runs the Mount against it.
		tooltip.portal(h.div.key(`${portalId(tooltip.id)}-${tooltip.triggerId}`)).children(
			h.div
				.attrs({
					class: tooltipPositionerStyles,
					...placement,
					"data-slot": "tooltip-positioner",
					role: "presentation",
				})
				.children(
					tooltip
						.popup(
							h.div.attrs({
								class: cn(
									tooltipPopupStyles,
									options.layout === "icon-button" && iconButtonTooltipStyles,
									options.className,
								),
								...placement,
								"data-base-ui-focusable": "",
								"data-slot": "tooltip-popup",
								id: popupId(tooltip.id),
								role: "tooltip",
								style: styleText({ "--popup-width": "auto", "--popup-height": "auto" }),
								tabindex: "-1",
							}),
						)
						.children(
							h.div
								.attrs({ class: tooltipViewportStyles, "data-slot": "tooltip-viewport" })
								.children(current),
						),
				),
		),
	)
}
