// @effect-diagnostics experimentalApiUsage:off
import { Html } from "@effect/ui/html"
import { HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import * as FoldkitHoverCard from "../ui/hover-card"
import {
	HoverCard,
	HoverCardMessage,
	HoverCardPortal,
	type HoverCardProps,
	MountHoverCard,
	WaitHoverCardDelay,
} from "./HoverCard"

const ID = "commit"

/** Foldkit's init options as the port's props, `isOpen` as its `initialOpen` seed. */
const propsOf = ({ isOpen, ...rest }: FoldkitHoverCard.InitOptions): HoverCardProps => ({
	id: ID,
	...rest,
	initialOpen: isOpen,
})

describe("hover card parity", () => {
	it("closed, open, placed, a readout and with a class", async () => {
		// An empty class merges to nothing in both.
		const cases: ReadonlyArray<Readonly<{ init: FoldkitHoverCard.InitOptions; className: string }>> = [
			{ init: {}, className: "" },
			{ init: { isOpen: true }, className: "" },
			{ init: { isOpen: true, side: "left", align: "end" }, className: "w-96" },
			{ init: { isOpen: true, interactive: false }, className: "" },
		]
		for (const { init, className } of cases) {
			expect(
				await parityDifference(
					(h) =>
						h.submodel({
							slotId: "hover-card",
							model: FoldkitHoverCard.init(ID, init),
							view: FoldkitHoverCard.view,
							toParentMessage: (message) => message,
							viewInputs: {
								className,
								triggerIds: ["commit-b"],
								toView: ({ trigger, triggerFor, portal }) =>
									h.div(
										[],
										[
											h.a([...trigger], ["a1b2c3"]),
											h.a([...triggerFor("commit-b")], ["d4e5f6"]),
											...(portal === null ? [] : [portal]),
										],
									),
								toContent: (id) => [h.p([], [id])],
							},
						}),
					(h) =>
						HoverCard(h, {
							props: propsOf(init),
							view: (hoverCard) =>
								h.div.children(
									hoverCard.trigger(h.a).children("a1b2c3"),
									hoverCard.trigger(h.a, "commit-b").children("d4e5f6"),
									HoverCardPortal(h, hoverCard, className)?.children(
										h.p.children(hoverCard.triggerId),
									),
								),
						}),
				),
			).toBeNull()
		}
	})
})

// Behaviour: the open and close delays, crossing into the card, re-anchoring and Escape.

/** Runs a scene: its `expect`, `emitted` and `expectMount` steps are the assertions. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const scene = (props: HoverCardProps) =>
	HtmlScene.make(HoverCard, props, {
		elements: Html,
		view: (hoverCard, h) =>
			h.div.children(
				hoverCard.trigger(h.a).children("a1b2c3"),
				hoverCard.trigger(h.a, "commit-b").children("d4e5f6"),
				HoverCardPortal(h, hoverCard)?.children(h.p.children(`Card for ${hoverCard.triggerId}`)),
			),
	})

const first = Locator.text("a1b2c3")
const second = Locator.text("d4e5f6")
const card = Locator.attr("data-slot", "hover-card-content")

const mount = (open: boolean, anchor = `${ID}-trigger`) =>
	MountHoverCard({
		id: ID,
		open,
		triggerId: anchor,
		side: "bottom",
		align: "center",
		sideOffset: 4,
		alignOffset: 4,
	})

describe("hover card scene", () => {
	it("resting on a trigger opens the card after 600 ms, anchored to it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ id: ID })
				s.fire(second, "pointerenter")
					.expectExact(WaitHoverCardDelay.make({ generation: 1, isOpening: true, delayMs: 600 }))
					.expect(card)
					.toBeAbsent()
					.resolve(
						WaitHoverCardDelay,
						HoverCardMessage.ElapsedHoverDelay({ generation: 1, isOpening: true }),
					)
					.expectMount(mount(true, "commit-b"))
					.expect(card)
					.toHaveText("Card for commit-b")
					.expect(second)
					.toHaveAttribute("data-popup-open", "")
			}),
		))

	it("leaving the trigger closes after 300 ms unless the pointer reaches the card", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ id: ID, initialOpen: true })
				s.expectMount(mount(true))
					.mounted(MountHoverCard, { _tag: "Entered" })
					.fire(first, "pointerleave")
					.expectExact(WaitHoverCardDelay.make({ generation: 1, isOpening: false, delayMs: 300 }))
					.keepPending(WaitHoverCardDelay)
					.fire(card, "pointerenter")
					.resolve(
						WaitHoverCardDelay,
						HoverCardMessage.ElapsedHoverDelay({ generation: 1, isOpening: false }),
					)
					.expect(card)
					.toHaveAttribute("data-open", "")
					.fire(card, "pointerleave")
					.resolve(
						WaitHoverCardDelay,
						HoverCardMessage.ElapsedHoverDelay({ generation: 3, isOpening: false }),
					)
					.expectMount(mount(false))
					.expect(card)
					.toHaveAttribute("data-ending-style", "")
					.mounted(MountHoverCard, { _tag: "Exited" })
					.expect(card)
					.toBeAbsent()
			}),
		))

	it("a readout closes after 80 ms, so the gap to a neighbouring trigger does not close it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ id: ID, initialOpen: true, interactive: false })
				s.expectMount(mount(true))
					.fire(first, "pointerleave")
					.expectExact(WaitHoverCardDelay.make({ generation: 1, isOpening: false, delayMs: 80 }))
					.keepPending(WaitHoverCardDelay)
					.fire(second, "pointerenter")
					.expectMount(mount(true, "commit-b"))
					.resolve(
						WaitHoverCardDelay,
						HoverCardMessage.ElapsedHoverDelay({ generation: 1, isOpening: false }),
					)
					.expect(card)
					.toHaveText("Card for commit-b")
			}),
		))

	it("Escape on the trigger or the card closes it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene({ id: ID, initialOpen: true })
				s.expectMount(mount(true))
					.mounted(MountHoverCard, { _tag: "Entered" })
					.keydown(first, "Escape")
					.expectDefaultPrevented()
					.expectMount(mount(false))
					.expect(card)
					.toHaveAttribute("data-closed", "")
			}),
		))
})
