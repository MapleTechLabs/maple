// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit workload page drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { WORKLOAD_STATES } from "./fixture-data"
import { workloadFixtureLayer, workloadFixtureProps } from "./fixtures"
import { WorkloadPageNoDeps } from "./WorkloadPage"

describe("google cloud workload parity", () => {
	it.each(WORKLOAD_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			WorkloadPageNoDeps,
			workloadFixtureProps("org_acme", answers),
			workloadFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
