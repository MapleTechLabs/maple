// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew before it was removed
// (`__parity__/<state>.html`, written while both pages rendered the same markup). Intended
// difference: the pass-rate bars lose their SVG `<title>` (Effect UI's SVG tags have none; the
// bars keep their `aria-label`), so the states that draw them were re-baselined without it.
import { componentHtml } from "@maple/views/parity/render"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { agentFixtureContext, agentFixtureLayer } from "../fixtures"
import { EvaluatorPageNoDeps } from "./EvaluatorPage"
import { EVALUATOR_STATES } from "./states"

describe("agent evaluator parity", () => {
	it.each(EVALUATOR_STATES)("draws %s", async (name, answers) => {
		const read = answers.detail
		const html = await componentHtml(
			EvaluatorPageNoDeps,
			{ name: "faithfulness", search: answers.search ?? {}, ...agentFixtureContext("org_parity") },
			agentFixtureLayer({
				evaluator:
					read === undefined
						? undefined
						: () => ("ok" in read ? Effect.succeed(read.ok) : Effect.fail(read.failed)),
			}),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
