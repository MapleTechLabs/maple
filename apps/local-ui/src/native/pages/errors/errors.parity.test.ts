// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each Local `/errors` state's HTML is held to the baseline the Foldkit page drew before it was
// removed (`__parity__/<state>.html`). The open states draw the first card open.
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { ErrorTypeCard, OpenErrorTypeCard } from "./ErrorTypeCard"
import { type ErrorsFixtureAnswers, errorsProps, localErrorsFixtureLayer } from "./fixtures"
import { localErrorsProbe } from "./LocalErrorsPage"

const FAILURE = { fail: toLoadFailure(new Error("chDB is not running")) }
const ALL_FAILED = { types: FAILURE, summary: FAILURE, facets: FAILURE }
const NONE = { types: { value: [] } }

type State = Readonly<{
	name: string
	search?: string
	answers: ErrorsFixtureAnswers
	isFirstOpen?: boolean
	tracesPresence?: PresenceState
}>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", answers: { types: "never", summary: "never", facets: "never" } },
	{ name: "loaded", answers: {} },
	{ name: "filtered", search: "service=checkout&env=production&root=1", answers: {} },
	{ name: "opened", answers: {}, isFirstOpen: true },
	{ name: "opened-loading", answers: { traces: "never" }, isFirstOpen: true },
	{ name: "opened-failed", answers: { traces: FAILURE }, isFirstOpen: true },
	{ name: "opened-empty", answers: { traces: { value: [] } }, isFirstOpen: true },
	{ name: "none", answers: NONE },
	{ name: "empty-filtered", search: "service=checkout", answers: NONE },
	{ name: "no-traces", answers: NONE, tracesPresence: { status: "absent", lastSeenMs: null } },
	{ name: "failed", answers: ALL_FAILED },
]

describe("local errors parity", () => {
	it.each(STATES)("$name", async (state) => {
		const page = localErrorsProbe((_row, index) =>
			state.isFirstOpen === true && index === 0 ? OpenErrorTypeCard : ErrorTypeCard,
		)
		const html = await componentHtml(
			page,
			errorsProps(state.search ?? "", state.tracesPresence),
			localErrorsFixtureLayer(state.answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
