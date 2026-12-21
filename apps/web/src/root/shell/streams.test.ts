// The shell's leave prompt for a settings tab with unsaved edits, on a stubbed window and document.
import { Effect, Fiber, Stream } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { unsavedEditsPrompt } from "./streams"

const stubPage = (hasSaveBar: boolean): EventTarget => {
	const target = new EventTarget()
	vi.stubGlobal("window", target)
	vi.stubGlobal("document", {
		querySelector: (selector: string) => (hasSaveBar && selector === "[data-shortcut-save]" ? {} : null),
	})
	return target
}

const unloadWhileListening = (target: EventTarget): Promise<boolean> =>
	Effect.runPromise(
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(Stream.runDrain(unsavedEditsPrompt))
			yield* Effect.yieldNow
			const event = new Event("beforeunload", { cancelable: true })
			target.dispatchEvent(event)
			yield* Fiber.interrupt(fiber)
			return event.defaultPrevented
		}),
	)

afterEach(() => {
	vi.unstubAllGlobals()
})

describe("unsavedEditsPrompt", () => {
	test("asks before a reload while a save bar is on screen", async () => {
		expect(await unloadWhileListening(stubPage(true))).toBe(true)
	})

	test("lets a clean page unload", async () => {
		expect(await unloadWhileListening(stubPage(false))).toBe(false)
	})
})
