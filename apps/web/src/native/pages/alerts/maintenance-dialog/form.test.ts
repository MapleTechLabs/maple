import type { V2AlertMaintenanceWindow } from "@maple/domain/http/v2"
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import {
	endedWindow,
	runningWindow,
	weeklyWindow,
} from "../../../../page/alerts/shared/maintenance-test-fixtures"
import {
	daysError,
	durationError,
	editForm,
	endsAtError,
	type Form,
	formErrors,
	inZone,
	newForm,
	requestOf,
} from "./form"

// 2026-11-06 14:20 in Berlin (UTC+1).
const NOW = Date.UTC(2026, 10, 6, 13, 20)
const BERLIN = "Europe/Berlin"

const opened = (): Form => newForm(NOW, BERLIN)

describe("weekly validation", () => {
	it("asks for at least one day", () => {
		expect(daysError([])).toEqual(Option.some("Pick at least one day"))
		expect(daysError(["sat"])).toEqual(Option.none())
	})

	it("holds the duration to 5 minutes through 7 days, in whole minutes", () => {
		expect(durationError("120")).toEqual(Option.none())
		expect(durationError("10080")).toEqual(Option.none())
		expect(Option.isSome(durationError("4"))).toBe(true)
		expect(Option.isSome(durationError("10081"))).toBe(true)
		expect(Option.isSome(durationError("1.5"))).toBe(true)
		expect(Option.isSome(durationError("two hours"))).toBe(true)
	})

	it("refuses to save without days and names every error instead", () => {
		const form = {
			...opened(),
			name: "Nightly backup",
			typed: { ...opened().typed, services: "checkout" },
			durationMinutes: "3",
		}
		expect(Option.isNone(requestOf(form))).toBe(true)
		expect(formErrors(form)).toEqual(["Pick at least one day", "Enter 5 to 10080 minutes (7 days)"])
	})
})

describe("once validation", () => {
	it("needs the end after the start, within 30 days and, for a new schedule, ahead of now", () => {
		const at = (startsAt: string, endsAt: string, requiresFuture = true) =>
			endsAtError({ startsAt, endsAt, timeZone: BERLIN, nowMs: NOW }, requiresFuture)
		expect(at("2026-11-07T22:00", "2026-11-07T21:00")).toEqual(
			Option.some("End the window after it starts"),
		)
		expect(at("2026-11-07T22:00", "2026-12-10T22:00")).toEqual(
			Option.some("A one-off window can last at most 30 days"),
		)
		expect(at("2026-11-01T22:00", "2026-11-02T01:00")).toEqual(Option.some("Pick an end in the future"))
		expect(at("2026-11-01T22:00", "2026-11-02T01:00", false)).toEqual(Option.none())
		expect(at("2026-11-07T22:00", "2026-11-08T01:00")).toEqual(Option.none())
	})

	it("saves nothing while the end comes first", () => {
		const form: Form = {
			...opened(),
			name: "Datacenter move",
			typed: { ...opened().typed, tags: "infra" },
			kind: "once",
			startsAt: "2026-11-07T22:00",
			endsAt: "2026-11-07T20:00",
		}
		expect(Option.isNone(requestOf(form))).toBe(true)
	})
})

describe("payload", () => {
	it("creates a weekly window with days in week order and the defaults on", () => {
		const form: Form = {
			...opened(),
			name: " Nightly backup ",
			typed: { ...opened().typed, services: "checkout, payments" },
			days: ["thu", "mon"],
		}
		expect(requestOf(form)).toEqual(
			Option.some({
				_tag: "Create",
				payload: {
					name: "Nightly backup",
					reason: null,
					matchers: { services: ["checkout", "payments"] },
					schedule: {
						type: "weekly",
						time_zone: BERLIN,
						days: ["mon", "thu"],
						start_time: "02:00",
						duration_minutes: 120,
					},
					exclude_from_baselines: true,
					enabled: true,
				},
			}),
		)
	})

	it("creates a one-off window with its times read in the page's zone", () => {
		const form: Form = {
			...opened(),
			name: "Datacenter move",
			reason: "Rack swap",
			typed: { ...opened().typed, environments: "production" },
			kind: "once",
			startsAt: "2026-11-07T22:00",
			endsAt: "2026-11-08T01:00",
			excludeFromBaselines: false,
		}
		expect(Option.getOrNull(requestOf(form))).toMatchObject({
			payload: {
				reason: "Rack swap",
				schedule: {
					type: "once",
					starts_at: "2026-11-07T21:00:00.000Z",
					ends_at: "2026-11-08T00:00:00.000Z",
				},
				exclude_from_baselines: false,
			},
		})
	})

	it("defaults a one-off window to the next full hour in the page's zone and saves that instant", () => {
		// 13:20 UTC: the next full hour is 14:00 UTC, the end two hours later.
		const utc = newForm(NOW, "UTC")
		const form: Form = { ...utc, name: "Rack swap", typed: { ...utc.typed, tags: "infra" }, kind: "once" }
		expect(form.startsAt).toBe("2026-11-06T14:00")
		expect(Option.getOrNull(requestOf(form))).toMatchObject({
			payload: {
				schedule: {
					type: "once",
					starts_at: "2026-11-06T14:00:00.000Z",
					ends_at: "2026-11-06T16:00:00.000Z",
				},
			},
		})
	})

	it("renames a one-off window that already ran without resending its schedule or matchers", () => {
		// NOW is a month after the window ended; its rule may since be deleted.
		const form = { ...editForm(runningWindow, NOW, "UTC"), name: "Checkout v3 cutover" }
		expect(requestOf(form)).toEqual(
			Option.some({ _tag: "Update", id: runningWindow.id, payload: { name: "Checkout v3 cutover" } }),
		)
	})

	it("renames an ended one-off window whose API-written times carry seconds", () => {
		const withSeconds: V2AlertMaintenanceWindow = {
			...endedWindow,
			schedule: {
				type: "once",
				starts_at: "2026-10-01T09:15:42.517Z",
				ends_at: "2026-10-01T11:15:42.517Z",
			},
		}
		const form = { ...editForm(withSeconds, NOW, "UTC"), name: "Rack move" }
		expect(requestOf(form)).toEqual(
			Option.some({ _tag: "Update", id: withSeconds.id, payload: { name: "Rack move" } }),
		)
	})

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

	it("sends a changed schedule, and then requires a one-off end ahead of now", () => {
		const editing = editForm(runningWindow, NOW, "UTC")
		expect(Option.isNone(requestOf({ ...editing, endsAt: "2026-10-01T15:00" }))).toBe(true)
		const ahead = { ...editing, startsAt: "2026-11-10T22:00", endsAt: "2026-11-11T01:00" }
		expect(Option.getOrNull(requestOf(ahead))).toMatchObject({
			payload: {
				schedule: {
					type: "once",
					starts_at: "2026-11-10T22:00:00.000Z",
					ends_at: "2026-11-11T01:00:00.000Z",
				},
			},
		})
	})
})
