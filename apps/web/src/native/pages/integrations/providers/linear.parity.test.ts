// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state of Linear's card held to the baseline the Foldkit card drew (`__parity__/linear-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { linearLayer, linearProps, seededLinearCard } from "./linear-fixtures"
import { LINEAR_STATES } from "./linear-states"

describe("Linear card parity", () => {
	it.each(LINEAR_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(seededLinearCard(c), linearProps(c), linearLayer(c))
		await expect(html).toMatchFileSnapshot(`__parity__/linear-${name}.html`)
	})
})
