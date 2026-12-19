import { describe, expect, it } from "vitest"
import { completedSwitches, initFeatureSwitches, shownSwitches, toggledSwitches } from "./feature-switches"

type Switches = Readonly<{ metrics: boolean; events: boolean }>
const saved: Switches = { metrics: true, events: true }
const flipEvents = (switches: Switches): Switches => ({ ...switches, events: !switches.events })

describe("feature switches", () => {
	it("puts the switch back and keeps the reason when the save fails", () => {
		const step = toggledSwitches(initFeatureSwitches, saved, flipEvents)
		const failed = completedSwitches(step.state, "Forbidden")
		expect(shownSwitches(failed, saved).events).toBe(true)
		expect(failed.error).toBe("Forbidden")
	})
})
