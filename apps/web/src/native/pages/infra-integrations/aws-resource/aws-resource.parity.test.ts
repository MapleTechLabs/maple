// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit AWS resource page drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { AwsResourcePageNoDeps } from "./AwsResourcePage"
import { AWS_RESOURCE_STATES } from "./fixture-data"
import { awsResourceFixtureLayer, awsResourceFixtureProps } from "./fixtures"

describe("aws resource parity", () => {
	it.each(AWS_RESOURCE_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			AwsResourcePageNoDeps,
			awsResourceFixtureProps("org_acme", answers),
			awsResourceFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
