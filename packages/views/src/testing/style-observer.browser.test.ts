import { expect, test, vi } from "vitest"
import { observeStyles } from "../../../../scripts/ui-runtime.mjs"

test("the observer catches indirect ResizeObserver writes and drains pending changes without exposing values", async () => {
	// Isolate intentionally failing inputs from the suite's document-level guard.
	const host = document.createElement("div")
	document.body.append(host)
	const root = document.createElement("section")
	host.attachShadow({ mode: "open" }).append(root)
	const item = document.createElement("div")
	root.style.width = "240.5px"
	root.append(item)
	const failures = new Set<string>()
	const stop = observeStyles(root, (message) => failures.add(message))
	const style = item.style
	const resize = new ResizeObserver(([entry]) => {
		if (entry === undefined) return
		const width = entry.contentRect.width
		style.width = `${width}px`
		style.borderRadius = width < 160 ? `${width / 8}px` : "var(--radius)"
	})
	try {
		resize.observe(root)
		await vi.waitFor(() => expect(style.width).toBe("240.5px"))
		expect(failures.size).toBe(0)
		root.style.width = "120.25px"
		await vi.waitFor(() =>
			expect(failures.has("[runtime-ui] DOM div.style maple/no-arbitrary-radius")).toBe(true),
		)
		// All of these changes occur before the next microtask.
		style.fontWeight = "900"
		style.removeProperty("font-weight")
		const row = document.createElement("span")
		row.className = "hover:bg-surface-sunken active:bg-surface-sunken"
		row.classList.add("transition-shadow")
		item.append(row)
	} finally {
		resize.disconnect()
		stop()
		host.remove()
	}
	expect([...failures].sort()).toEqual([
		"[runtime-ui] DOM div.style maple/font-weight-scale",
		"[runtime-ui] DOM div.style maple/no-arbitrary-radius",
		"[runtime-ui] DOM span.class maple/instant-state",
	])
	style.letterSpacing = "3px"
	await Promise.resolve()
	expect(failures.size).toBe(3)
})
