/**
 * The app's one tooltip (Effect UI), as `../ui/tooltip-host`: any element carrying `tooltipTrigger`
 * (`./TooltipTrigger`) opens it, through events delegated on `document`, so stateless views get
 * Base UI's tooltip without a Model of their own. Mount it once at the app root.
 */
import { Command, Mount, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Duration, Effect, Schema } from "effect"
import { iconButtonTooltipStyles } from "./icon-button.styles"
import { popupId, portalId } from "./overlay/popup-state.helpers"
import { Align, Side } from "./overlay/position"
import { OPEN_DELAY } from "./tooltip.helpers"
import { Shown } from "./tooltip-host.helpers"
import { tooltipPopupStyles, tooltipPositionerStyles, tooltipViewportStyles } from "./tooltip.styles"
import { AppTooltipContent } from "./AppTooltipContent"
import { AppTooltipMessage, engagedEvents, triggerEvents } from "./AppTooltipEvents"
import { isPopupMounted, phaseOf, stateAttributes } from "./presence"
import { styleText } from "./style-text"
import { MountTooltip, type TooltipMountEvent } from "./Tooltip"

/** `TooltipProvider`'s `timeout`: how long after a close the next trigger skips the delay. */
const WARM_WINDOW_MS = 400
/** How long a grouped trigger's tooltip outlives the pointer leaving it: enough to cross a gap. */
const GROUP_CLOSE_GRACE_MS = 120
/** A grouped trigger is scanned, not rested on: it opens once the pointer pauses at all. */
const GROUP_OPEN_DELAY_MS = 100

export const AppTooltipModel = Schema.Struct({
	isOpen: Schema.Boolean,
	isShowing: Schema.Boolean,
	/** The trigger it is anchored to. */
	triggerId: Schema.String,
	hoverGeneration: Schema.Finite,
	/** A press on a trigger is under way: the focus it brings is not keyboard focus. */
	isPressingTrigger: Schema.Boolean,
	placed: Schema.NullOr(Schema.Struct({ side: Side, align: Align })),
	/** The content by trigger id: the anchored trigger's and the one taking over. */
	shown: Schema.Record(Schema.String, Shown),
	/** A tooltip closed by leaving its trigger moments ago: the next trigger opens at once. */
	isWarm: Schema.Boolean,
	warmGeneration: Schema.Finite,
	/** A trigger is hovered or focused: its tooltip is pending or open. */
	isEngaged: Schema.Boolean,
	/** Bumped by every enter and grouped leave: a pending close that is no longer the latest is dropped. */
	closeGeneration: Schema.Finite,
})
export type AppTooltipModel = typeof AppTooltipModel.Type

const wait = (name: string, millis: number, toMessage: (generation: number) => AppTooltipMessage) =>
	Command.make(name, { args: { generation: Schema.Finite } }, ({ generation }) =>
		Effect.as(Effect.sleep(Duration.millis(millis)), toMessage(generation)),
	)

export const WaitOpenDelay = wait("AppTooltipOpenDelay", Duration.toMillis(OPEN_DELAY), (generation) =>
	AppTooltipMessage.ElapsedOpenDelay({ generation }),
)
export const WaitGroupOpenDelay = wait("AppTooltipGroupOpenDelay", GROUP_OPEN_DELAY_MS, (generation) =>
	AppTooltipMessage.ElapsedOpenDelay({ generation }),
)
export const WaitWarmWindow = wait("AppTooltipWarmWindow", WARM_WINDOW_MS, (generation) =>
	AppTooltipMessage.ElapsedWarmWindow({ generation }),
)
export const WaitCloseGrace = wait("AppTooltipCloseGrace", GROUP_CLOSE_GRACE_MS, (generation) =>
	AppTooltipMessage.ElapsedCloseGrace({ generation }),
)

/** Base UI opens on focus only when it is `:focus-visible`: focus returned by a closing popup is not. */
const CheckFocusVisible = Command.make(
	"AppTooltipCheckFocusVisible",
	{ args: { triggerId: Schema.String } },
	({ triggerId }) =>
		Effect.sync(() =>
			AppTooltipMessage.CheckedFocusVisible({
				triggerId,
				isFocusVisible:
					document.getElementById(triggerId)?.matches(":focus-visible, :has(:focus-visible)") ===
					true,
			}),
		),
)

