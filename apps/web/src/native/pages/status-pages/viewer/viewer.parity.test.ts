// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit viewer drew before it was removed
// (`../__parity__/viewer-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { VIEWER_PAGE_ID, VIEWER_STATES } from "../viewer-states"
import { viewerFixtureLayer, viewerFixtureProps } from "./fixtures"
import { seededViewerPage } from "./ViewerPage"

describe("status page viewer parity", () => {
	it.each(VIEWER_STATES)("draws %s", async (name, c) => {
		const answer =
			c.answer === undefined
				? null
				: "ok" in c.answer
					? Effect.succeed(c.answer.ok)
					: Effect.fail(c.answer.failed)
		const html = await componentHtml(
			seededViewerPage({
				...(c.state !== undefined && { previewState: c.state }),
				...(c.width !== undefined && { previewWidth: c.width }),
				...(c.scheme !== undefined && { previewScheme: c.scheme }),
			}),
			viewerFixtureProps("org_parity", c.rawPageId ?? VIEWER_PAGE_ID),
			viewerFixtureLayer(answer),
		)
		await expect(html).toMatchFileSnapshot(`../__parity__/viewer-${name}.html`)
	})
})
