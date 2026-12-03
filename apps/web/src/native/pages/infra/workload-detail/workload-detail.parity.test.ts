// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit workload detail drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { WORKLOAD_DETAIL_STATES } from "./fixture-data"
import { workloadDetailFixtureLayer, workloadDetailFixtureProps } from "./fixtures"
import { WorkloadDetailPageNoDeps } from "./WorkloadDetailPage"

describe("workload detail parity", () => {
	// A picked tab or the switch is a click; those states are held in the stories.
	it.each(
		Arr.filter(
			WORKLOAD_DETAIL_STATES,
			([, answers]) => answers.metric === undefined && answers.groupByPod === undefined,
		),
	)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			WorkloadDetailPageNoDeps,
			workloadDetailFixtureProps("org_acme", answers),
			workloadDetailFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
