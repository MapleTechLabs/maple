// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit container detail drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { ContainerDetailPageNoDeps } from "./ContainerDetailPage"
import { CONTAINER_DETAIL_STATES } from "./fixture-data"
import { containerDetailFixtureLayer, containerDetailFixtureProps } from "./fixtures"

describe("container detail parity", () => {
	// A picked tab is a click; its state is held in the stories.
	it.each(Arr.filter(CONTAINER_DETAIL_STATES, ([, answers]) => answers.metric === undefined))(
		"draws %s as the Foldkit page did",
		async (name, answers) => {
			const html = await componentHtml(
				ContainerDetailPageNoDeps,
				containerDetailFixtureProps("org_acme", answers.search ?? {}),
				containerDetailFixtureLayer(answers),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
		},
	)
})