const TOOLTIP_ID = "tooltip"

export const initialAppTooltip: AppTooltipModel = {
	isOpen: false,
	isShowing: false,
	triggerId: "",
	hoverGeneration: 0,
	isPressingTrigger: false,
	placed: null,
	shown: {},
	isWarm: false,
	warmGeneration: 0,
	isEngaged: false,
	closeGeneration: 0,
}

/** Keeps the anchored trigger's content until the next one is anchored, and drops the rest. */
const remember = (model: AppTooltipModel, triggerId: string, shown: Shown): AppTooltipModel => {
	const anchored = model.shown[model.triggerId]
	return {
		...model,
		isEngaged: true,
		shown:
			anchored === undefined
				? { [triggerId]: shown }
				: { [model.triggerId]: anchored, [triggerId]: shown },
	}
}

/** Closes and drops any pending open. */
const closed = (model: AppTooltipModel): AppTooltipModel => ({
	...model,
	isOpen: false,
	hoverGeneration: Num.increment(model.hoverGeneration),
})

const isEngaged = (model: AppTooltipModel): boolean =>
	model.isEngaged || model.isOpen || model.isPressingTrigger

const sideOf = (model: AppTooltipModel): Side => model.shown[model.triggerId]?.side ?? "top"

const toMessage = (event: TooltipMountEvent): AppTooltipMessage => {
	switch (event._tag) {
		case "PressedEscape":
			return AppTooltipMessage.PressedEscape()
		case "Entered":
			return AppTooltipMessage.PaintedEntry()
		case "Exited":
			return AppTooltipMessage.SettledExit()
		case "Placed":
			return AppTooltipMessage.ChangedPlacement({ side: event.side, align: event.align })
	}
}

const AppTooltipDef = Html.component({
	name: "AppTooltip",
	model: AppTooltipModel,
	message: AppTooltipMessage,
})

