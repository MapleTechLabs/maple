import { Effect, Schema } from "effect"
import { Html } from "effect/ui/html"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { expect, it } from "vitest"
import { Typography } from "./Typography"

const Host = Html.component({ name: "TypographyHost", model: Schema.Struct({}), message: Schema.Never }).make(
	{
		init: () => ({}),
		update: ($) => $.model,
		view: (h) =>
			h.div.children(
				Typography(h, { truncate: true }).id("cut").children("12 routes", " in scope"),
				Typography(h, {}).id("whole").children("12 routes"),
				Typography(h, { truncate: true }).id("own").attr("title", "All routes").children("12 routes"),
				Typography(h, { truncate: true })
					.id("tooltip")
					.attr("data-base-ui-tooltip-trigger", "")
					.children("12 routes"),
				Typography(h, { truncate: true }).id("markup").children(h.b.children("12"), " routes"),
			),
	},
)

it("titles truncated text in full, unless the caller has its own way to read it", () =>
	expect(
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const scene = yield* HtmlScene.make(Host, {})
					const byId = (id: string) => scene.expect(Locator.attr("id", id))
					byId("cut").toHaveAttribute("title", "12 routes in scope")
					byId("whole").toHaveAttribute("title", false)
					byId("own").toHaveAttribute("title", "All routes")
					byId("tooltip").toHaveAttribute("title", false)
					byId("markup").toHaveAttribute("title", false)
				}),
			),
		),
	).resolves.toBeUndefined())
