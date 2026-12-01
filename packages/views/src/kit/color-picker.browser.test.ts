import { Effect, Fiber, Stream } from "effect"
import { describe, expect, test } from "vitest"
import { userEvent } from "vitest/browser"
import { effectUiHtml } from "../parity/render"
import { ColorPickerMessage, colorPickerInput, triggerIdOf } from "../ui/color-picker"
import { ColorPicker } from "./ColorPicker"

/** The port's markup in the page, its square and rail given a size (no stylesheet here). */
const setUp = async () => {
	const host = document.createElement("div")
	host.innerHTML = await effectUiHtml((h) =>
		ColorPicker(h, {
			id: "tint",
			value: "#000000",
			label: "Tint",
			onInput: (hex) => hex,
			presets: ["#22c55e"],
		}),
	)
	document.body.append(host)
	const find = (selector: string) => {
		const found = host.querySelector(selector)
		return found instanceof HTMLElement ? found : document.createElement("div")
	}
	const popup = find("[data-slot=color-picker-popup]")
	const area = find("[data-slot=color-picker-area]")
	const hue = find("[data-slot=color-picker-hue]")
	area.style.cssText = "position:relative;display:block;width:200px;height:100px"
	hue.style.cssText = "position:relative;display:block;width:200px;height:12px"
	return { host, popup, area, hue, trigger: find("[data-slot=color-picker-trigger]") }
}

/** Runs the picker's input on `popup` while `act` runs, then a frame more; returns what it sent. */
const picked = (popup: HTMLElement, act: () => Promise<void>) =>
	Effect.runPromise(
		Effect.gen(function* () {
			const sent: Array<typeof ColorPickerMessage.Type> = []
			const fiber = yield* Effect.forkChild(
				Stream.runForEach(colorPickerInput(popup, triggerIdOf("tint")), (message) =>
					Effect.sync(() => sent.push(message)),
				),
			)
			yield* Effect.sleep(10)
			yield* Effect.promise(act)
			yield* Effect.sleep(50)
			yield* Fiber.interrupt(fiber)
			return sent
		}),
	)

describe("color picker in a browser", () => {
	test("a press in the square picks saturation and brightness; Shift+ArrowRight on the hue moves it 10 degrees", async () => {
		const { host, popup, area, hue, trigger } = await setUp()
		await userEvent.click(trigger)
		expect(popup.matches(":popover-open")).toBe(true)
		const [first] = await picked(popup, () => userEvent.click(area, { position: { x: 199, y: 0 } }))
		expect(first).toMatchObject({ _tag: "PickedColor", hex: expect.stringMatching(/^#ff/) })
		expect(area.getAttribute("aria-valuenow")).toBe("100")
		expect(area.getAttribute("aria-valuetext")).toBe("Saturation 100%, brightness 100%")
		hue.focus()
		const [second] = await picked(popup, () => userEvent.keyboard("{Shift>}{ArrowRight}{/Shift}"))
		expect(hue.getAttribute("aria-valuenow")).toBe("10")
		expect(second).toMatchObject({ _tag: "PickedColor" })
		host.remove()
	})

	test("a preset picks its colour, and Escape closes only the picker, returning focus to the swatch", async () => {
		const { host, popup, trigger } = await setUp()
		await userEvent.click(trigger)
		const preset = popup.querySelector("[data-color-picker-preset]")
		const [pick] = await picked(popup, () =>
			preset instanceof HTMLElement ? userEvent.click(preset) : Promise.resolve(),
		)
		expect(pick).toEqual({ _tag: "PickedColor", hex: "#22c55e" })
		const escapes: Array<string> = []
		host.addEventListener("keydown", (event) => escapes.push(event.key))
		await picked(popup, () => userEvent.keyboard("{Escape}"))
		expect(popup.matches(":popover-open")).toBe(false)
		expect(document.activeElement).toBe(trigger)
		// A surrounding sheet or dialog keeps its own Escape: the picker's does not reach it.
		expect(escapes).toEqual([])
		host.remove()
	})
})
