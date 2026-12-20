import { Option, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import {
	chatActionControlId,
	chatActionDecision,
	decodeChatActionControlId,
	decodeChatAlertAckControlId,
	encodeChatActionToken,
} from "./action-token"

/** The decoder answers `Option`; the assertions read better against the value or `undefined`. */
const readControl = (raw: string) => Option.getOrUndefined(decodeChatActionControlId(raw))

describe("chat action control id", () => {
	const token = encodeChatActionToken("call_01JQ8ZC4M7X2")

	it("round-trips the decision alongside the call it stands for", () => {
		for (const decision of ["approve", "deny"] as const) {
			expect.soft(readControl(chatActionControlId(decision, token))).toEqual({
				decision,
				toolCallId: "call_01JQ8ZC4M7X2",
			})
		}

		// refuses a control Maple did not render
		// A platform hands back whatever was on the clicked control, including other apps' — and a
		// forged one naming no decision must not be read as the permissive half of the pair.
		expect.soft(readControl(token)).toBeUndefined()
		expect.soft(readControl(`maybe:${token}`)).toBeUndefined()
		expect.soft(readControl("approve:")).toBeUndefined()

		// tells a forged control of Maple's apart from somebody else's
		// One that names a decision and then does not decode is Maple's, corrupted or forged, and the
		// host logs it; one that names no decision is another app's button and is ordinary.
		expect.soft(Option.getOrUndefined(chatActionDecision("approve:"))).toBe("approve")
		expect.soft(Option.getOrUndefined(chatActionDecision(`some-other-app:${token}`))).toBeUndefined()
	})
})

describe("alert ack control id", () => {
	const INCIDENT = "00000000-0000-4000-8000-0000000000a1"
	const read = (raw: string) => Option.getOrUndefined(decodeChatAlertAckControlId(raw))

	it("rejects malformed acknowledgement tokens", () => {
		for (const raw of [
			"",
			"alert_ack:",
			"alert_ack:not-a-uuid",
			`alert_ack:${INCIDENT}x`,
			`alert_ack:${Str.toUpperCase(INCIDENT)}`,
			`alert_ack:org_other:${INCIDENT}`,
			`alert_snooze:${INCIDENT}`,
			`approve:${INCIDENT}`,
		] as const) {
			expect.soft(read(raw), String(raw)).toBeUndefined()
		}
	})
})
