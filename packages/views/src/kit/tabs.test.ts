// @effect-diagnostics experimentalApiUsage:off
import { Html, HtmlCommand } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import type { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { effectUiHtml, firstDifference, foldkitHtml } from "../parity/render"
import { init, type Message } from "../ui/tabs"
import { view, type TabsViewInputs } from "../ui/tabs-view"
import { MeasureTabIndicator, Tabs, TabsEvents, type TabsLook, TabsMarkup, TabsView } from "./Tabs"

const props = { idBase: 4, values: ["inbox", "rules", "routing"], selected: "rules" }
const labels = ["Inbox", "Rules", "Routing"]

/** The Foldkit Tabs at its first render, against the port with the same props and look. */
const parity = async (inputs: TabsViewInputs, look: TabsLook<unknown>) =>
	firstDifference(
		await foldkitHtml<Message>((h) => view(init(props), inputs, h)),
		await effectUiHtml((h) => TabsView(h, { ...props, ...look, onSelect: (value) => value })),
	)

describe("tabs parity", () => {
	it("the default strip with a panel per value", async () => {
		const panel = (value: string) => [`${value} panel`]
		expect(await parity({ labels, panel }, { labels, panel })).toBeNull()
	})

	it("underline, classes, aria label, per-value panel classes and tab content", async () => {
		const common = {
			variant: "underline",
			className: "mt-2",
			listClassName: "w-full",
			panelClassName: "pt-4",
			tabClassName: "px-2",
			ariaLabel: "Sections",
			panelClassNameFor: (value: string) => (value === "rules" ? "space-y-2" : undefined),
			panel: (value: string) => [`${value} panel`],
		} as const
		expect(
			await parity(
				{ ...common, labels, tabContent: (value, label) => [`${value}:`, label] },
				{ ...common, labels, tabContent: (value, label) => [`${value}:`, label] },
			),
		).toBeNull()
	})

	it("a wrapped list, values without panels and a locked tab", async () => {
		const panel = (value: string) => (value === "inbox" ? undefined : [`${value} panel`])
		const lockedReason = (value: string) => (value === "routing" ? "Needs Manage routing" : undefined)
		expect(
			await parity(
				{ labels, panel, lockedReason, wrapList: (list) => list },
				{ labels, panel, lockedReason, wrapList: (list) => list },
			),
		).toBeNull()
	})

	it("hasPanel without building other panels, and a selection with no panel", async () => {
		const panel = (value: string) => (value === "rules" ? undefined : [`${value} panel`])
		expect(
			await parity({ labels, panel, hasPanel: () => true }, { labels, panel, hasPanel: () => true }),
		).toBeNull()
	})

	it("builds no panel after the selected one when no hasPanel is given", async () => {
		const built: Array<string> = []
		const panel = (value: string) => {
			built.push(value)
			return value === "inbox" ? undefined : [`${value} panel`]
		}
		expect(await parity({ labels, panel }, { labels, panel })).toBeNull()
		built.length = 0
		await effectUiHtml((h) => TabsView(h, { ...props, labels, panel, onSelect: (value) => value }))
		expect(Arr.contains(built, "routing")).toBe(false)
	})
})

const RECT = { left: 64, right: 81, top: 4, bottom: 5, width: 62, height: 32 }
const tab = (name: string) => HtmlLocator.role("tab", { name })
const panel = HtmlLocator.role("tabpanel")
const indicator = HtmlLocator.role("presentation", { hidden: true })
/** Each tab's `tabindex`, in order: exactly one holds the tab stop. */
const tabStops = (nodes: ReadonlyArray<Locator.Node>) => Arr.map(nodes, (node) => node.attrs?.tabindex)
const tabs = HtmlLocator.role("tab")
const look: TabsLook<never> = { labels, panel: (value) => [`${value} panel`] }

/** A Scene run in its own scope, so the end check runs when the test's steps are done. */
const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const scene = (lockedReason?: (value: string) => string | undefined) =>
	HtmlScene.make(Tabs, props, {
		elements: Html,
		view: (tabs, h) => TabsMarkup(h, tabs, h.props, { ...look, lockedReason }),
	})

describe("tabs scene", () => {
	it("the selected tab holds the tab stop and labels its panel", () =>
		run(
			Effect.gen(function* () {
				const s = yield* scene()
				s.mounted(MeasureTabIndicator, RECT)
					.expect(tab("Rules"))
					.toHaveAttribute("aria-selected", "true")
					.expect(tab("Rules"))
					.toHaveAttribute("tabindex", "0")
					.expect(tab("Rules"))
					.toHaveAttribute("aria-controls", "base-ui-_r_7_")
					.expect(tab("Inbox"))
					.toHaveAttribute("tabindex", "-1")
					.expect(tab("Inbox"))
					.toHaveAttribute("aria-controls", false)
					.expect(panel)
					.toHaveText("rules panel")
					.expect(panel)
					.toHaveAttribute("aria-labelledby", "base-ui-_r_5_")
				expect(tabStops(s.all(tabs))).toEqual(["-1", "0", "-1"])
			}),
		))

	it("a click asks the parent to select, and records the activation direction", () =>
		run(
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
		))

	it("a click on the selected tab asks for nothing", () =>
		run(
			Effect.gen(function* () {
				const s = yield* scene()
				s.mounted(MeasureTabIndicator, RECT)
					.click(tab("Rules"))
					.expect(tab("Rules"))
					.toHaveAttribute("data-activation-direction", "none")
					.expect(tab("Rules"))
					.toHaveAttribute("tabindex", "0")
				expect(tabStops(s.all(tabs))).toEqual(["-1", "0", "-1"])
			}),
		))

	it("arrow keys move focus without selecting and wrap at the ends", () =>
		run(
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
		))

	it("other keys are left to the browser", () =>
		run(
			Effect.gen(function* () {
				const s = yield* scene()
				s.mounted(MeasureTabIndicator, RECT).keydown(tab("Rules"), "Tab")
				expect(s.defaultPrevented).toBe(false)
				s.expectIgnored()
			}),
		))

	it("a locked tab shows its reason and does not select; the selected tab never locks", () =>
		run(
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
		))

	it("the indicator is hidden until measured, then carries Base UI's CSS variables", () =>
		run(
			Effect.gen(function* () {
				const s = yield* scene()
				s.expect(indicator)
					.toHaveAttribute("style", false)
					.mounted(MeasureTabIndicator, RECT)
					.expect(HtmlLocator.role("presentation"))
					.toHaveAttribute(
						"style",
						"--active-tab-left: 64px; --active-tab-right: 81px; --active-tab-top: 4px; --active-tab-bottom: 5px; --active-tab-width: 62px; --active-tab-height: 32px;",
					)
				expect(s.get(HtmlLocator.role("presentation")).attrs?.hidden).toBeUndefined()
				// The same rect again changes nothing.
				s.mounted(MeasureTabIndicator, RECT)
			}),
		))
})
