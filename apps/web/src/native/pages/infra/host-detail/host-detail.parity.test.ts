// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit host detail drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { HOST_DETAIL_STATES } from "./fixture-data"
import { hostDetailFixtureLayer, hostDetailFixtureProps } from "./fixtures"
import { HostDetailPageNoDeps } from "./HostDetailPage"

describe("host detail parity", () => {
	it.each(HOST_DETAIL_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			HostDetailPageNoDeps,
			hostDetailFixtureProps("org_acme", answers.search ?? {}),
			hostDetailFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
