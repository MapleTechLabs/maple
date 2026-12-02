// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The top bar's behaviour: the toggle asks the parent, the trail links earlier pages and marks the
// current one, and a title-only trail is for screen readers.
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { Topbar } from "./Topbar"

const Crumb = Schema.Struct({
	label: Schema.String,
	href: Schema.optionalKey(Schema.String),
	isPageHeading: Schema.optionalKey(Schema.Boolean),
})

const Host = Html.component({
	name: "TopbarHost",
	props: Schema.Struct({ breadcrumbs: Schema.Array(Crumb) }),
	model: Schema.Struct({ isSidebarOpen: Schema.Boolean }),
	message: Schema.Literal("Toggled"),
}).make({
	init: () => ({ isSidebarOpen: true }),
	update: ($) => $.evolve({ isSidebarOpen: (open) => !open }),
	view: (h, model) =>
		h.main.children(
			Topbar(h, {
				isSidebarOpen: model.isSidebarOpen,
				onToggleSidebar: "Toggled",
				breadcrumbs: h.props.breadcrumbs,
				trial: null,
				sourceLink: null,
				checklist: null,
				connect: null,
				railTriggers: [],
				pageActions: null,
			}),
			h.output.children(model.isSidebarOpen ? "open" : "folded"),
		),
})

const run = (input: typeof Host.props.Type, steps: (s: HtmlScene.Steps<typeof Host>) => void) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				steps(yield* HtmlScene.make(Host, input))
			}),
		),
	)

/** A resolved run is a passed one: each `expect` step throws on a failed check. */
const expectScene = (input: typeof Host.props.Type, steps: (s: HtmlScene.Steps<typeof Host>) => void) =>
	expect(run(input, steps)).resolves.toBeUndefined()

const toggle = HtmlLocator.role("button", { name: "Toggle sidebar" })

describe("top bar", () => {
	it("the toggle folds the sidebar: its glyph follows the parent's state", async () => {
		await expectScene({ breadcrumbs: [{ label: "Logs" }] }, (s) =>
			s
				.expect(Locator.attr("data-slot", "sidebar-trigger"))
				.toExist()
				.click(toggle)
				.expect(Locator.tag("output"))
				.toHaveText("folded"),
		)
	})

	it("earlier crumbs link back and the last is the current page", async () => {
		await expectScene(
			{ breadcrumbs: [{ label: "Services", href: "/services" }, { label: "checkout" }] },
			(s) =>
				s
					.expect(HtmlLocator.role("link", { name: "Services" }))
					.toHaveAttribute("href", "/services")
					.expect(Locator.attr("aria-current", "page"))
					.toHaveText("checkout"),
		)
	})

	it("a lone crumb that repeats the page heading is kept for screen readers only", async () => {
		await expectScene({ breadcrumbs: [{ label: "Overview", isPageHeading: true }] }, (s) =>
			s
				.expect(Locator.attr("data-slot", "breadcrumb-list"))
				.toHaveAttribute("class", /sr-only/)
				.expect(Locator.attr("data-slot", "separator"))
				.toBeAbsent(),
		)
	})
})
