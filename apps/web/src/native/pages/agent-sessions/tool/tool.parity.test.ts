// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { nextSort, type SortState } from "../../../../page/kit/table-sort"
import { agentFixtureContext, agentFixtureLayer } from "../fixtures"
import { toolAgentAnswers } from "./fixture-answers"
import { makeToolPage } from "./ToolPage"
import { TOOL_STATES } from "./states"

const INITIAL_SORT: SortState = { key: "calls", dir: "desc" }

// The modal baselines dropped `data-starting-style`: the Foldkit page drew its dialog mid-entry,
// while the native page's static render draws it open and settled. Same open dialog.
describe("agent tool parity", () => {
	it.each(TOOL_STATES)("draws %s", async (name, answers) => {
		// The Errors table's sort after the state's header clicks, as the page folds them.
		const errorsSort = Arr.reduce(answers.sorts ?? [], INITIAL_SORT, (current, key) =>
			nextSort(current, key),
		)
		const html = await componentHtml(
			makeToolPage({ errorsSort }),
			{
				toolName: answers.tool ?? "submit_candidate",
				search: answers.search ?? {},
				...agentFixtureContext("org_parity"),
			},
			agentFixtureLayer(toolAgentAnswers(answers)),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
