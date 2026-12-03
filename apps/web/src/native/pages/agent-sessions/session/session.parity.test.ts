// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, String as Str } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { awaitHighlighter } from "@maple/views/lib/highlight"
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
	"trace-span",
	"flow",
	"transcript",
	"transcript-tool",
])

/**
 * Intended difference: a `?span=` link mounts the native span dialog open, so it shows at once (the kit
 * Dialog's `defaultOpen`); the Foldkit dialog opened after mounting and still carried its entry marker.
 */
const ENTRY_MARKED = new Set(["trace-span"])
const withEntryMarker = Str.replace(
	/(data-open="" data-slot="dialog-(?:backdrop|viewport|popup)")/g,
	'$1 data-starting-style=""',
)

// Highlighted code is drawn once the highlighter loaded, so no state depends on load timing.
beforeAll(() => Effect.runPromise(awaitHighlighter))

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
		await expect(ENTRY_MARKED.has(name) ? withEntryMarker(html) : html).toMatchFileSnapshot(
			`__parity__/${name}.html`,
		)
	})
})
