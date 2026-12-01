// @effect-diagnostics experimentalApiUsage:off
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import type { Html as FoldkitHtml, HtmlBuilder } from "foldkit/html"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { parityDifference, definedFields } from "../parity/render"
import * as FoldkitPopover from "../ui/popover"
import {
	MountPopover,
	Popover,
	PopoverDescription,
	PopoverEvents,
	type PopoverPortalOptions,
	PopoverPortal,
	type PopoverProps,
	PopoverTitle,
	PopoverWithTrigger,
	WaitPopoverHoverDelay,
	PopoverMessage,
} from "./Popover"

const ID = "filters"

type PopoverInit = NonNullable<Parameters<typeof FoldkitPopover.init>[1]>

/** Foldkit's init options; the port takes them as props, `isOpen` as its controlled `open`. */
type Case = Readonly<{ init: PopoverInit; options?: PopoverPortalOptions }>

const propsOf = ({ isOpen, ...rest }: PopoverInit): PopoverProps => ({
	id: ID,
	...rest,
	open: isOpen ?? false,
})

const foldkitPopover = (h: HtmlBuilder<unknown>, { init, options = {} }: Case): FoldkitHtml =>
	h.submodel({
		slotId: "popover",
		model: FoldkitPopover.init(ID, init),
		view: FoldkitPopover.view,
		toParentMessage: (message) => message,
		viewInputs: {
			...definedFields(options),
			toView: ({ trigger, withTrigger }) => h.div([], withTrigger(h.button([...trigger], ["Filters"]))),
			toContent: (close) => [
				FoldkitPopover.popoverTitle(h, ID, "Filters"),
				FoldkitPopover.popoverDescription(h, ID, "Narrow the list."),
				h.button([...close], ["Done"]),
			],
		},
	})

const effectUiPopover = (h: Html.H<unknown>, { init, options = {} }: Case) =>
	Popover(h, {
		props: propsOf(init),
		onEmit: (event) => event,
		view: (popover) =>
			h.div.children(
				PopoverWithTrigger(
					h,
					popover,
					popover.trigger(h.button).children("Filters"),
					PopoverPortal(h, popover, options).children(
						PopoverTitle(h, ID).children("Filters"),
						PopoverDescription(h, ID).children("Narrow the list."),
						popover.close(h.button).children("Done"),
					),
				),
			),
	})

describe("popover parity", () => {
	it("closed draws the trigger; open draws the guards, owner and portal", async () => {
		const cases: ReadonlyArray<Case> = [
			{ init: { isOpen: false } },
			{ init: { isOpen: true } },
			{
				init: { isOpen: true, side: "top", align: "end" },
				options: { hasTitle: true, hasDescription: true },
			},
			{
				init: { isOpen: true, hoverDelayMs: 200 },
				options: { className: "w-80", ariaLabel: "Filters" },
			},
			{
				init: { isOpen: true, isBare: true },
				options: { bare: { positionerClassName: "z-50", popupClassName: "rounded-md" } },
			},
			{
				init: { isOpen: false, isBare: true },
				options: { bare: { positionerClassName: "z-50", popupClassName: "rounded-md" } },
			},
		]
		for (const c of cases) {
			expect(
				await parityDifference(
					(h) => foldkitPopover(h, c),
					(h) => effectUiPopover(h, c),
				),
			).toBeNull()
		}
	})
})

// Behaviour: the trigger, Escape, outside presses, Close, hover delays and the transition.

