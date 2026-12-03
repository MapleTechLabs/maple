// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit pod detail drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { PodDetailPageNoDeps } from "./PodDetailPage"
import { POD_DETAIL_STATES } from "./fixture-data"
import { podDetailFixtureLayer, podDetailFixtureProps } from "./fixtures"

describe("pod detail parity", () => {
	// A picked tab is a click; its state is held in the stories.
	it.each(Arr.filter(POD_DETAIL_STATES, ([, answers]) => answers.metric === undefined))(
		"draws %s as the Foldkit page did",
		async (name, answers) => {
			const html = await componentHtml(
				PodDetailPageNoDeps,
				podDetailFixtureProps("org_acme", answers.search ?? {}),
				podDetailFixtureLayer(answers),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
		},
	)
})
