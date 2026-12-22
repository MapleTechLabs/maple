import { Html, HtmlCommand } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import type { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { expect, it } from "vitest"

import { MeasureTabIndicator, Tabs, TabsEvents, type TabsLook, TabsMarkup } from "./Tabs"

const props = { idBase: 4, values: ["inbox", "rules", "routing"], selected: "rules" }
const labels = ["Inbox", "Rules", "Routing"]

const RECT = { left: 64, right: 81, top: 4, bottom: 5, width: 62, height: 32 }
const tab = (name: string) => HtmlLocator.role("tab", { name })
const panel = HtmlLocator.role("tabpanel")

/** Each tab's `tabindex`, in order: exactly one holds the tab stop. */
const tabStops = (nodes: ReadonlyArray<Locator.Node>) => Arr.map(nodes, (node) => node.attrs?.tabindex)
const tabs = HtmlLocator.role("tab")
const look: TabsLook<never> = { labels, panel: (value) => [`${value} panel`] }

/** A Scene run in its own scope, so the end check runs when the test's steps are done. */
const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const scene = (
	lockedReason?: (value: string) => string | undefined,
	isPanelTabStop?: (value: string) => boolean,
) =>
	HtmlScene.make(Tabs, props, {
		elements: Html,
		view: (tabs, h) => TabsMarkup(h, tabs, h.props, { ...look, lockedReason, isPanelTabStop }),
	})

it("tabs scene", async () => {
	// a click asks the parent to select, and records the activation direction
	await run(
		Effect.gen(function* () {
			const s = yield* scene()
			s.mounted(MeasureTabIndicator, RECT)
				.click(tab("Routing"))
				.emitted(TabsEvents.Selected({ value: "routing" }))
				.props({ ...props, selected: "routing" })
				.expect(tab("Routing"))
				.toHaveAttribute("aria-selected", "true")
				.expect(tab("Routing"))
				.toHaveAttribute("data-activation-direction", "right")
				.expect(tab("Rules"))
				.toHaveAttribute("aria-selected", "false")
				.expect(panel)
				.toHaveText("routing panel")
				.click(tab("Inbox"))
				.emitted(TabsEvents.Selected({ value: "inbox" }))
				.props({ ...props, selected: "inbox" })
				.expect(tab("Inbox"))
				.toHaveAttribute("data-activation-direction", "left")
				.expect(panel)
				.toHaveText("inbox panel")
			expect(tabStops(s.all(tabs))).toEqual(["0", "-1", "-1"])
			expect(s.all(panel)).toHaveLength(1)
		}),
	)

	// a panel is a tab stop, unless its own content holds one
	await run(
		Effect.gen(function* () {
			const s = yield* scene(undefined, (value) => value !== "routing")
			s.mounted(MeasureTabIndicator, RECT)
				.expect(panel)
				.toHaveAttribute("tabindex", "0")
				.props({ ...props, selected: "routing" })
				.expect(panel)
				.toHaveAttribute("tabindex", "-1")
		}),
	)

	// arrow keys move focus without selecting and wrap at the ends
	await run(
		Effect.gen(function* () {
			const s = yield* scene()
			s.mounted(MeasureTabIndicator, RECT).keydown(tab("Rules"), "ArrowRight")
			expect(s.defaultPrevented).toBe(true)
			s.expectExact(HtmlCommand.Focus)
				.resolve(HtmlCommand.Focus, { found: true })
				.expect(tab("Routing"))
				.toHaveAttribute("tabindex", "0")
				.expect(tab("Routing"))
				.toHaveAttribute("aria-selected", "false")
				.expect(tab("Rules"))
				.toHaveAttribute("aria-selected", "true")
				.expect(tab("Rules"))
				.toHaveAttribute("tabindex", "-1")
				.keydown(tab("Routing"), "ArrowRight")
				.resolve(HtmlCommand.Focus, { found: true })
				.expect(tab("Inbox"))
				.toHaveAttribute("tabindex", "0")
				.keydown(tab("Inbox"), "ArrowLeft")
				.resolve(HtmlCommand.Focus, { found: true })
				.expect(tab("Routing"))
				.toHaveAttribute("tabindex", "0")
				.keydown(tab("Routing"), "Home")
				.resolve(HtmlCommand.Focus, { found: true })
				.expect(tab("Inbox"))
				.toHaveAttribute("tabindex", "0")
				.keydown(tab("Inbox"), "End")
				.resolve(HtmlCommand.Focus, { found: true })
				.expect(tab("Routing"))
				.toHaveAttribute("tabindex", "0")
		}),
	)

	// a locked tab shows its reason and does not select; the selected tab never locks
	await run(
		Effect.gen(function* () {
			const s = yield* scene(() => "Needs Manage routing")
			s.mounted(MeasureTabIndicator, RECT)
				.expect(tab("Routing"))
				.toHaveAttribute("aria-disabled", "true")
				.expect(tab("Routing"))
				.toHaveAttribute("data-tooltip", "Needs Manage routing")
				.expect(tab("Rules"))
				.toHaveAttribute("aria-disabled", "false")
				.expect(tab("Rules"))
				.toHaveAttribute("data-tooltip", false)
				.expect(panel)
				.toHaveText("rules panel")
			// A locked tab carries no click handler, so a click cannot select it.
			expect(() => s.click(tab("Routing"))).toThrow(/nothing handles "click"/)
		}),
	)
})

it("vertical tabs wrap with Up and Down without selecting until activation", async () => {
	await run(
		Effect.gen(function* () {
			const s = yield* scene()
			const vertical = { ...props, orientation: "vertical" as const }
			s.mounted(MeasureTabIndicator, RECT)
				.props(vertical)
				.expect(HtmlLocator.role("tablist"))
				.toHaveAttribute("aria-orientation", "vertical")
				.keydown(tab("Rules"), "ArrowRight")
				.expectIgnored()
				.expect(tab("Rules"))
				.toHaveAttribute("tabindex", "0")
				.keydown(tab("Rules"), "ArrowDown")
				.resolve(HtmlCommand.Focus, { found: true })
				.expect(tab("Routing"))
				.toHaveAttribute("tabindex", "0")
				.expect(tab("Rules"))
				.toHaveAttribute("aria-selected", "true")
				.keydown(tab("Routing"), "ArrowDown")
				.resolve(HtmlCommand.Focus, { found: true })
				.expect(tab("Inbox"))
				.toHaveAttribute("tabindex", "0")
				.keydown(tab("Inbox"), "ArrowUp")
				.resolve(HtmlCommand.Focus, { found: true })
				.click(tab("Routing"))
				.emitted(TabsEvents.Selected({ value: "routing" }))
				.props({ ...vertical, selected: "routing" })
				.expect(tab("Routing"))
				.toHaveAttribute("data-activation-direction", "down")
			expect(tabStops(s.all(tabs))).toEqual(["-1", "-1", "0"])
		}),
	)
})
