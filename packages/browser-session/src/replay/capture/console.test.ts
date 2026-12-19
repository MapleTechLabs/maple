import { afterEach, describe, expect, it } from "vitest"
import type { SessionEvent } from "../../events/events-sink"
import { installConsoleCapture, resetConsoleCaptureForTests } from "./console"

describe("installConsoleCapture", () => {
	const realDebug = console.debug
	let uninstall: (() => void) | undefined
	afterEach(() => {
		uninstall?.()
		uninstall = undefined
		resetConsoleCaptureForTests()
		// After `uninstall`, which restores whatever it wrapped: the stub below.
		console.debug = realDebug
	})

	it("keeps level and count but no text under maskAllText", () => {
		console.debug = () => {}
		const events: SessionEvent[] = []
		uninstall = installConsoleCapture((event) => events.push(event), { maskText: true })
		console.debug("card 4111 1111 1111 1111")
		console.debug("again")
		expect(events).toEqual([
			{ type: "console", level: "debug" },
			{ type: "console", level: "debug" },
		])
	})

	it("reuses its one wrapper across repeated starts and stops instead of stacking", () => {
		console.debug = () => {}
		const first = installConsoleCapture(() => {})
		const underneath = console.debug
		const appWrapper = (...args: unknown[]): void => underneath(...args)
		console.debug = appWrapper
		first()
		const events: SessionEvent[] = []
		for (let i = 0; i < 20; i++) installConsoleCapture((event) => events.push(event))()
		uninstall = installConsoleCapture((event) => events.push(event))
		expect(console.debug).toBe(appWrapper)
		console.debug("once")
		expect(events.map((event) => event.message)).toEqual(["once"])
	})
})
