import { Effect, Fiber, Stream, Array as Arr } from "effect"
import { describe, expect, test, vi } from "vitest"

// The root's listeners target `window` (an EventTarget is all they need here).
const stored = vi.hoisted(() => {
	const values = new Map<string, string>()
	const localStorage = { getItem: (key: string) => values.get(key) ?? null }
	Object.assign(globalThis, { window: new EventTarget(), localStorage })
	return values
})

const { timeZoneChanges: timeZonePreferenceChanges } = await import("./root/subscriptions")
const { TIME_ZONE_PREFERENCE_EVENT, TIMEZONE_STORAGE_KEY } = await import("./platform/time-zone")
const { ResolveCustomToday } = await import("./kit/TimeRangePicker")

const storageEvent = (key: string) => Object.assign(new Event("storage"), { key })

const firstTwo = () => Effect.runFork(Stream.runCollect(Stream.take(timeZonePreferenceChanges, 2)))

describe("time zone preference changes", () => {
	test("another tab's write of the key and this tab's pick both re-read the zone", async () => {
		const fiber = firstTwo()
		// Re-sent until the listeners attached.
		const timer = setInterval(() => {
			window.dispatchEvent(storageEvent("maple.other"))
			window.dispatchEvent(storageEvent(TIMEZONE_STORAGE_KEY))
			window.dispatchEvent(new Event(TIME_ZONE_PREFERENCE_EVENT))
		}, 10)
		const messages = await Effect.runPromise(Fiber.join(fiber)).finally(() => clearInterval(timer))
		expect(Arr.map(messages, (message) => message._tag)).toEqual([
			"ChangedTimeZonePreference",
			"ChangedTimeZonePreference",
		])
	})
})

test("the custom range tab opens in the stored zone, the one the picker's footer names", async () => {
	stored.set(TIMEZONE_STORAGE_KEY, JSON.stringify("America/New_York"))
	const shown = { startTime: "2026-12-01 12:00:00", endTime: "2026-12-01 18:00:00" }
	expect(await Effect.runPromise(ResolveCustomToday.make(shown).effect)).toMatchObject({
		seed: { ...shown, timeZone: "America/New_York" },
	})
})
