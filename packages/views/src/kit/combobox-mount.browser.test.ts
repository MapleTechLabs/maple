// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { BrowserHost, Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { afterEach, describe, expect, test } from "vitest"
import { page, userEvent } from "vitest/browser"
import { Combobox } from "./Combobox"
import { ComboboxView } from "./ComboboxView"

// A single combobox's first render on a lab page. Z3b saw it never commit when mounted bare: the
// Combobox is headless, its view is the caller's `view` callback, so as the mounted root it has none
// and the render fails. Inside a page component it draws its input with the selected value, opens
// and filters.

const ITEMS = ["api", "checkout", "ingest", "worker"]

const PageMessage = UiSchema.TaggedEnum({ Noop: {} })

const Page = Html.component({
	name: "ComboboxMountPage",
	model: Schema.Struct({}),
	message: PageMessage,
}).make({
	init: () => ({}),
	update: { Noop: ($) => $.model },
	view: (h) =>
		h.div.children(
			Combobox(h, {
				props: { id: "service", mode: "single", items: ITEMS, selected: ["api"] },
				view: (combobox) => {
					const { field, rest } = ComboboxView(h, combobox, {
						items: ITEMS,
						ariaLabel: "Service",
						placeholder: "Service",
						emptyText: "No service",
						showTrigger: true,
					})
					return h.div.children(field, ...rest)
				},
			}),
		),
})

const settle = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 60)))

const inputOf = (container: HTMLElement): HTMLInputElement => {
	const input = container.querySelector("input[aria-label=Service]")
	if (!(input instanceof HTMLInputElement)) return expect.fail("the combobox input is not in the page")
	return input
}

const errors: Array<unknown> = []
const onError = (event: ErrorEvent) => errors.push(event.error)
afterEach(() => {
	window.removeEventListener("error", onError)
	errors.length = 0
	document.body.replaceChildren()
})

describe("combobox first render", () => {
	test("inside a page it commits, opens on a click and filters", async () => {
		window.addEventListener("error", onError)
		const container = document.createElement("div")
		document.body.append(container)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* BrowserHost.mountEffect(Page, Effect.succeed({}), container)
					yield* settle
					const input = inputOf(container)
					expect(input.value).toBe("api")
					yield* Effect.promise(() => userEvent.click(input))
					yield* settle
					expect(document.querySelectorAll("[role=option]").length).toBe(ITEMS.length)
					yield* Effect.promise(() => page.getByPlaceholder("Service").fill("ch"))
					yield* settle
					const options = Array.from(
						document.querySelectorAll("[role=option]"),
						(o) => o.textContent,
					)
					expect(options).toEqual(["checkout"])
				}),
			),
		)
		expect(errors).toEqual([])
	})
})

