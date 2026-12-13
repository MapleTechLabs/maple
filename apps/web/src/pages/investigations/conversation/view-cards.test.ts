// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as DateTime from "effect/DateTime"
import * as Option from "effect/Option"
import { effectUiHtml } from "@maple/views/testing/render"
import { describe, expect, test } from "vitest"
import { ApprovalCard, asUtcInstant } from "./view-cards"

// An approval card's arguments: words for keys, and times in the viewer's zone.

const card = (muteUntil: string) =>
	effectUiHtml((h) =>
		ApprovalCard(h, {
			toolName: "update_alert_rule",
			input: { ruleId: "rule_9182", muteUntil },
			timeZone: "America/New_York",
			resolved: undefined,
			isRawOpen: false,
			isDeciding: false,
			onToggleRaw: "toggled",
			onApprove: "approved",
			onDeny: "denied",
		}),
	)

describe("approval card arguments", () => {
	test("keys read as words and times show in the viewer's zone", async () => {
		const html = await card("2026-10-07T14:05:00Z")
		expect(html).toContain("Mute until")
		expect(html).toMatch(/Oct 7, 2026, 10:05/)
	})

	test("a zone-less time is read as the same UTC instant, whatever the browser's zone", () => {
		const instant = (iso: string) =>
			Option.getOrUndefined(DateTime.make(asUtcInstant(iso)))?.epochMilliseconds ?? Number.NaN
		expect(instant("2026-10-07T14:05:00")).toBe(Date.UTC(2026, 9, 7, 14, 5))
		expect(instant("2026-10-07T14:05:00+02:00")).toBe(Date.UTC(2026, 9, 7, 12, 5))
		expect(instant("2026-10-07T14:05:00Z")).toBe(Date.UTC(2026, 9, 7, 14, 5))
	})
})
