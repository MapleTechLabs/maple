// @effect-diagnostics experimentalApiUsage:off
import { Layer } from "effect"
import * as Dates from "foldkit/calendar"
import { describe, expect, it } from "vitest"
import { componentHtml, firstDifference, foldkitHtml, definedFields } from "../parity/render"
import { init, type Message } from "../ui/calendar"
import { view } from "../ui/calendar-view"
import { Calendar } from "./Calendar"

const today = Dates.make(2026, 10, 17)

describe("calendar parity", () => {
	it("as it first renders: a selected day, none, another month, a class", async () => {
		for (const config of [
			{ today, selected: Dates.make(2026, 10, 14) },
			{ today },
			{ today, month: Dates.make(2027, 2, 3), className: "rounded-lg border" },
			{ today, selected: Dates.make(2026, 8, 31), month: Dates.make(2026, 9, 1) },
		]) {
			const want = await foldkitHtml<Message>((h) =>
				view(init(config), definedFields({ className: config.className }), h),
			)
			const got = await componentHtml(
				Calendar,
				{
					today,
					selected: config.selected ?? null,
					initialMonth: config.month,
					className: config.className,
				},
				Layer.empty,
			)
			expect(firstDifference(want, got)).toBeNull()
		}
	})
})
