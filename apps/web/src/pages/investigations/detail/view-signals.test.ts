import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { expect, it } from "vitest"
import { VERDICT_LAB_CASES } from "../../../lab/verdict-fixture"
import { SignalsCard } from "./view-signals"

it("draws a log window with a bucket that has no logs", () => {
	const { investigation } = Option.getOrThrow(
		Arr.findFirst(VERDICT_LAB_CASES, (entry) => entry.key === "diagnosed"),
	)
	const logs = AsyncResult.success([
		{ bucket: "2026-12-24 10:00:00", series: { ERROR: 3, INFO: 1 } },
		{ bucket: "2026-12-24 10:05:00", series: { ERROR: 0, INFO: 0 } },
		{ bucket: "2026-12-24 10:10:00", series: {} },
	])
	const Card = Html.component({
		name: "SignalsCard",
		model: Schema.Struct({}),
		message: UiSchema.TaggedEnum({ Noop: {} }),
	}).make({
		init: () => ({}),
		update: { Noop: ($) => $.model },
		view: (h) => h.div.children(SignalsCard(h, investigation, { logs, traces: AsyncResult.success([]) })),
	})
	const s = HtmlScene.start(Card, {})
	expect(s.all(Locator.text("lines")).length).toBe(1)
	expect(s.all(Locator.text("No spans in this window")).length).toBe(1)
})
