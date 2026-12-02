// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit tab drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { nextSort } from "../../../../page/kit/table-sort"
import { agentFixtureContext, agentFixtureLayer } from "../fixtures"
import { toolsAgentAnswers } from "./fixture-answers"
import { DEFAULT_TOOLS_SORT, makeToolsPage } from "./ToolsPage"
import { TOOLS_STATES } from "./states"

describe("agent tools parity", () => {
	it.each(TOOLS_STATES)("draws %s", async (name, answers) => {
		// The table's sort after the state's header clicks, as the page folds them.
		const sort = Arr.reduce(answers.sorts ?? [], DEFAULT_TOOLS_SORT, (current, key) =>
			nextSort(current, key, { stringKeys: ["key"] }),
		)
		const html = await componentHtml(
			makeToolsPage(sort),
			{ search: answers.search ?? {}, ...agentFixtureContext("org_parity") },
			agentFixtureLayer(toolsAgentAnswers(answers)),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
