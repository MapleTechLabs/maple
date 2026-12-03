// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit AWS list drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { AwsListPageNoDeps } from "./AwsListPage"
import { AWS_STATES } from "./fixture-data"
import { awsFixtureLayer, awsFixtureProps } from "./fixtures"

describe("aws list parity", () => {
	it.each(AWS_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			AwsListPageNoDeps,
			awsFixtureProps("org_acme", answers.search ?? {}),
			awsFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
