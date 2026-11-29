import { Effect, Fiber, Stream } from "effect"
import { describe, expect, test } from "vitest"
import { MountHoverCard } from "./hover-card"
import { MountTooltip } from "./tooltip"

/** A dialog that closes on any Escape reaching it, with a tooltip trigger and the open portal. */
const setUp = () => {
	const dialog = document.createElement("div")
	dialog.innerHTML = `<button id="copy-trigger" data-popup-open>Copy</button>`
	document.body.append(dialog)
	const portal = document.createElement("div")
	document.body.append(portal)
	const dialogEscapes: Array<string> = []
	dialog.addEventListener("keydown", (event) => {
		if (event.key === "Escape") dialogEscapes.push(event.key)
	})
	const trigger = dialog.querySelector("button") ?? document.createElement("button")
	const pressEscape = () =>
		trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
	return { dialog, portal, trigger, dialogEscapes, pressEscape }
}

const placement = { side: "top", align: "center", sideOffset: 4 } as const

const cases = [
	[
		"tooltip",
		(portal: Element): Stream.Stream<unknown> =>
			MountTooltip({ id: "copy", triggerId: "copy-trigger", ...placement }).f(portal, Stream.empty),
	],
	[
		"hover card",
		(portal: Element): Stream.Stream<unknown> =>
			MountHoverCard({ id: "copy", triggerId: "copy-trigger", ...placement, alignOffset: 0 }).f(
				portal,
				Stream.empty,
			),
	],
] as const

describe("Escape on an open hover popup's trigger inside a dialog", () => {
	test.each(cases)("%s: closes only the popup while open, reaches the dialog once closed", (_, mount) =>
		Effect.runPromise(
			Effect.gen(function* () {
				const parts = setUp()
				const fiber = yield* Effect.forkChild(Stream.runDrain(mount(parts.portal)))
				yield* Effect.sleep(10)
				parts.pressEscape()
				const whileOpen = parts.dialogEscapes.length
				parts.trigger.removeAttribute("data-popup-open")
				parts.pressEscape()
				yield* Fiber.interrupt(fiber)
				parts.dialog.remove()
				parts.portal.remove()
				expect(whileOpen).toBe(0)
				expect(parts.dialogEscapes).toHaveLength(1)
			}),
		),
	)
})
