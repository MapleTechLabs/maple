import { Effect, Fiber, Stream, String as Str } from "effect"
import { expect, test, vi } from "vitest"
import { SPARKLINE_ATTRIBUTE, sparklineData, sparklineStream } from "./sparkline"

test("a bucket with no value breaks the line instead of dropping it to zero", async () => {
	const element = document.createElement("div")
	element.style.cssText = "width:100px;height:40px"
	element.setAttribute(
		SPARKLINE_ATTRIBUTE,
		sparklineData({ chartId: "gap", values: [5, 6, null, 6, 5], color: "red", revision: 0 }),
	)
	document.body.append(element)
	const fiber = Effect.runFork(Stream.runDrain(sparklineStream(element)))
	const line = await vi.waitFor(() => {
		const d = element.querySelector('path[fill="none"]')?.getAttribute("d")
		expect(d).toBeTruthy()
		return d ?? ""
	})
	// Two runs, each its own move; the baseline (y 38) is never touched.
	expect(Str.split("M")(line)).toHaveLength(3)
	expect(line).not.toContain(",38")
	await Effect.runPromise(Fiber.interrupt(fiber))
	element.remove()
})
