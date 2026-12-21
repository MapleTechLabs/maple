import { Effect, Schema } from "effect"
import { Html } from "effect/ui/html"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { expect, it } from "vitest"
import { Spinner } from "./Spinner"

const Host = Html.component({ name: "SpinnerHost", model: Schema.Struct({}), message: Schema.Never }).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		h.div.children(Spinner(h).id("decorative"), Spinner(h, undefined, 16, true).id("standalone")),
})

it("announces only the standalone spinner, even when the icon itself defaults to hidden", () =>
	expect(
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const scene = yield* HtmlScene.make(Host, {})
					const standalone = Locator.attr("id", "standalone")
					scene.expect(standalone).toHaveAttribute("aria-hidden", false)
					scene.expect(standalone).toHaveAttribute("role", "status")
					scene.expect(standalone).toHaveAttribute("aria-label", "Loading")
					scene.expect(Locator.attr("id", "decorative")).toHaveAttribute("aria-hidden", "true")
				}),
			),
		),
	).resolves.toBeUndefined())
