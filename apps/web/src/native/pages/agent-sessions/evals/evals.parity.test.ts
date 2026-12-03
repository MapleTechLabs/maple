// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit tab drew before it was removed
// (`__parity__/<state>.html`, written while both pages rendered the same markup).
import { componentHtml } from "@maple/views/parity/render"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { agentFixtureContext, agentFixtureLayer } from "../fixtures"
import { EvalsPageNoDeps } from "./EvalsPage"
import { EVALS_STATES } from "./states"

describe("agent evals parity", () => {
	it.each(EVALS_STATES)("draws %s", async (name, answers) => {
		const read = answers.evaluators
		const html = await componentHtml(
			EvalsPageNoDeps,
			{ search: answers.search ?? {}, ...agentFixtureContext("org_parity") },
			agentFixtureLayer({
				evaluators:
					read === undefined
						? undefined
						: () => ("ok" in read ? Effect.succeed(read.ok) : Effect.fail(read.failed)),
			}),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
