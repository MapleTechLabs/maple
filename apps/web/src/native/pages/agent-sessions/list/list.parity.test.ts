// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit list drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { agentFixtureLayer } from "../fixtures"
import { listAgentAnswers, listFixtureModel, listFixtureProps, listFixtureQueries } from "./fixture-answers"
import { listProbe } from "./ListPage"
import { LIST_STATES } from "./states"

describe("agent sessions list parity", () => {
	it.each(LIST_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			listProbe(listFixtureModel(answers), listFixtureQueries(answers)),
			listFixtureProps(answers, "org_parity"),
			agentFixtureLayer(listAgentAnswers(answers)),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
