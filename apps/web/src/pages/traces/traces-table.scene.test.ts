import { Array as Arr, Effect, Option, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { expect, it } from "vitest"
import { FIXTURE_NOW, FIXTURE_PAGE } from "./fixtures"
import { TraceRowView } from "./traces-table"

const Message = UiSchema.TaggedEnum({ Peeked: {}, Opened: {} })

const Row = Html.component({
	name: "TraceRowHost",
	props: Schema.Struct({}),
	model: Schema.Struct({ peeks: Schema.Number }),
	message: Message,
}).make({
	init: () => ({ peeks: 0 }),
	update: { Peeked: ($) => $.evolve({ peeks: 1 }), Opened: ($) => $.model },
	view: (h, model) =>
		h.div.children(
			h.output.children(`Previews: ${model.peeks}`),
			TraceRowView(
				h,
				Option.getOrThrow(Arr.head(FIXTURE_PAGE.rows)),
				0,
				"UTC",
				FIXTURE_NOW,
				{ search: {}, isFocused: false, isActive: false, isMobile: false, showGenAi: false },
				{ onPeekRow: () => Message.Peeked(), onOpenRow: () => Message.Opened() },
			),
		),
})

it("Enter on a trace id is the link's, Enter on the row previews it", async () => {
	await expect(
		Effect.gen(function* () {
			const s = yield* HtmlScene.make(Row, {})
			s.keydown(HtmlLocator.role("link", { name: /^[0-9a-f]{8}$/ }), "Enter").expectIgnored()
			s.expect(Locator.text("Previews: 0")).toHaveCount(1)
			s.keydown(HtmlLocator.role("row"), "Enter")
			s.expect(Locator.text("Previews: 1")).toHaveCount(1)
		}).pipe(Effect.scoped, Effect.runPromise),
	).resolves.toBeUndefined()
})
