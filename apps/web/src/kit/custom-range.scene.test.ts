import { Effect } from "effect"
import { HtmlCommand } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { expect, it } from "vitest"
import * as Calendar from "@maple/views/data/calendar-date"
import { CustomRange } from "./CustomRange"

const initialSeed = {
	startTime: null,
	endTime: null,
	timeZone: "UTC",
	lastDay: Calendar.make(2026, 12, 28),
}

it("a key that leaves the months shown focuses the day once its month is drawn", async () => {
	await expect(
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(CustomRange, { initialSeed })
					const inMonth = (day: string) =>
						Locator.inside(
							Locator.and(
								Locator.attr("data-day", day),
								Locator.not(Locator.attr("data-outside")),
							),
							HtmlLocator.role("button"),
						)
					s.expect(inMonth("2026-11-28")).toBeAbsent()
					s.keydown(inMonth("2026-12-28"), "PageUp").expectExact(HtmlCommand.Focus)
					s.expect(Locator.and(inMonth("2026-11-28"), Locator.attr("tabindex", "0"))).toExist()
					s.resolve(HtmlCommand.Focus, { found: true })
				}),
			),
		),
	).resolves.toBeUndefined()
})
