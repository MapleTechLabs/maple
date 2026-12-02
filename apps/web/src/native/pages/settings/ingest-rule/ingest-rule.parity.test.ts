// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit ingest rule editor drew (`__parity__/<state>.html`).
// The baselines dropped the impact chart's `<title>`: Effect UI's SVG vocabulary has none, so the
// bars keep only their `aria-label` (the open item in docs/effect-ui-migration.md). Same bars.
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { ingestRuleFixtureLayer, ingestRuleFixturePage, ingestRuleFixtureProps } from "./fixtures"
import { INGEST_RULE_STATES, ORG } from "./states"

describe("/settings/ingestion/rules parity", () => {
	it.each(INGEST_RULE_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			ingestRuleFixturePage(answers),
			ingestRuleFixtureProps(ORG, answers),
			ingestRuleFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
