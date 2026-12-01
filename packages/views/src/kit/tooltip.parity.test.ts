// @effect-diagnostics experimentalApiUsage:off
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import * as FoldkitTooltip from "../ui/tooltip"
import {
	CheckTooltipFocusVisible,
	MountTooltip,
	Tooltip,
	TooltipMessage,
	TooltipPortal,
	type TooltipPortalOptions,
	type TooltipProps,
	WaitTooltipOpenDelay,
} from "./Tooltip"

const ID = "refreshed"
const LABEL = "Last refreshed 2 minutes ago"

/** Foldkit's init options; the port takes the same as props, `isOpen` as its `initialOpen` seed. */
type Case = Readonly<{ init: FoldkitTooltip.InitOptions; options?: TooltipPortalOptions }>

const propsOf = ({ isOpen, ...placement }: FoldkitTooltip.InitOptions): TooltipProps => ({
	id: ID,
	...placement,
	initialOpen: isOpen,
})

describe("tooltip parity", () => {
	it("closed, open, placed and laid out", async () => {
		const cases: ReadonlyArray<Case> = [
			{ init: {} },
			{ init: { isOpen: true } },
			{ init: { isOpen: true, side: "right", align: "start", sideOffset: 8 } },
			{ init: { isOpen: true }, options: { layout: "icon-button", className: "max-w-60" } },
		]
		for (const { init, options = {} } of cases) {
			expect(
				await parityDifference(
					(h) =>
						h.submodel({
							slotId: "tooltip",
							model: FoldkitTooltip.init(ID, init),
							view: FoldkitTooltip.view,
							toParentMessage: (message) => message,
							viewInputs: {
								...options,
								toView: ({ trigger, portal }) =>
									h.main(
										[],
										[
											h.button([...trigger()], ["Hover target"]),
											...(portal === null ? [] : [portal]),
										],
									),
								toContent: () => [LABEL],
							},
						}),
					(h) =>
						Tooltip(h, {
							props: propsOf(init),
							view: (tooltip) =>
								h.main.children(
									tooltip.trigger(h.button).children("Hover target"),
									TooltipPortal(h, tooltip, options)?.children(LABEL),
								),
						}),
				),
			).toBeNull()
		}
	})

	it("one tooltip over several triggers marks only the one it is anchored to", async () => {
		const ids = [`${ID}-trigger`, "rail-traces"]
		expect(
			await parityDifference(
				(h) =>
					h.submodel({
						slotId: "tooltip",
						model: FoldkitTooltip.init(ID, { isOpen: true }),
						view: FoldkitTooltip.view,
						toParentMessage: (message) => message,
						viewInputs: {
							triggerIds: ids,
							toView: ({ trigger, portal }) =>
								h.nav(
									[],
									[
										h.a([...trigger(`${ID}-trigger`)], ["Logs"]),
										h.a([...trigger("rail-traces")], ["Traces"]),
										...(portal === null ? [] : [portal]),
									],
								),
							toContent: (id) => [id],
						},
					}),
				(h) =>
					Tooltip(h, {
						props: { id: ID, initialOpen: true },
						view: (tooltip) =>
							h.nav.children(
								tooltip.trigger(h.a).children("Logs"),
								tooltip.trigger(h.a, "rail-traces").children("Traces"),
								TooltipPortal(h, tooltip)?.children(tooltip.triggerId),
							),
					}),
			),
		).toBeNull()
	})
})

// Behaviour: the open delay, keyboard focus, presses, Escape and re-anchoring.

