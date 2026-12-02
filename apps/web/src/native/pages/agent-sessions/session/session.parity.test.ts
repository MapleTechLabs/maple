// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { agentFixtureContext } from "../fixtures"
import { sessionFixtureLayer } from "./fixture-answers"
import { makeSessionPage } from "./SessionPage"
import { SESSION_ID, SESSION_STATES } from "./states"

/** The states this port holds so far; the rest follow with their views. */
const HELD = new Set([
	"loading",
	"failed",
	"too-large",
	"not-found",
	"not-found-windowed",
	"overview",
	"overview-clean",
	"overview-capture-off",
	"trace",
])

describe("agent session parity", () => {
	it.each(Arr.filter(SESSION_STATES, ([name]) => HELD.has(name)))("draws %s", async (name, answers) => {
		const base = agentFixtureContext("org_parity")
		const html = await componentHtml(
			makeSessionPage(),
			{
				sessionId: SESSION_ID,
				search: answers.search ?? {},
				...base,
				context: { ...base.context, hasLlmEvals: answers.isOutsideEvals !== true },
			},
			sessionFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
