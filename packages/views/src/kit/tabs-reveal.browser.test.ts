import { Array as Arr } from "effect"
import { afterEach, describe, expect, test } from "vitest"
import { watchIndicator } from "./tabs.helpers"

/** A 100px strip with tabs of these widths, one of them selected. */
const strip = (widths: ReadonlyArray<number>, selected: number) => {
	const list = document.createElement("div")
	list.style.cssText = "position:relative;display:flex;width:100px;overflow-x:auto"
	Arr.forEach(widths, (width, index) => {
		const tab = document.createElement("div")
		tab.setAttribute("role", "tab")
		tab.setAttribute("aria-selected", index === selected ? "true" : "false")
		tab.style.cssText = `flex:none;width:${width}px;height:20px`
		list.append(tab)
	})
	document.body.append(list)
	return list
}

const cleanups: Array<() => void> = []
const watch = (list: HTMLElement) => {
	const stop = watchIndicator(list, () => undefined)
	cleanups.push(stop, () => list.remove())
}

afterEach(() => {
	Arr.forEach(cleanups.splice(0), (cleanup) => cleanup())
})

describe("the selected tab of a strip wider than its box", () => {
	test("is scrolled to the middle", () => {
		const list = strip([80, 80, 40, 80, 80], 2)
		watch(list)
		// It starts at 160, with 30px free on each side.
		expect(list.scrollLeft).toBe(130)
	})

	test("shows from its start when it is wider than the strip itself", () => {
		const list = strip([80, 200, 80], 1)
		watch(list)
		expect(list.scrollLeft).toBe(80)
	})

	test("moves nothing while it is in view", () => {
		const list = strip([40, 40, 80], 1)
		watch(list)
		expect(list.scrollLeft).toBe(0)
	})

	test("is scrolled to once a hidden strip shows", async () => {
		const list = strip([80, 80, 40, 80, 80], 2)
		list.style.display = "none"
		watch(list)
		expect(list.scrollLeft).toBe(0)
		list.style.display = "flex"
		await expect.poll(() => list.scrollLeft).toBe(130)
	})

	test("stays where the person scrolled it until another one is selected", async () => {
		const list = strip([80, 80, 40, 80, 80], 2)
		watch(list)
		list.scrollLeft = 0
		// A change that measures again.
		list.style.width = "101px"
		await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
		expect(list.scrollLeft).toBe(0)
		list.style.width = "100px"
		list.children[2]?.setAttribute("aria-selected", "false")
		list.children[3]?.setAttribute("aria-selected", "true")
		await expect.poll(() => list.scrollLeft).toBe(190)
	})
})
