/** The errors list's DOM listeners: the row checkbox's Shift-click, and the list keys. */
import { isDialogOpen, isEditableTarget } from "@maple/ui/lib/keyboard"
import { Mount } from "effect/ui"
import { Effect, Option, Queue, Stream } from "effect"
import { eventsFilterMapPreventDefault } from "@maple/views/lib/dom-events"
import { HubMessage } from "./hub-messages"

/**
 * The row checkbox's click, with Shift: the list listens in the capture phase and reports the row,
 * so the click never reaches the row's link and a Shift press starts no text selection.
 */
export const MountRowSelect = Mount.makeStream("MountErrorsRowSelect", {}, (element: HTMLElement) =>
	Stream.callback<HubMessage>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const laneOf = (event: Event) =>
					event.target instanceof Element ? event.target.closest("[data-row-select]") : null
				const onClick = (event: Event) => {
					// A picker trigger inside the row's link opens its popover, never the issue.
					if (event.target instanceof Element && event.target.closest("[data-picker]") !== null)
						event.preventDefault()
					// A screen reader's click has no pointer and lands on the box, which toggles itself.
					if (
						event instanceof MouseEvent &&
						event.detail === 0 &&
						event.target instanceof Element &&
						event.target.closest('[role="checkbox"]') !== null
					)
						return
					const id = laneOf(event)?.getAttribute("data-row-select")
					if (!(event instanceof MouseEvent) || id === null || id === undefined) return
					event.preventDefault()
					event.stopPropagation()
					Queue.offerUnsafe(queue, HubMessage.ClickedRowSelect({ id, isShift: event.shiftKey }))
				}
				const onMouseDown = (event: Event) => {
					if (event instanceof MouseEvent && event.shiftKey && laneOf(event) !== null)
						event.preventDefault()
				}
				element.addEventListener("click", onClick, true)
				element.addEventListener("mousedown", onMouseDown, true)
				return { onClick, onMouseDown }
			}),
			({ onClick, onMouseDown }) =>
				Effect.sync(() => {
					element.removeEventListener("click", onClick, true)
					element.removeEventListener("mousedown", onMouseDown, true)
				}),
		),
	),
)

const LIST_KEYS = new Set([
	"j",
	"J",
	"k",
	"K",
	"ArrowDown",
	"ArrowUp",
	"Enter",
	"x",
	"X",
	"Escape",
	"s",
	"S",
	"p",
	"P",
])

const isInteractive = (target: EventTarget | null): boolean =>
	target instanceof HTMLElement &&
	target.closest("button, a, [role='button'], [role='menuitem'], [role='option']") !== null

/** The list's keys, from anywhere on the page, while no dialog is open and no field has focus. */
export const listKeys: Stream.Stream<HubMessage> = eventsFilterMapPreventDefault({
	target: () => document,
	type: "keydown",
	filterMapEvent: (event) => {
		if (!LIST_KEYS.has(event.key) || event.metaKey || event.ctrlKey || event.altKey) return Option.none()
		// Shift only extends `x`; Shift with any other key is not a list key.
		if (event.shiftKey && event.key !== "X" && event.key !== "x") return Option.none()
		if (isEditableTarget(event.target) || isDialogOpen()) return Option.none()
		if (event.key === "Enter" && isInteractive(event.target)) return Option.none()
		return Option.some(HubMessage.PressedListKey({ key: event.key, isShift: event.shiftKey }))
	},
})

/** The filter rail is in the DOM; its counts and environments are asked for from then on. */
export const MountFilterRail = Mount.makeStream("MountErrorsFilterRail", {}, () =>
	Stream.make(HubMessage.MountedFilterRail()),
)