/** Runs a scene: its `expect`, `emitted` and `expectMount` steps are the assertions. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const scene = (props: PopoverProps) =>
	HtmlScene.make(Popover, props, {
		elements: Html,
		view: (popover, h) =>
			h.div.children(
				PopoverWithTrigger(
					h,
					popover,
					popover.trigger(h.button).children("Filters"),
					PopoverPortal(h, popover, { ariaLabel: "Filters" }).children(
						PopoverTitle(h, ID).children("Filters"),
						popover.close(h.button).children("Done"),
					),
				),
			),
	})

const trigger = HtmlLocator.role("button", { name: "Filters" })
const dialog = HtmlLocator.role("dialog", { name: "Filters" })
const portal = Locator.attr("data-base-ui-portal")

const mount = (open: boolean) =>
	MountPopover({
		id: ID,
		open,
		align: "center",
		side: "bottom",
		sideOffset: 4,
		isBare: false,
		initialFocus: "popup",
		fallbackAnchorSelector: null,
	})

const closed: PopoverProps = { id: ID, open: false }
const opened: PopoverProps = { id: ID, open: true }

describe("popover scene", () => {
	it("a press on the trigger asks to open; open marks it pressed and plays the entry", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene(closed)
				s.expect(dialog)
					.toBeAbsent()
					.click(trigger)
					.emitted(PopoverEvents.RequestedOpen())
					.props(opened)
					.expectMount(mount(true))
					.expect(trigger)
					.toHaveAttribute("data-pressed", "")
					.expect(trigger)
					.toHaveAttribute("aria-expanded", "true")
					.expect(dialog)
					.toHaveAttribute("data-starting-style", "")
					.mounted(MountPopover, { _tag: "Entered" })
					.expect(dialog)
					.toHaveAttribute("data-starting-style", false)
			}),
		))

	it("the positioner's flip lands on the popup's side; Escape, outside and Close ask to close", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene(opened)
				s.expectMount(mount(true))
					.expect(dialog)
					.toHaveAttribute("data-side", "bottom")
					.mounted(MountPopover, { _tag: "Placed", side: "top", align: "center" })
					.expect(dialog)
					.toHaveAttribute("data-side", "top")
					.keydown(portal, "Escape")
					.emitted(PopoverEvents.RequestedClose())
					.mounted(MountPopover, { _tag: "PressedOutside" })
					.emitted(PopoverEvents.RequestedClose())
					.click(HtmlLocator.role("button", { name: "Done" }))
					.emitted(PopoverEvents.RequestedClose())
			}),
		))

	it("closing plays the exit and the next opening starts from the requested side", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene(opened)
				s.expectMount(mount(true))
					.mounted(MountPopover, { _tag: "Placed", side: "top", align: "center" })
					.props(closed)
					.expectMount(mount(false))
					.expect(dialog)
					.toHaveAttribute("data-ending-style", "")
					.expect(trigger)
					.toHaveAttribute("aria-controls", `${ID}-popup`)
					.mounted(MountPopover, { _tag: "Exited" })
					.expect(dialog)
					.toBeAbsent()
					.props(opened)
					.expectMount(mount(true))
					.expect(dialog)
					.toHaveAttribute("data-side", "bottom")
			}),
		))

	it("a hover open still pending when the popover is clicked open and escaped does not reopen it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ ...closed, hoverDelayMs: 300 })
				s.fire(trigger, "pointerenter")
					.expectExact(WaitPopoverHoverDelay.make({ generation: 1, millis: 300, isOpening: true }))
					.keepPending(WaitPopoverHoverDelay)
					.click(trigger)
					.emitted(PopoverEvents.RequestedOpen())
					.props({ ...opened, hoverDelayMs: 300 })
					.expectMount(mount(true))
					.keydown(portal, "Escape")
					.emitted(PopoverEvents.RequestedClose())
					.props({ ...closed, hoverDelayMs: 300 })
					.resolve(
						WaitPopoverHoverDelay,
						PopoverMessage.ElapsedHoverDelay({ generation: 1, isOpening: true }),
					)
			}),
		))

	it("hovering opens after the delay; leaving trigger and popup closes after the grace", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ ...closed, hoverDelayMs: 300 })
				s.fire(trigger, "pointerenter")
					.expectExact(WaitPopoverHoverDelay.make({ generation: 1, millis: 300, isOpening: true }))
					.resolve(
						WaitPopoverHoverDelay,
						PopoverMessage.ElapsedHoverDelay({ generation: 1, isOpening: true }),
					)
					.emitted(PopoverEvents.RequestedOpen())
					.props({ ...opened, hoverDelayMs: 300 })
					.expectMount(mount(true))
					.expect(trigger)
					.toHaveAttribute("data-pressed", false)
					.fire(trigger, "pointerleave")
					.expectExact(WaitPopoverHoverDelay.make({ generation: 2, millis: 100, isOpening: false }))
					// Reaching the popup within the grace drops the pending close.
					.keepPending(WaitPopoverHoverDelay)
					.fire(dialog, "pointerenter")
					.resolve(
						WaitPopoverHoverDelay,
						PopoverMessage.ElapsedHoverDelay({ generation: 2, isOpening: false }),
					)
					.expect(dialog)
					.toHaveAttribute("data-open", "")
					.fire(dialog, "pointerleave")
					.expectExact(WaitPopoverHoverDelay.make({ generation: 4, millis: 100, isOpening: false }))
					.resolve(
						WaitPopoverHoverDelay,
						PopoverMessage.ElapsedHoverDelay({ generation: 4, isOpening: false }),
					)
					.emitted(PopoverEvents.RequestedClose())
			}),
		))
})
