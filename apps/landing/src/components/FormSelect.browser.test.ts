import { assert, expect, it, vi } from "vitest"
import { hydrateIsland, serverRendered } from "../effect-island/testing"
import { FormSelect } from "./FormSelect"

const props = {
	id: "logs-days",
	name: "logsDays",
	initialValue: "30",
	ariaLabel: "Logs storage",
	options: [
		{ value: "30", label: "30 days" },
		{ value: "90", label: "90 days" },
	],
}

it("holds the picked value in a named field and fires input and change with it", async () => {
	const element = await serverRendered(FormSelect, props)
	const field = element.querySelector<HTMLInputElement>('input[name="logsDays"]')
	const trigger = element.querySelector<HTMLButtonElement>('[role="combobox"]')
	assert(field && trigger)
	// A page script can read the field before the island hydrates.
	expect(field.value).toBe("30")
	const heard: Array<string> = []
	for (const type of ["input", "change"]) {
		field.addEventListener(type, () => heard.push(`${type} ${field.value}`))
	}

	await hydrateIsland(element, FormSelect, props)
	expect(element.querySelector("select")).toBeNull()
	const pick = async (label: string) => {
		trigger.click()
		await vi.waitFor(() => expect(trigger.ariaExpanded).toBe("true"))
		const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
			(node) => node.textContent === label,
		)
		assert(option)
		option.click()
		await vi.waitFor(() => expect(trigger.ariaExpanded).toBe("false"))
	}
	await pick("90 days")
	await vi.waitFor(() => expect(heard).toEqual(["input 90", "change 90"]))
	expect(field.value).toBe("90")
	expect(trigger.textContent).toBe("90 days")

	// Picking the current value again changes nothing.
	await pick("90 days")
	expect(heard).toHaveLength(2)
	element.dispatchEvent(new Event("astro:unmount"))
})
