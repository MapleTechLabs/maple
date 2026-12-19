import { Array as Arr, Number as Num } from "effect"
import { expect, vi } from "vitest"
// Load the lazy chart dependency before timing the first paint in Chromium.
import "../../charts/chart-host"

export const canvases = () =>
	Arr.fromIterable(document.querySelectorAll<HTMLCanvasElement>(".ts-chart-surface canvas"))

/** Sum all layers without copying each RGBA buffer into a boxed array on every poll. */
export const pixelSum = () => {
	let sum = 0
	for (const canvas of canvases()) {
		const context = canvas.getContext("2d")
		if (context === null || canvas.width === 0 || canvas.height === 0) continue
		const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
		let weight = 1
		for (const value of data) {
			sum = Num.sum(sum, Num.multiply(value, weight))
			weight = weight === 997 ? 1 : Num.increment(weight)
		}
	}
	return sum
}

export const waitForPaint = (previous = 0) =>
	vi.waitFor(
		() => {
			const sum = pixelSum()
			expect(sum).toBeGreaterThan(0)
			expect(sum).not.toBe(previous)
			return sum
		},
		{ timeout: 5000 },
	)

/** A redraw must preserve the identity of every canvas. */
export const isSameCanvases = (drawn: ReadonlyArray<HTMLCanvasElement>) => {
	const now = canvases()
	return now.length === drawn.length && Arr.every(now, (canvas, index) => canvas === drawn[index])
}
