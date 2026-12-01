// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Html, HtmlCommand } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, it } from "vitest"
import { Combobox, ComboboxEvents } from "./Combobox"
import {
	type CommandGroupData,
	CommandHiddenInput,
	CommandInput,
	CommandList,
	commandValues,
} from "./Command"

// The palette's body on a running `Combobox`: the input filters the list, the pointer moves the
// highlight, arrows and Enter pick, and a click on a row picks it.

const GROUPS: ReadonlyArray<CommandGroupData<never>> = [
	{ items: [{ title: "Ask Maple" }] },
	{ label: "Pages", items: [{ title: "Traces", href: "/traces" }, { title: "Logs" }] },
	{ label: "Services", items: [{ title: "checkout-svc" }, { title: "payment-svc" }] },
]

const scene = HtmlScene.make(
	Combobox,
	{ id: "palette", mode: "autocomplete", items: commandValues(GROUPS), selected: [], initialOpen: true },
	{
		elements: Html,
		view: (palette, h) =>
			h.div.children(
				CommandInput(h, palette, { placeholder: "Search…" }),
				CommandList(h, palette, GROUPS),
				CommandHiddenInput(h, palette),
			),
	},
)

const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const input = HtmlLocator.role("combobox", { name: "Search" })
const rows = HtmlLocator.role("option")
const row = (name: string) => HtmlLocator.role("option", { name })
const group = (name: string) => Locator.attr("id", name)

describe("command palette scene", () => {
	it("typing filters the rows and drops the groups left empty; the pointer highlights, a click picks", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene
				s.expect(rows)
					.toHaveCount(5)
					.type(input, "svc")
					.emitted(ComboboxEvents.ChangedInput({ value: "svc" }))
					.expect(rows)
					.toHaveCount(2)
					.expect(Locator.attr("data-slot", "command-group-label"))
					.toHaveText("Services")
					.fire(row("payment-svc"), "pointermove")
					.expect(row("payment-svc"))
					.toHaveAttribute("data-highlighted", "")
					.expect(input)
					.toHaveAttribute("aria-activedescendant", "palette-input-1")
					.click(row("payment-svc"))
					.emitted(ComboboxEvents.ChangedValue({ value: "payment-svc" }))
					.resolve(HtmlCommand.WaitForAnimations, { found: true })
			}),
		))

	it("arrows move the highlight through every row and Enter picks it; a link row is an <a>", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene
				s.keydown(input, "ArrowDown")
					.keydown(input, "ArrowDown")
					.expect(row("Traces"))
					.toHaveAttributes({ "data-highlighted": "", href: "/traces" })
					.expect(group("palette-group-1"))
					.toHaveText("Pages")
					.keydown(input, "ArrowDown")
					.keydown(input, "Enter")
					.emitted(ComboboxEvents.ChangedValue({ value: "Logs" }))
					.resolve(HtmlCommand.WaitForAnimations, { found: true })
			}),
		))
})
