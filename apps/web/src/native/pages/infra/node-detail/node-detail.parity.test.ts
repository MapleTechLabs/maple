// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit node detail drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { NodeDetailPageNoDeps } from "./NodeDetailPage"
import { NODE_DETAIL_STATES } from "./fixture-data"
import { nodeDetailFixtureLayer, nodeDetailFixtureProps } from "./fixtures"

describe("node detail parity", () => {
	// A picked tab is a click; its state is held in the stories.
	it.each(Arr.filter(NODE_DETAIL_STATES, ([, answers]) => answers.metric === undefined))(
		"draws %s as the Foldkit page did",
		async (name, answers) => {
			const html = await componentHtml(
				NodeDetailPageNoDeps,
				nodeDetailFixtureProps("org_acme", answers.search ?? {}),
				nodeDetailFixtureLayer(answers),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
		},
	)
})
