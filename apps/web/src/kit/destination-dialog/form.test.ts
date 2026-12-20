import { defaultDestinationForm } from "@maple/web-data/alerts/form-utils"
import { describe, expect, it } from "vitest"

import { isFormReady } from "./form"

describe("Google Chat destination form", () => {
	const form = (webhookUrl: string) => ({ ...defaultDestinationForm("google-chat"), webhookUrl })

	it("saves only a space's webhook URL with its key and token", () => {
		expect(
			isFormReady(form("https://chat.googleapis.com/v1/spaces/AAAA/messages?key=k&token=t"), false),
		).toBe(true)
		expect(isFormReady(form("https://chat.google.com/room/AAAA"), false)).toBe(false)
		expect(
			isFormReady(form("https://chat.googleapis.com/v1/spaces/AAAA/messages?key=k&token="), false),
		).toBe(false)
	})
})

describe("incident.io destination form", () => {
	const STORED = "01GW2G3V0S59R238FAHPDS1R66"
	const editing = (alertSourceId: string, token = "") => ({
		...defaultDestinationForm("incident-io"),
		name: "Paging",
		incidentIoAlertSourceId: alertSourceId,
		incidentIoToken: token,
		incidentIoStoredAlertSourceId: STORED,
	})

	it("keeps the stored token while the source stays the same", () => {
		expect.soft(isFormReady(editing(STORED), true)).toBe(true)

		// asks for the token of a different source before saving
		expect.soft(isFormReady(editing("01HZZZZZZZZZZZZZZZZZZZZZZZ"), true)).toBe(false)
		expect.soft(isFormReady(editing("01HZZZZZZZZZZZZZZZZZZZZZZZ", "new-token"), true)).toBe(true)

		// a new destination needs a valid id and a token
		const fresh = { ...editing(STORED, "tok"), incidentIoStoredAlertSourceId: "" }
		expect.soft(isFormReady(fresh, false)).toBe(true)
		expect.soft(isFormReady({ ...fresh, incidentIoToken: "" }, false)).toBe(false)
		expect
			.soft(isFormReady({ ...fresh, incidentIoAlertSourceId: "https://api.incident.io/x" }, false))
			.toBe(false)
	})
})
