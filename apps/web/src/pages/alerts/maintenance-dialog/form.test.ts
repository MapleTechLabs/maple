import type { V2AlertMaintenanceWindow } from "@maple/domain/http/v2"
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { endedWindow, weeklyWindow } from "../model/shared/maintenance-test-fixtures"
import { editForm, inZone, requestOf } from "./form"

// 2026-11-06 14:20 in Berlin (UTC+1).
const NOW = Date.UTC(2026, 10, 6, 13, 20)
const BERLIN = "Europe/Berlin"

describe("payload", () => {
	it("keeps a one-off window's instants when the zone changes", () => {
		const ended: V2AlertMaintenanceWindow = {
			...endedWindow,
			schedule: {
				type: "once",
				starts_at: "2026-10-01T09:00:00.000Z",
				ends_at: "2026-10-01T11:00:00.000Z",
			},
		}
		const form = inZone({ ...editForm(ended, NOW, BERLIN), name: "Rack move" }, "UTC")
		expect([form.startsAt, form.endsAt]).toEqual(["2026-10-01T09:00", "2026-10-01T11:00"])
		expect(requestOf(form)).toEqual(
			Option.some({ _tag: "Update", id: ended.id, payload: { name: "Rack move" } }),
		)
	})

	it("sends only the reason when only the reason changed", () => {
		const form = { ...editForm(weeklyWindow, NOW, "UTC"), reason: "Weekly index rebuild" }
		expect(requestOf(form)).toEqual(
			Option.some({ _tag: "Update", id: weeklyWindow.id, payload: { reason: "Weekly index rebuild" } }),
		)
	})
})
