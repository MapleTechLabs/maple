// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import { collapsible, collapsibleTrigger } from "../ui/collapsible"
import { Collapsible, CollapsibleEvents, CollapsibleTrigger, CollapsibleView } from "./Collapsible"

describe("collapsible parity", () => {
	it("the controlled view, closed and open, with and without classes", async () => {
		for (const options of [
			{ isOpen: false, panelId: "p1" },
			{ isOpen: true, panelId: "p1" },
			{ isOpen: true, panelId: "p2", triggerClassName: "flex w-full", panelClassName: "pt-2" },
		]) {
			expect(
				await parityDifference(
					(h) =>
						collapsible(h, { ...options, onToggle: "Toggled", trigger: ["Details"] }, [
							h.p([], ["Body"]),
						]),
					(h) =>
						CollapsibleView(h, { ...options, onToggle: "Toggled", trigger: ["Details"] }, [
							h.p.children("Body"),
						]),
				),
			).toBeNull()
		}
	})

	it("the trigger alone", async () => {
		for (const options of [
			{ isOpen: false, panelId: "p1" },
			{ isOpen: true, panelId: "p1", className: "x" },
			{ isOpen: true },
		]) {
			expect(
				await parityDifference(
					(h) => collapsibleTrigger(h, { ...options, onToggle: "Toggled" }, ["Details"]),
					(h) => CollapsibleTrigger(h, options).on("click", "Toggled").children("Details"),
				),
			).toBeNull()
		}
	})

	it("the stateful one at its first render, closed and opened by its seed", async () => {
		for (const initialOpen of [false, true]) {
			expect(
				await parityDifference(
					(h) =>
						collapsible(
							h,
							{
								isOpen: initialOpen,
								onToggle: "Toggled",
								panelId: "p1",
								trigger: [h.span([], ["Details"])],
								triggerClassName: "t",
								panelClassName: "p",
							},
							[h.p([], ["Body"])],
						),
					(h) =>
						Collapsible(h, {
							props: { panelId: "p1", initialOpen, triggerClassName: "t", panelClassName: "p" },
							slots: { trigger: h.span.children("Details"), panel: h.p.children("Body") },
						}),
				),
			).toBeNull()
		}
	})
})

/** A Scene run in its own scope, so the end check runs when the test's steps are done. */
const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

// The one button; the scene names nothing from slot text.
const trigger = HtmlLocator.role("button")
const body = Locator.text("Body")

describe("collapsible scene", () => {
	it("a click opens the panel and another closes it, telling the parent each time", () =>
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(
					Collapsible,
					{ panelId: "p1" },
					{ slots: (h) => ({ trigger: "Details", panel: h.p("Body") }) },
				)
				s.expect(trigger)
					.toHaveAttribute("aria-expanded", "false")
					.expect(trigger)
					.toHaveAttribute("aria-controls", false)
					.expect(body)
					.toBeAbsent()
					.click(trigger)
					.emitted(CollapsibleEvents.Toggled({ open: true }))
					.expect(trigger)
					.toHaveAttribute("aria-expanded", "true")
					.expect(trigger)
					.toHaveAttribute("aria-controls", "p1")
					.expect(trigger)
					.toHaveAttribute("data-panel-open", "")
					.expect(body)
					.toExist()
					.click(trigger)
					.emitted(CollapsibleEvents.Toggled({ open: false }))
					.expect(body)
					.toBeAbsent()
				expect(s.get(trigger).attrs?.["aria-expanded"]).toBe("false")
			}),
		))

	it("starts open when seeded open", () =>
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(
					Collapsible,
					{ panelId: "p1", initialOpen: true },
					{ slots: (h) => ({ trigger: "Details", panel: h.p("Body") }) },
				)
				s.expect(body)
					.toExist()
					.click(trigger)
					.emitted(CollapsibleEvents.Toggled({ open: false }))
				expect(s.all(HtmlLocator.role("button"))).toHaveLength(1)
				expect(s.query(body)).toBeUndefined()
			}),
		))
})
