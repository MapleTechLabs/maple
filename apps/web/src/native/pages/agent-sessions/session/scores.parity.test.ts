// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Scores group is held to the baseline the Foldkit session page drew (`__parity__/scores.html`).
import { effectUiHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { SessionScores } from "./Scores"
import { SCORES } from "./states"

describe("agent session scores parity", () => {
	it("draws the Scores group", async () => {
		const html = await effectUiHtml((h) =>
			h.div
				.class("max-w-3xl")
				.children(
					SessionScores(h, { scores: SCORES, openSpanId: undefined, onSpan: () => undefined }),
				),
		)
		await expect(html).toMatchFileSnapshot("__parity__/scores.html")
	})
})
