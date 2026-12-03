// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The header is held to the baseline the Foldkit session page drew (`__parity__/header.html`).
import { buildSessionSummary, buildSessionTurns } from "@maple/agent-sessions"
import { effectUiHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { SessionHeader } from "./SessionHeader"
import { SESSION_ID, SESSION_NOW, spansOf } from "./states"

describe("agent session header parity", () => {
	it("draws the header over the findings fixture", async () => {
		const spans = spansOf("findings")
		const summary = buildSessionSummary({ spans, turns: buildSessionTurns(spans) })
		const html = await effectUiHtml((h) =>
			SessionHeader(h, {
				sessionId: SESSION_ID,
				summary,
				nowMs: SESSION_NOW,
				timeZone: "UTC",
				copyStatus: "idle",
				onCopy: () => undefined,
			}),
		)
		await expect(html).toMatchFileSnapshot("__parity__/header.html")
	})
})