/** Runs a scene: its `expect`, `emitted` and `expectMount` steps are the assertions. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const scene = (props: TooltipProps) =>
	HtmlScene.make(Tooltip, props, {
		elements: Html,
		view: (tooltip, h) =>
			h.main.children(
				tooltip.trigger(h.button).children("Hover target"),
				tooltip.trigger(h.button, "second").children("Second"),
				TooltipPortal(h, tooltip)?.children(LABEL),
			),
	})

const trigger = HtmlLocator.role("button", { name: "Hover target" })
const second = HtmlLocator.role("button", { name: "Second" })
const label = Locator.text(LABEL)
const positioner = Locator.attr("data-slot", "tooltip-positioner")

const mount = (open: boolean, anchor = `${ID}-trigger`) =>
	MountTooltip({ id: ID, open, triggerId: anchor, side: "top", align: "center", sideOffset: 4 })

describe("tooltip scene", () => {
	it("resting on the trigger opens it only after the open delay", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ id: ID })
				s.fire(trigger, "pointerenter")
					.expectExact(WaitTooltipOpenDelay.make({ generation: 1, millis: 600 }))
					.expect(label)
					.toBeAbsent()
					.resolve(WaitTooltipOpenDelay, TooltipMessage.ElapsedOpenDelay({ generation: 1 }))
					.expectMount(mount(true))
					.expect(label)
					.toExist()
					.expect(trigger)
					.toHaveAttribute("data-popup-open", "")
					.expect(positioner)
					.toHaveAttribute("data-starting-style", "")
					.mounted(MountTooltip, { _tag: "Entered" })
					.expect(positioner)
					.toHaveAttribute("data-starting-style", false)
			}),
		))

	it("the provider's delay replaces Base UI's 600 ms", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ id: ID, openDelayMs: 250 })
				s.fire(trigger, "pointerenter")
					.expectExact(WaitTooltipOpenDelay.make({ generation: 1, millis: 250 }))
					.resolve(WaitTooltipOpenDelay, TooltipMessage.ElapsedOpenDelay({ generation: 1 }))
					.expectMount(mount(true))
			}),
		))

	it("leaving before the delay drops the pending open", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ id: ID })
				s.fire(trigger, "pointerenter")
					.keepPending(WaitTooltipOpenDelay)
					.fire(trigger, "pointerleave")
					.resolve(WaitTooltipOpenDelay, TooltipMessage.ElapsedOpenDelay({ generation: 1 }))
					.expect(label)
					.toBeAbsent()
			}),
		))

	it("pressing the trigger closes an open tooltip: the exit plays, then it leaves", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ id: ID, initialOpen: true })
				s.expectMount(mount(true))
					.fire(trigger, "pointerdown")
					.expectMount(mount(false))
					.expect(positioner)
					.toHaveAttribute("data-closed", "")
					.expect(positioner)
					.toHaveAttribute("data-ending-style", "")
					.expect(trigger)
					.toHaveAttribute("data-popup-open", false)
					.mounted(MountTooltip, { _tag: "Exited" })
					.expect(label)
					.toBeAbsent()
			}),
		))

	it("Escape on the focused trigger closes an open tooltip", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ id: ID, initialOpen: true })
				s.expectMount(mount(true))
					.keydown(trigger, "Escape")
					.expectDefaultPrevented()
					.expectMount(mount(false))
					.expect(positioner)
					.toHaveAttribute("data-closed", "")
			}),
		))

	it("Escape anywhere closes a tooltip the pointer opened, as Base UI dismisses from the document", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ id: ID })
				s.fire(trigger, "pointerenter")
					.resolve(WaitTooltipOpenDelay, TooltipMessage.ElapsedOpenDelay({ generation: 1 }))
					.expectMount(mount(true))
					.mounted(MountTooltip, { _tag: "Entered" })
					.mounted(MountTooltip, { _tag: "PressedEscape" })
					.expectMount(mount(false))
					.expect(positioner)
					.toHaveAttribute("data-closed", "")
			}),
		))

	it("keyboard focus opens it at once; a press's focus does not", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ id: ID })
				s.fire(trigger, "focusin", { within: false })
					.expectExact(CheckTooltipFocusVisible.make({ triggerId: `${ID}-trigger` }))
					.resolve(
						CheckTooltipFocusVisible,
						TooltipMessage.CheckedFocusVisible({
							triggerId: `${ID}-trigger`,
							isFocusVisible: true,
						}),
					)
					.expectMount(mount(true))
					.expect(label)
					.toExist()
					.mounted(MountTooltip, { _tag: "Entered" })
					.fire(trigger, "focusout", { within: false, disabled: false })
					.expectMount(mount(false))
					.expect(positioner)
					.toHaveAttribute("data-closed", "")
					.fire(trigger, "pointerdown")
					.fire(trigger, "focusin", { within: false })
					.expectNone()
			}),
		))

	it("moving to another trigger of an open tooltip re-anchors it at once", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ id: ID, initialOpen: true })
				s.expectMount(mount(true))
					.fire(second, "pointerenter")
					.expectNone()
					.expectMount(mount(true, "second"))
					.expect(second)
					.toHaveAttribute("data-popup-open", "")
					.expect(trigger)
					.toHaveAttribute("data-popup-open", false)
			}),
		))
})
