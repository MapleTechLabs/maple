// @effect-diagnostics experimentalApiUsage:off
import { Html, HtmlCommand } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, it } from "vitest"
import {
	MountNavigationMenu,
	NavigationMenu,
	type NavigationMenuItem,
	NavigationMenuMessage,
	NavigationMenuView,
	WaitHoverDelay,
} from "./NavigationMenu"

const ITEMS: ReadonlyArray<NavigationMenuItem<never>> = [
	{ _tag: "Trigger", value: "product", label: "Product", content: ["Traces"] },
	{ _tag: "Trigger", value: "docs", label: "Docs", content: ["Guides and API reference."] },
	{ _tag: "Link", label: "Pricing", href: "#pricing" },
]

const sceneOf = (props: { readonly id: string; readonly initialValue?: string }) =>
	HtmlScene.make(NavigationMenu, props, {
		elements: Html,
		view: (nav, h) => NavigationMenuView(h, nav, { items: ITEMS }),
	})

/** Runs a scene: its `expect`, `emitted`, `resolve` and `expectMount` steps are the assertions. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const product = HtmlLocator.role("button", { name: /^Product/ })
const docs = HtmlLocator.role("button", { name: /^Docs/ })
const content = Locator.attr("data-slot", "navigation-menu-content")
const popup = Locator.attr("id", "nav-popup")
const FOUND = { found: true }
const mountFor = (value: string) => MountNavigationMenu({ id: "nav", value, align: "start" })

describe("navigation menu scene", () => {
	it("an initial value renders that item open; its trigger is expanded and the others are not", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* sceneOf({ id: "nav", initialValue: "product" })
				s.expectMount(mountFor("product"))
					.expect(product)
					.toHaveAttributes({ "aria-expanded": "true", "aria-controls": "nav-popup" })
					.expect(docs)
					.toHaveAttribute("aria-expanded", "false")
					.expect(content)
					.toHaveText("Traces")
			}),
		))

	it("a click opens a closed trigger's content and a second click closes it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* sceneOf({ id: "nav" })
				s.click(product)
					.expectMount(mountFor("product"))
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.expect(content)
					.toHaveText("Traces")
					.click(product)
					.expect(popup)
					.toHaveAttribute("data-ending-style", "")
					.resolve(HtmlCommand.WaitForAnimations, FOUND)
					.expect(popup)
					.toBeAbsent()
			}),
		))

	it("hovering another trigger switches the content after the delay; a stale delay is dropped", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* sceneOf({ id: "nav", initialValue: "product" })
				s.expectMount(mountFor("product"))
					.fire(docs, "pointerenter")
					.expectExact(WaitHoverDelay)
					.keepPending(WaitHoverDelay)
					// The pointer moves into the popup before the delay ends: the switch is dropped.
					.fire(popup, "pointerenter")
					.resolve(
						WaitHoverDelay,
						NavigationMenuMessage.ElapsedHoverDelay({ generation: 1, value: "docs" }),
					)
					.expect(content)
					.toHaveText("Traces")
					.fire(docs, "pointerenter")
					.resolve(
						WaitHoverDelay,
						NavigationMenuMessage.ElapsedHoverDelay({ generation: 3, value: "docs" }),
					)
					.expectMount(mountFor("docs"))
					.expect(content)
					.toHaveText("Guides and API reference.")
			}),
		))

	it("Escape closes the menu and hands focus back to the open item's trigger", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* sceneOf({ id: "nav", initialValue: "product" })
				s.expectMount(mountFor("product"))
					.keydown(popup, "Escape")
					.expectExact(HtmlCommand.WaitForAnimations, HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, FOUND)
					.expect(product)
					.toHaveAttribute("aria-expanded", "false")
					.resolve(HtmlCommand.WaitForAnimations, FOUND)
			}),
		))

	it("tabbing past the popup and a press outside both close it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* sceneOf({ id: "nav", initialValue: "product" })
				s.expectMount(mountFor("product"))
					.mounted(MountNavigationMenu, NavigationMenuMessage.TabbedOut())
					.expect(product)
					.toHaveAttribute("aria-expanded", "false")
					.resolve(HtmlCommand.WaitForAnimations, FOUND)
					.click(docs)
					.expectMount(mountFor("docs"))
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.mounted(MountNavigationMenu, NavigationMenuMessage.PressedOutside())
					.expect(docs)
					.toHaveAttribute("aria-expanded", "false")
					.resolve(HtmlCommand.WaitForAnimations, FOUND)
			}),
		))
})