export const AppTooltip = AppTooltipDef.make({
	init: () => initialAppTooltip,
	update: ($, message) => {
		const model = $.model
		/** Leaving an open tooltip's trigger closes it and warms the next trigger for a moment. */
		const leave = (next: AppTooltipModel) => {
			const left = closed({ ...next, isPressingTrigger: false })
			if (!next.isOpen) return left
			const generation = Num.increment(next.warmGeneration)
			return $.set({ ...left, isWarm: true, warmGeneration: generation }).run(
				WaitWarmWindow.make({ generation }),
			)
		}
		/** A dismissal for the trigger the tooltip belongs to, which also ends the engagement. */
		const dismiss = (triggerId: string, step: (next: AppTooltipModel) => AppTooltipModel) =>
			triggerId === model.triggerId ? step({ ...model, isEngaged: false }) : model
		return AppTooltipMessage.match(message, {
			EnteredTrigger: ({ triggerId, shown }) => {
				const next = remember(
					{ ...model, closeGeneration: Num.increment(model.closeGeneration) },
					triggerId,
					shown,
				)
				// Moving between triggers of an open tooltip, or warm from the last one: open at once.
				if (next.isOpen || next.isWarm)
					return {
						...next,
						isOpen: true,
						isWarm: false,
						triggerId,
						hoverGeneration: Num.increment(next.hoverGeneration),
					}
				const generation = Num.increment(next.hoverGeneration)
				return $.set({ ...next, hoverGeneration: generation, triggerId }).run(
					(shown.isGrouped === true ? WaitGroupOpenDelay : WaitOpenDelay).make({ generation }),
				)
			},
			FocusedTrigger: ({ triggerId, shown }) => {
				const next = remember(model, triggerId, shown)
				return next.isPressingTrigger
					? { ...next, isPressingTrigger: false }
					: $.set(next).run(CheckFocusVisible.make({ triggerId }))
			},
			CheckedFocusVisible: ({ triggerId, isFocusVisible }) =>
				isFocusVisible
					? {
							...model,
							isOpen: true,
							triggerId,
							hoverGeneration: Num.increment(model.hoverGeneration),
						}
					: model,
			ChangedTriggerText: ({ triggerId, text }) => {
				const shown = model.shown[triggerId]
				return shown === undefined
					? model
					: { ...model, shown: { ...model.shown, [triggerId]: { ...shown, text } } }
			},
			RemovedTrigger: ({ triggerId }) =>
				triggerId === model.triggerId && model.isEngaged
					? closed({ ...model, isEngaged: false })
					: model,
			LeftTrigger: ({ triggerId }) => {
				if (model.isOpen && model.shown[triggerId]?.isGrouped === true) {
					if (triggerId !== model.triggerId) return model
					const generation = Num.increment(model.closeGeneration)
					return $.set({ ...model, closeGeneration: generation }).run(
						WaitCloseGrace.make({ generation }),
					)
				}
				return triggerId === model.triggerId ? leave({ ...model, isEngaged: false }) : model
			},
			ElapsedCloseGrace: ({ generation }) =>
				generation === model.closeGeneration ? leave({ ...model, isEngaged: false }) : model,
			ElapsedWarmWindow: ({ generation }) =>
				generation === model.warmGeneration ? { ...model, isWarm: false } : model,
			PressedTrigger: ({ triggerId }) =>
				dismiss(triggerId, (next) => closed({ ...next, isPressingTrigger: true })),
			BlurredTrigger: ({ triggerId }) =>
				dismiss(triggerId, (next) => (next.isOpen ? closed(next) : next)),
			ReleasedPointer: () => (model.isPressingTrigger ? { ...model, isPressingTrigger: false } : model),
			ElapsedOpenDelay: ({ generation }) =>
				generation === model.hoverGeneration ? { ...model, isOpen: true } : model,
			PressedEscape: () => closed({ ...model, isEngaged: false }),
			ChangedPlacement: ({ side, align }) => ({ ...model, placed: { side, align } }),
			PaintedEntry: () => (model.isOpen ? { ...model, isShowing: true } : model),
			SettledExit: () => (model.isOpen ? model : { ...model, isShowing: false, placed: null }),
		})
	},
	subscriptions: ({ model }) => [
		Subscription.make("app-tooltip-triggers", triggerEvents),
		isEngaged(model) && Subscription.make("app-tooltip-engaged", engagedEvents),
	],
	view: (h, model) => {
		const presence = { open: model.isOpen, isShowing: model.isShowing }
		const phase = phaseOf(presence)
		const shown = model.shown[model.triggerId]
		const requestedSide = sideOf(model)
		const placed = model.placed ?? { side: requestedSide, align: "center" }
		const isGrouped = shown?.isGrouped === true
		const placement = { "data-align": placed.align, ...stateAttributes(phase), "data-side": placed.side }
		return h.div.attrs({ class: "contents", "data-slot": "tooltip-host" }).children(
			isPopupMounted(phase) &&
				// A new popup per trigger, but one for a whole group: it moves with the pointer, never re-enters.
				h.div
					.key(`${portalId(TOOLTIP_ID)}-${isGrouped ? "group" : model.triggerId}`)
					.attrs({ "data-base-ui-portal": "", id: portalId(TOOLTIP_ID) })
					.onMount(
						MountTooltip({
							id: TOOLTIP_ID,
							open: model.isOpen,
							triggerId: model.triggerId,
							side: requestedSide,
							align: "center",
							sideOffset: 4,
						}).pipe(Mount.map(toMessage)),
					)
					.children(
						h.div
							.attrs({
								// Over a group it would cover the neighbours the pointer is heading for.
								class: cn(tooltipPositionerStyles, isGrouped && "pointer-events-none"),
								...placement,
								"data-slot": "tooltip-positioner",
								role: "presentation",
							})
							.children(
								h.div
									.attrs({
										class: cn(
											tooltipPopupStyles,
											shown?.isIconButton === true && iconButtonTooltipStyles,
											// A description's lines (a legend) stay lines.
											"whitespace-pre-line",
										),
										...placement,
										"data-base-ui-focusable": "",
										"data-slot": "tooltip-popup",
										id: popupId(TOOLTIP_ID),
										role: "tooltip",
										style: styleText({
											"--popup-width": "auto",
											"--popup-height": "auto",
										}),
										tabindex: "-1",
									})
									.children(
										h.div
											.attrs({
												class: tooltipViewportStyles,
												"data-slot": "tooltip-viewport",
											})
											.children(AppTooltipContent(h, shown)),
									),
							),
					),
		)
	},
})
