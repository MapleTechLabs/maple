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

async function pick(element: HTMLElement, label: string, value: string) {
	const trigger = Array.from(element.querySelectorAll<HTMLLabelElement>(".ds-controls label")).find(
		(node) => node.textContent === label,
	)?.control
	assert(trigger)
	trigger.click()
	await vi.waitFor(() => expect(trigger.ariaExpanded).toBe("true"))
	const list = document.getElementById(trigger.getAttribute("aria-controls") ?? "")
	assert(list)
	const option = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]')).find(
		(node) => node.textContent === value,
	)
	assert(option)
	option.click()
	await vi.waitFor(() => expect(trigger.ariaExpanded).toBe("false"))
	expect(trigger.textContent).toBe(value)
}

describe("component previews", () => {
	it.each(components)("hydrates $slug with its documented controls", async ({ slug }) => {
		const page = await mount(slug)
		expect(page.querySelector(".ds-example")?.childElementCount).toBeGreaterThan(0)
		expect(page.querySelector(".ds-controls select")).toBeNull()
		const controls = Array.from(page.querySelectorAll<HTMLLabelElement>(".ds-controls label"))
		expect(
			controls.map((label) => [
				label.textContent,
				label.control?.getAttribute("role"),
				label.control?.textContent,
			]),
		).toEqual(
			Object.entries(exampleFor(slug).controls).map(([name, [first]]) => [name, "combobox", first]),
		)
	})

	it("keeps keyboard focus as a long menu scrolls to the last variant", async () => {
		const page = await mount("button")
		const trigger = page.querySelector<HTMLButtonElement>('.ds-controls [role="combobox"]')
		assert(trigger)
		const press = (key: string) =>
			document.activeElement?.dispatchEvent(
				new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
			)
		trigger.focus()
		press("Enter")
		await vi.waitFor(() => expect(document.activeElement?.getAttribute("role")).toBe("option"))
		const list = page.querySelector<HTMLElement>('[role="listbox"]')
		assert(list)
		// The browser test runs without the landing stylesheet.
		list.style.maxHeight = "80px"
		await vi.waitFor(() =>
			expect(page.querySelector('[data-slot="select-scroll-down-arrow"]')).not.toBeNull(),
		)
		press("End")
		await vi.waitFor(() =>
			expect(page.querySelector('[data-slot="select-scroll-up-arrow"]')).not.toBeNull(),
		)
		expect(list.isConnected).toBe(true)
		expect(document.activeElement?.textContent).toBe("destructive-ghost")
		press("Enter")
		await vi.waitFor(() => expect(document.activeElement).toBe(trigger))
		expect(trigger.textContent).toBe("destructive-ghost")
	})

	it("combines button options across updates and keeps the disabled example inert", async () => {
		const page = await mount("button")
		await pick(page, "Variant", "destructive-outline")
		await vi.waitFor(() =>
			expect(page.querySelector(".ds-example button")?.textContent).toContain("Delete filter"),
		)
		await pick(page, "Shape", "pill")
		await vi.waitFor(() =>
			expect(page.querySelector(".ds-example button")?.classList.contains("rounded-full")).toBe(true),
		)
		expect(page.querySelector(".ds-example button")?.textContent).toContain("Delete filter")
		expect(page.querySelectorAll(".ds-example button:disabled")).toHaveLength(2)
	})

	it("previews the button style in the picker and keeps the icon out of the loading state", async () => {
		const page = await mount("button")
		await pick(page, "Variant", "outline")
		await pick(page, "Icon", "leading")
		const trigger = page.querySelector(".ds-picker [role=combobox]")
		expect(trigger?.querySelector("[data-slot=select-value] [aria-hidden=true] svg")).not.toBeNull()
		expect(trigger?.textContent).toBe("outline")
		expect(page.querySelector(".ds-example button")?.firstElementChild?.localName).toBe("svg")
		const loading = page.querySelector(".ds-example [data-loading]")
		expect(loading?.getAttribute("aria-busy")).toBe("true")
		expect(loading?.querySelectorAll("svg")).toHaveLength(2)
		expect(loading?.querySelector("[data-slot=button-loading-indicator]")).not.toBeNull()
		await pick(page, "Icon", "trailing")
		expect(page.querySelector(".ds-example button")?.lastChild?.nodeName).toBe("svg")
	})

	it("shows the favorite state on the icon without changing the accessible name", async () => {
		const page = await mount("icon-button")
		await pick(page, "Variant", "outline")
		const trigger = page.querySelector<HTMLButtonElement>(".ds-example button")
		assert(trigger)
		expect(trigger.ariaPressed).toBe("false")
		expect(trigger.querySelector("svg")?.getAttribute("fill")).toBe("none")
		trigger.click()
		await vi.waitFor(() => expect(trigger.ariaPressed).toBe("true"))
		expect(trigger.ariaLabel).toBe("Favorite trace")
		expect(trigger.querySelector("svg")?.getAttribute("fill")).toBe("currentColor")
	})

	it("applies the requested pill shape to all metadata badges", async () => {
		const page = await mount("badge")
		await pick(page, "Group", "Metadata")
		await pick(page, "Shape", "pill")
		expect(page.querySelectorAll(".ds-example [data-slot=badge].rounded-full")).toHaveLength(5)
	})

	it("keeps the switch title separate from the description and toggles the entire card", async () => {
		const page = await mount("switch")
		const email = page.querySelector<HTMLElement>("#email-switch")
		const digest = page.querySelector<HTMLElement>("#digest-switch")
		const description = page.querySelector<HTMLElement>("#email-description")
		assert(email && digest && description)
		expect(email.getAttribute("aria-labelledby")).toBe("email-title")
		expect(email.getAttribute("aria-describedby")).toBe(description.id)
		description.click()
		await vi.waitFor(() => expect(email.ariaChecked).toBe("false"))
		expect(digest.ariaDisabled).toBe("true")
		expect(digest.tabIndex).toBe(-1)
		await pick(page, "Size", "sm")
		expect(page.querySelector("#email-switch")?.getAttribute("data-size")).toBe("sm")
		await pick(page, "Layout", "inline")
		expect(page.querySelector("#email-switch")?.ariaChecked).toBe("false")
	})

	it("retains field values when toggling input addons", async () => {
		const page = await mount("input")
		for (const [id, value] of [
			["service", "api"],
			["threshold", "250"],
		]) {
			const input = page.querySelector<HTMLInputElement>("#" + id)
			assert(input)
			input.value = value
			input.dispatchEvent(new Event("input", { bubbles: true }))
		}
		await pick(page, "Addons", "hide")
		expect(page.querySelector<HTMLInputElement>("#service")?.value).toBe("api")
		expect(page.querySelector<HTMLInputElement>("#threshold")?.value).toBe("250")
		expect(page.querySelector("[data-slot=input-group]")).toBeNull()
	})

	it("keeps a checked radio card available when the last percentile is disabled", async () => {
		const page = await mount("radio-group")
		await pick(page, "Layout", "card")
		page.querySelector<HTMLElement>("#p99")?.click()
		await vi.waitFor(() => expect(page.querySelector("#p99")?.ariaChecked).toBe("true"))
		await pick(page, "Availability", "p99 unavailable")
		expect(page.querySelector("#p99")?.ariaDisabled).toBe("true")
		expect(page.querySelector("#p95")?.ariaChecked).toBe("true")
	})

	it("accepts whole thresholds written with a decimal point", async () => {
		const page = await mount("input")
		const threshold = page.querySelector<HTMLInputElement>("#threshold")
		assert(threshold)
		for (const value of ["250.0", "250.5", "1e2", "0"]) {
			threshold.value = value
			threshold.dispatchEvent(new Event("input", { bubbles: true }))
			await vi.waitFor(() => expect(threshold.ariaInvalid).toBe(String(!threshold.validity.valid)))
		}
	})

	it("keeps the dialog closed after repeated dismissals", async () => {
		const page = await mount("dialog")
		const trigger = page.querySelector<HTMLButtonElement>('[data-slot="dialog-trigger"]')
		assert(trigger)
		trigger.click()
		await vi.waitFor(() => expect(trigger.ariaExpanded).toBe("true"))
		const close = document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')
		assert(close)
		close.click()
		close.click()
		await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())
		expect(trigger.ariaExpanded).toBe("false")
	})

	it("retains the textarea value and associated counter when moving it outside", async () => {
		const page = await mount("textarea")
		const notes = page.querySelector<HTMLTextAreaElement>("#notes")
		assert(notes)
		notes.value = "Latency rose"
		notes.dispatchEvent(new Event("input", { bubbles: true }))
		await vi.waitFor(() =>
			expect(page.querySelector("[data-slot=input-group] #notes-count")?.textContent).toBe("12 / 300"),
		)
		await pick(page, "Counter", "below")
		expect(page.querySelector<HTMLTextAreaElement>("#notes")?.value).toBe("Latency rose")
		expect(page.querySelector("#notes")?.getAttribute("aria-describedby")).toBe("notes-count")
		expect(page.querySelector("#notes-count")?.textContent).toBe("12 / 300")
	})

	it("shows counts for the selected signal after rotating the tabs", async () => {
		const page = await mount("tabs")
		page.querySelectorAll<HTMLButtonElement>(".ds-example [role=tab]")[1]?.click()
		await pick(page, "Orientation", "vertical")
		await pick(page, "Content", "counts")
		expect(page.querySelector(".ds-example [role=tablist]")?.ariaOrientation).toBe("vertical")
		expect(page.querySelector(".ds-example [aria-selected=true] [data-slot=badge]")?.textContent).toBe(
			"12",
		)
		expect(page.querySelector(".ds-example [role=tabpanel]")?.textContent).toContain("Order created")
	})

	it("provides next steps for actionable alerts", async () => {
		const page = await mount("alert")
		await pick(page, "Content", "with actions")
		const actions = page.querySelectorAll("[data-slot=alert-action] a")
		expect(Array.from(actions, (el) => el.textContent)).toEqual(["Quickstart", "View chart"])
	})

	it("preserves table sorting when changing variant and density", async () => {
		const page = await mount("table")
		const sort = page.querySelector<HTMLButtonElement>("#ds-sort")
		assert(sort)
		sort.click()
		await vi.waitFor(() => expect(sort.closest("th")?.ariaSort).toBe("descending"))
		await pick(page, "Variant", "card")
		await pick(page, "Size", "xs")
		expect(
			page
				.querySelector('[data-slot="table-container"][data-variant="card"][data-size="xs"] tbody tr')
				?.getAttribute("data-duration"),
		).toBe("203")
		const cardSort = page.querySelector<HTMLButtonElement>("#ds-sort")
		assert(cardSort)
		expect(cardSort.closest("th")?.ariaSort).toBe("descending")
		cardSort.click()
		await vi.waitFor(() =>
			expect(page.querySelector("tbody tr")?.getAttribute("data-duration")).toBe("16"),
		)
	})

	it.each(["inline", "card"])(
		"moves a mixed %s selection through all, none and partial",
		async (layout) => {
			const page = await mount("checkbox")
			if (layout === "card") await pick(page, "Layout", layout)
			const boxes = page.querySelectorAll<HTMLElement>('[role="checkbox"]')
			const states = () => Array.from(boxes, (box) => box.ariaChecked)
			expect(states()).toEqual(["mixed", "true", "false"])
			boxes[0]?.click()
			await vi.waitFor(() => expect(states()).toEqual(["true", "true", "true"]))
			boxes[0]?.click()
			await vi.waitFor(() => expect(states()).toEqual(["false", "false", "false"]))
			boxes[2]?.click()
			await vi.waitFor(() => expect(states()).toEqual(["mixed", "false", "true"]))
		},
	)
})
