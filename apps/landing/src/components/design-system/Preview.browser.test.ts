import { afterEach, assert, describe, expect, it, vi } from "vitest"
import { hydrateIsland, serverRendered } from "../../effect-island/testing"
import { components } from "./catalog"
import { Preview, exampleFor } from "./Preview"

async function mount(slug: string) {
	const element = await serverRendered(Preview, { slug })
	await hydrateIsland(element, Preview, { slug })
	return element
}

afterEach(() => {
	for (const element of document.querySelectorAll("astro-island")) {
		element.dispatchEvent(new Event("astro:unmount"))
		element.remove()
	}
})

function pick(element: HTMLElement, label: string, value: string) {
	const select = Array.from(element.querySelectorAll(".ds-controls label"))
		.find((node) => node.firstChild?.textContent === label)
		?.querySelector("select")
	assert(select)
	select.value = value
	select.dispatchEvent(new Event("change", { bubbles: true }))
}

describe("component previews", () => {
	it.each(components)("hydrates $slug with its documented controls", async ({ slug }) => {
		const page = await mount(slug)
		expect(page.querySelector(".ds-example")?.childElementCount).toBeGreaterThan(0)
		const controls = Array.from(page.querySelectorAll<HTMLSelectElement>(".ds-controls select"))
		expect(controls.map((select) => Array.from(select.options, (option) => option.value))).toEqual(
			Object.values(exampleFor(slug).controls),
		)
	})

	it("combines button options across updates and keeps the disabled example inert", async () => {
		const page = await mount("button")
		pick(page, "Variant", "destructive-outline")
		await vi.waitFor(() =>
			expect(page.querySelector(".ds-example button")?.textContent).toContain("Delete filter"),
		)
		pick(page, "Shape", "pill")
		await vi.waitFor(() =>
			expect(page.querySelector(".ds-example button")?.classList.contains("rounded-full")).toBe(true),
		)
		expect(page.querySelector(".ds-example button")?.textContent).toContain("Delete filter")
		expect(page.querySelectorAll(".ds-example button:disabled")).toHaveLength(2)
	})
	it("moves a mixed selection through all, none and partial", async () => {
		const page = await mount("checkbox")
		const boxes = page.querySelectorAll<HTMLElement>('[role="checkbox"]')
		const states = () => Array.from(boxes, (box) => box.ariaChecked)
		expect(states()).toEqual(["mixed", "true", "false"])
		boxes[0]?.click()
		await vi.waitFor(() => expect(states()).toEqual(["true", "true", "true"]))
		boxes[0]?.click()
		await vi.waitFor(() => expect(states()).toEqual(["false", "false", "false"]))
		boxes[2]?.click()
		await vi.waitFor(() => expect(states()).toEqual(["mixed", "false", "true"]))
	})
})
