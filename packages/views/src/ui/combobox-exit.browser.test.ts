import { Effect } from "effect"
import { describe, expect, test } from "vitest"
import { WaitForComboboxExit } from "./combobox"

/** The portal as the list view renders it: the frame carries the motion, the popup inside does not. */
const setUp = () => {
	const portal = document.createElement("div")
	portal.id = "services-portal"
	portal.innerHTML = `
		<div data-slot="combobox-positioner">
			<span data-popup-frame style="display: block; transition: opacity 200ms linear">
				<div id="services-popup">list</div>
			</span>
		</div>`
	document.body.append(portal)
	return portal
}

describe("combobox exit wait", () => {
	test("waits for the frame's exit transition, not just the next frame", async () => {
		const portal = setUp()
		const frame = portal.querySelector<HTMLElement>("[data-popup-frame]")
		frame?.getBoundingClientRect()
		frame?.style.setProperty("opacity", "0")
		const started = performance.now()
		await Effect.runPromise(WaitForComboboxExit({ id: "services", generation: 1 }).effect)
		const elapsed = performance.now() - started
		portal.remove()
		expect(elapsed).toBeGreaterThanOrEqual(150)
	})
})
