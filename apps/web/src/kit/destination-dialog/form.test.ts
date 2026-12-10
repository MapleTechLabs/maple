import { defaultDestinationForm } from "@maple/web-data/alerts/form-utils"
import { describe, expect, it } from "vitest"
import { memberOptionsOf, visibleMemberIds } from "./email"
import { isFormReady } from "./form"
import { oncallMembers } from "../../pages/alerts/model/shared/oncall-test-fixtures"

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

	it("keeps the stored webhook when an edit leaves the URL blank", () => {
		expect(isFormReady({ ...form(""), name: "Ops" }, true)).toBe(true)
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
		expect(isFormReady(editing(STORED), true)).toBe(true)
	})

	it("asks for the token of a different source before saving", () => {
		expect(isFormReady(editing("01HZZZZZZZZZZZZZZZZZZZZZZZ"), true)).toBe(false)
		expect(isFormReady(editing("01HZZZZZZZZZZZZZZZZZZZZZZZ", "new-token"), true)).toBe(true)
	})

	it("a new destination needs a valid id and a token", () => {
		const fresh = { ...editing(STORED, "tok"), incidentIoStoredAlertSourceId: "" }
		expect(isFormReady(fresh, false)).toBe(true)
		expect(isFormReady({ ...fresh, incidentIoToken: "" }, false)).toBe(false)
		expect(isFormReady({ ...fresh, incidentIoAlertSourceId: "https://api.incident.io/x" }, false)).toBe(
			false,
		)
	})
})

describe("email member picker", () => {
	const options = memberOptionsOf(oncallMembers)
	const [first] = oncallMembers

	it("the typeahead matches the member's name, never the user id", () => {
		expect(visibleMemberIds(options, "BEN")).toContain(first?.userId)
		expect(visibleMemberIds(options, first?.userId ?? "")).toEqual([])
	})

	it("a picked member makes the destination savable", () => {
		const email = defaultDestinationForm("email")
		expect(isFormReady(email, false)).toBe(false)
		expect(isFormReady({ ...email, memberUserIds: [first?.userId ?? ""] }, false)).toBe(true)
	})
})
