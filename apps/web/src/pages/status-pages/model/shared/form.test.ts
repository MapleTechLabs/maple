import { DEFAULT_STATUS_PAGE_THEME } from "@maple/domain/status-page"
import { describe, expect, it } from "vitest"
import { hasSettingsIssues, type SettingsForm, themeFormOf } from "./form"

const saved: SettingsForm = {
	name: "Acme!",
	slug: "acme",
	description: "",
	websiteUrl: "https://acme.example",
	privacyUrl: "",
	termsUrl: "",
	supportUrl: "",
	logoUrl: "",
	logoDarkUrl: "",
	faviconUrl: "",
	showPoweredBy: true,
	autoIncidents: "off",
	autoIncidentTitle: "",
	autoIncidentMessage: "",
	autoIncidentImpact: "major",
	autoIncidentDelay: "0",
	theme: themeFormOf({ ...DEFAULT_STATUS_PAGE_THEME, accent: "#aabbcc" }),
}

describe("theme settings", () => {
	it("blocks a bad hex and unreadable text, but not overrides Auto ignores", () => {
		expect(hasSettingsIssues({ ...saved, theme: { ...saved.theme, card: "teal" } })).toBe(true)
		const lowContrast = { ...saved.theme, text: "#777777", background: "#ffffff" }
		expect(hasSettingsIssues({ ...saved, theme: { ...lowContrast, appearance: "light" } })).toBe(true)
		expect(hasSettingsIssues({ ...saved, theme: lowContrast })).toBe(false)
	})
})
