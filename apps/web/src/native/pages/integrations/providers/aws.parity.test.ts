// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state of the AWS card, held to the baseline the Foldkit card drew (`__parity__/aws-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { Effect } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { awsLayer, awsProps, seededAwsCard } from "./aws-fixtures"
import { AWS_STATES } from "./aws-states"

describe("AWS card parity", () => {
	// The setup files are drawn highlighted, once the highlighter loaded, as a person sees them.
	beforeAll(() => Effect.runPromise(awaitHighlighter))

	it.each(AWS_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(seededAwsCard(c), awsProps(c), awsLayer(c))
		await expect(html).toMatchFileSnapshot(`__parity__/aws-${name}.html`)
	})
})
