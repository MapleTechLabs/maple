// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each provider's connect flow part way through a step, drawn by its card with `flow` props, held to the
// Foldkit flow view's baseline (`__parity__/flow/<state>.html`) and the spec that flow answered.
import { componentHtml } from "@maple/views/parity/render"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { Effect } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import {
	awsFlowCard,
	flowSpecOf,
	isAwsCase,
	gcpFlowCard,
	isGcpCase,
	isPlanetscaleCase,
	isScrapeCase,
	planetscaleFlowCard,
	scrapeFlowCard,
} from "./flow-fixtures"
import { FLOW_STATES } from "./flow-states"

beforeAll(() => Effect.runPromise(awaitHighlighter))

/** The card that draws the case's flow, rendered; each provider's card is its own component type. */
const htmlOf = (c: (typeof FLOW_STATES)[number][1]): Promise<string> | null => {
	if (isScrapeCase(c)) {
		const card = scrapeFlowCard(c)
		return componentHtml(card.component, card.props, card.layer)
	}
	if (isAwsCase(c)) {
		const card = awsFlowCard(c)
		return componentHtml(card.component, card.props, card.layer)
	}
	if (isGcpCase(c)) {
		const card = gcpFlowCard(c)
		return componentHtml(card.component, card.props, card.layer)
	}
	if (isPlanetscaleCase(c)) {
		const card = planetscaleFlowCard(c)
		return componentHtml(card.component, card.props, card.layer)
	}
	return null
}

describe("connect flow parity", () => {
	it.each(FLOW_STATES)("draws %s", async (name, c) => {
		const rendered = htmlOf(c)
		expect(rendered, `a card fixture for ${name}`).not.toBeNull()
		const html = await rendered
		await expect(html).toMatchFileSnapshot(`__parity__/flow/${name}.html`)
		await expect(JSON.stringify(flowSpecOf(c), null, "\t")).toMatchFileSnapshot(
			`__parity__/flow/${name}.spec.json`,
		)
	})
})
