// @effect-diagnostics experimentalApiUsage:off
import { Html, HtmlCommand } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { MountSelect, Select, type SelectEntry, SelectEvents, SelectMessage, SelectView } from "./Select"

// Select: a click opens it with nothing highlighted, keys open it on the value; arrows, Enter and
// Escape drive the list; a pick reports the value and the exit transition runs before it unmounts.

const ID = "env"

const ENTRIES: ReadonlyArray<SelectEntry> = [
	{
		_tag: "Group",
		label: "Deployed",
		items: [
			{ value: "production", label: "Production" },
			{ value: "staging", label: "Staging" },
		],
	},
	{ _tag: "Separator" },
	{ _tag: "Item", item: { value: "development", label: "Development" } },
	{ _tag: "Item", item: { value: "retired", label: "Retired", isDisabled: true } },
]

const trigger = HtmlLocator.role("combobox", { name: "Environment" })
const listbox = HtmlLocator.role("listbox")
const popup = Locator.attr("data-slot", "select-popup")
const option = (name: string) => HtmlLocator.role("option", { name })
const mount = MountSelect({ id: ID, alignItemWithTrigger: undefined })

const scene = (initialOpen: boolean) =>
	HtmlScene.make(
		Select,
		{ id: ID, value: "staging", entries: ENTRIES, initialOpen },
		{
			elements: Html,
			view: (select, h) =>
				h.main.children(SelectView(h, select, { entries: ENTRIES, ariaLabel: "Environment" })),
		},
	)

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

describe("select scene", () => {
	it("a click opens the list with the value selected and nothing highlighted until hovered", () =>
		run(
			Effect.gen(function* () {
				const s = yield* scene(false)
				s.expect(trigger)
					.toHaveText("Staging")
					.expect(listbox)
					.toBeAbsent()
					.click(trigger)
					.expectMount(mount)
					.expect(trigger)
					.toHaveAttribute("aria-expanded", "true")
					.expect(popup)
					.toHaveAttribute("data-starting-style", "")
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.expect(popup)
					.toHaveAttribute("data-starting-style", false)
					.expect(option("Staging"))
					.toHaveAttribute("aria-selected", "true")
					.expect(option("Staging"))
					.toHaveAttribute("data-highlighted", false)
					.fire(option("Production"), "pointermove", {})
					.resolve(HtmlCommand.Focus, { found: true })
				expect(s.get(option("Production")).attrs?.["data-highlighted"]).toBe("")
			}),
		))

	it("ArrowDown on the trigger opens the list with the selected option highlighted", () =>
		run(
			Effect.gen(function* () {
				const s = yield* scene(false)
				s.keydown(trigger, "ArrowDown")
					.expectMount(mount)
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.expect(option("Staging"))
					.toHaveAttribute("data-highlighted", "")
				expect(s.get(option("Staging")).attrs?.tabindex).toBe("0")
			}),
		))

	it("arrows move the highlight across groups and wrap; Enter selects it and closes", () =>
		run(
			Effect.gen(function* () {
				const s = yield* scene(true)
				s.expectMount(mount)
					.keydown(popup, "End")
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(option("Retired"))
					.toHaveAttribute("data-highlighted", "")
					.keydown(popup, "ArrowDown")
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(option("Production"))
					.toHaveAttribute("data-highlighted", "")
					.keydown(popup, "ArrowUp")
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(option("Retired"))
					.toHaveAttribute("data-highlighted", "")
					.keydown(popup, "Home")
					.resolve(HtmlCommand.Focus, { found: true })
					.keydown(popup, "Enter")
					.emitted(SelectEvents.ChangedValue({ value: "production" }))
					.expect(popup)
					.toHaveAttribute("data-ending-style", "")
					.expect(trigger)
					.toHaveAttribute("aria-expanded", "false")
					.resolve(HtmlCommand.WaitForAnimations, { found: true })
				expect(s.query(listbox)).toBeUndefined()
			}),
		))

	it("a click on an option selects it; a disabled option takes no click", () =>
		run(
			Effect.gen(function* () {
				const s = yield* scene(true)
				s.expectMount(mount)
				expect(() => s.click(option("Retired"))).toThrow()
				s.click(option("Development"))
					.emitted(SelectEvents.ChangedValue({ value: "development" }))
					.resolve(HtmlCommand.WaitForAnimations, { found: true })
					.expect(listbox)
					.toBeAbsent()
			}),
		))

	it("Escape and a press outside close without selecting", () =>
		run(
			Effect.gen(function* () {
				const s = yield* scene(true)
				s.expectMount(mount)
					.keydown(popup, "Escape")
					.expectDefaultPrevented()
					.resolve(HtmlCommand.WaitForAnimations, { found: true })
					.expect(listbox)
					.toBeAbsent()
					.expect(trigger)
					.toHaveText("Staging")
				const t = yield* scene(true)
				t.expectMount(mount)
					.mounted(mount, SelectMessage.PressedOutside())
					.resolve(HtmlCommand.WaitForAnimations, { found: true })
				expect(t.query(listbox)).toBeUndefined()
			}),
		))

	it("a reopen during the exit keeps the list; the old exit's end is ignored", () =>
		run(
			Effect.gen(function* () {
				const s = yield* scene(true)
				s.expectMount(mount)
					.keydown(popup, "Escape")
					.keepPending(HtmlCommand.WaitForAnimations)
					.click(trigger)
					.resolve(HtmlCommand.WaitForAnimations, { found: true })
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.expect(listbox)
					.toExist()
				expect(s.get(trigger).attrs?.["aria-expanded"]).toBe("true")
			}),
		))
})
