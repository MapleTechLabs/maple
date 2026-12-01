// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import { type Html as EffectHtml, Html, HtmlCommand } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import * as FoldkitNavigationMenu from "../ui/navigation-menu"
import {
	MountNavigationMenu,
	NavigationMenu,
	type NavigationMenuItem,
	NavigationMenuLink,
	NavigationMenuMessage,
	type NavigationMenuModel,
	type NavigationMenuParts,
	NavigationMenuView,
	WaitHoverDelay,
} from "./NavigationMenu"
import { isMounted, type TransitionState } from "./popup-transition"

const foldkitItems = (h: HtmlBuilder<unknown>): ReadonlyArray<FoldkitNavigationMenu.NavigationMenuItem> => [
	{
		_tag: "Trigger",
		value: "product",
		label: "Product",
		className: "px-4",
		contentClassName: "w-96",
		content: [FoldkitNavigationMenu.navigationMenuLink(h, "/traces", ["Traces"], "font-medium")],
	},
	{ _tag: "Trigger", value: "docs", label: "Docs", content: [h.div([], ["Guides"])] },
	{ _tag: "Link", label: "Pricing", href: "#pricing" },
	{ _tag: "Item", content: [h.a([h.Href("/blog")], ["Blog"])] },
]

const effectItems = (h: EffectHtml.H<unknown>): ReadonlyArray<NavigationMenuItem<unknown>> => [
	{
		_tag: "Trigger",
		value: "product",
		label: "Product",
		className: "px-4",
		contentClassName: "w-96",
		content: [NavigationMenuLink(h, { href: "/traces", className: "font-medium" }, ["Traces"])],
	},
	{ _tag: "Trigger", value: "docs", label: "Docs", content: [h.div.children("Guides")] },
	{ _tag: "Link", label: "Pricing", href: "#pricing" },
	{ _tag: "Item", content: [h.a.attr("href", "/blog").children("Blog")] },
]

type State = Readonly<{ isOpen: boolean; transition: TransitionState; value: string | null }>

const STATES: ReadonlyArray<State> = [
	{ isOpen: false, transition: "Idle", value: null },
	{ isOpen: true, transition: "EnterStart", value: "product" },
	{ isOpen: true, transition: "Idle", value: "docs" },
	{ isOpen: false, transition: "LeaveAnimating", value: "docs" },
]

/** A part that adds nothing: the parts carry handlers, refs and mounts, never markup. */
const inert = <B extends View.PartTarget<string>>(
	builder: B,
	..._args: ReadonlyArray<unknown>
): ReturnType<B["attr"]> => builder.attr("data-inert-part", undefined)

const partsAt = (state: State): NavigationMenuParts => {
	const model: NavigationMenuModel = {
		isOpen: state.isOpen,
		transition: state.transition,
		transitionGeneration: 0,
		side: "bottom",
		align: "start",
		value: state.value,
		hoverGeneration: 0,
	}
	return {
		id: "nav",
		model,
		shownValue: isMounted(model) ? model.value : null,
		trigger: inert,
		portal: inert,
		popup: inert,
	}
}

describe("navigation menu parity", () => {
	it("closed, opening, open on another item, and leaving", async () => {
		for (const state of STATES) {
			expect(
				await parityDifference(
					(h) => {
						const base = FoldkitNavigationMenu.init(
							"nav",
							state.value === null ? {} : { value: state.value },
						)
						return h.submodel({
							slotId: "nav",
							model: {
								...base,
								isOpen: state.isOpen,
								animation: {
									...base.animation,
									isShowing: state.isOpen,
									transitionState: state.transition,
								},
							},
							view: FoldkitNavigationMenu.view,
							viewInputs: { items: foldkitItems(h), className: "max-w-max" },
							toParentMessage: (message) => message,
						})
					},
					(h) =>
						NavigationMenuView(h, partsAt(state), {
							items: effectItems(h),
							className: "max-w-max",
						}),
				),
			).toBeNull()
		}
	})
})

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
					.resolve(HtmlCommand.WaitForAnimations, FOUND)
					.expect(content)
					.toHaveText("Traces")
					.click(product)
					.expect(popup)
					.toHaveAttribute("data-ending-style", "")
					.resolve(HtmlCommand.WaitForPaint, undefined)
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
					.expectExact(HtmlCommand.WaitForPaint, HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, FOUND)
					.expect(product)
					.toHaveAttribute("aria-expanded", "false")
					.resolve(HtmlCommand.WaitForPaint, undefined)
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
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.resolve(HtmlCommand.WaitForAnimations, FOUND)
					.click(docs)
					.expectMount(mountFor("docs"))
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.resolve(HtmlCommand.WaitForAnimations, FOUND)
					.mounted(MountNavigationMenu, NavigationMenuMessage.PressedOutside())
					.expect(docs)
					.toHaveAttribute("aria-expanded", "false")
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.resolve(HtmlCommand.WaitForAnimations, FOUND)
			}),
		))
})
