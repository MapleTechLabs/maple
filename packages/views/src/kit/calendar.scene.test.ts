// @effect-diagnostics experimentalApiUsage:off
import { HtmlCommand } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Effect, type Scope } from "effect"
import * as Dates from "@maple/views/data/calendar-date"
import { assert, describe, expect, it } from "vitest"
import { Calendar, CalendarDate, CalendarEvents, type CalendarProps } from "./Calendar"

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const { role } = HtmlLocator

/** The one pending Command is a focus on the day button whose ref key is `key`. */
const expectFocus = (
	s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> },
	key: string,
) => {
	assert.strictEqual(s.pending.length, 1)
	const args = s.pending[0]?.command.args
	assert.deepStrictEqual(
		typeof args === "object" &&
			args !== null &&
			"ref" in args &&
			typeof args.ref === "object" &&
			args.ref !== null &&
			"key" in args.ref
			? args.ref.key
			: undefined,
		key,
	)
}

const PROPS = {
	today: Dates.make(2026, 10, 17),
	selected: Dates.make(2026, 10, 14),
	initialMonth: Dates.make(2026, 10, 1),
}

/** The caller's side of a pick: it hears `Picked` and passes the day back as `selected`. */
const picked = (date: CalendarDate | null) => (props: CalendarProps) => ({ ...props, selected: date })

const day = (name: string | RegExp) => role("button", { name })
const caption = role("status")

describe("calendar", () => {
	it("shows the month around the selected day, which holds the tab stop", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Calendar, PROPS)
					s.expect(caption)
						.toHaveText("October 2026")
						.expect(role("grid", { name: "October 2026" }))
						.toExist()
						.expect(role("gridcell"))
						.toHaveCount(35)
						.expect(day("Wednesday, October 14th, 2026, selected"))
						.toHaveAttribute("tabindex", "0")
						.expect(day("Today, Saturday, October 17th, 2026"))
						.toHaveAttribute("tabindex", "-1")
						.expect(day("Sunday, September 27th, 2026"))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("clicking a day selects it, clicking it again clears the selection", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Calendar, PROPS)
					s.click(day("Tuesday, October 20th, 2026"))
						.emitted(CalendarEvents.Picked({ date: Dates.make(2026, 10, 20) }))
						.props(picked(Dates.make(2026, 10, 20)))
						.expect(day("Tuesday, October 20th, 2026, selected"))
						.toHaveAttribute("tabindex", "0")
						.expect(day("Wednesday, October 14th, 2026"))
						.toHaveAttribute("tabindex", "-1")
						.click(day("Tuesday, October 20th, 2026, selected"))
						.emitted(CalendarEvents.Picked({ date: null }))
						.props(picked(null))
						.expect(day("Tuesday, October 20th, 2026"))
						.toExist()
						.expect(day(/, selected$/))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("the navigation buttons page by month", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Calendar, PROPS)
					s.click(day("Go to the Next Month"))
						.expect(caption)
						.toHaveText("November 2026")
						.click(day("Go to the Previous Month"))
						.click(day("Go to the Previous Month"))
						.expect(caption)
						.toHaveText("September 2026")
				}),
			),
		).resolves.toBeUndefined())

	it("arrow keys move the tab stop and focus, PageDown pages to the next month", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Calendar, PROPS)
					s.keydown(day("Wednesday, October 14th, 2026, selected"), "ArrowRight").expectExact(
						HtmlCommand.Focus,
					)
					expectFocus(s, "CalendarDay[2026-10-15]")
					s.resolve(HtmlCommand.Focus, { found: true })
						.expect(day("Thursday, October 15th, 2026"))
						.toHaveAttribute("tabindex", "0")
						.keydown(day("Thursday, October 15th, 2026"), "PageDown")
					expectFocus(s, "CalendarDay[2026-11-15]")
					s.resolve(HtmlCommand.Focus, { found: true })
						.expect(caption)
						.toHaveText("November 2026")
						.expect(day("Sunday, November 15th, 2026"))
						.toHaveAttribute("tabindex", "0")
				}),
			),
		).resolves.toBeUndefined())

	it("Shift+PageUp pages a year back; Home and End reach the week's ends", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Calendar, PROPS)
					s.keydown(day("Wednesday, October 14th, 2026, selected"), "PageUp", { shift: true })
					s.resolve(HtmlCommand.Focus, { found: true })
						.expect(caption)
						.toHaveText("October 2025")
						.expect(day("Tuesday, October 14th, 2025"))
						.toHaveAttribute("tabindex", "0")
						.keydown(day("Tuesday, October 14th, 2025"), "End")
					s.resolve(HtmlCommand.Focus, { found: true })
						.expect(day("Saturday, October 18th, 2025"))
						.toHaveAttribute("tabindex", "0")
						.keydown(day("Saturday, October 18th, 2025"), "Home")
					s.resolve(HtmlCommand.Focus, { found: true })
						.expect(day("Sunday, October 12th, 2025"))
						.toHaveAttribute("tabindex", "0")
				}),
			),
		).resolves.toBeUndefined())

	it("moving onto an outside day keeps the month; leaving the grid navigates", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Calendar, PROPS)
					s.click(day("Thursday, October 1st, 2026"))
						.emitted(CalendarEvents.Picked({ date: Dates.make(2026, 10, 1) }))
						.props(picked(Dates.make(2026, 10, 1)))
						.keydown(day("Thursday, October 1st, 2026, selected"), "ArrowLeft")
					s.resolve(HtmlCommand.Focus, { found: true })
						.expect(caption)
						.toHaveText("October 2026")
						.expect(day("Wednesday, September 30th, 2026"))
						.toHaveAttribute("tabindex", "0")
						.keydown(day("Wednesday, September 30th, 2026"), "ArrowUp")
					s.resolve(HtmlCommand.Focus, { found: true })
						.expect(caption)
						.toHaveText("September 2026")
						.expect(day("Wednesday, September 23rd, 2026"))
						.toHaveAttribute("tabindex", "0")
				}),
			),
		).resolves.toBeUndefined())
})
