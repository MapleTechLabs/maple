// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each Local `/logs` state's HTML is held to the baseline the Foldkit page drew before it was
// removed (`__parity__/<state>.html`, written while it still rendered). One baseline was updated:
// - `empty`: the shared stream area spaces its toolbar and the empty state `gap-4`, as on the
//   dashboard; the Foldkit Local page stacked them with no gap.
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { LogFixtureAnswers } from "@maple/views/logs/fixture-layers"
import { fixtureLogs } from "@maple/views/logs/fixtures"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { componentHtml } from "@maple/views/parity/render"
import { Effect } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { initialLocalLogsModel, type LocalLogsModel } from "./def"
import { fixtureProps, localLogsFixtureLayer } from "./fixtures"
import { LocalLogsPageNoDeps, localLogsProbe } from "./LocalLogsPage"

const FAILURE = { fail: toLoadFailure(new Error("chDB is not running")) }
const LOGS = fixtureLogs(8)
const LOADED: LogFixtureAnswers = { list: { logs: LOGS, cursor: null }, hasPatterns: true }

type State = Readonly<{
	name: string
	search?: string
	answers: LogFixtureAnswers
	model?: LocalLogsModel
}>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", answers: { list: "never", facets: "never", volume: "never", hasPatterns: true } },
	{ name: "loaded", answers: LOADED },
	{ name: "loaded-no-patterns", answers: { ...LOADED, hasPatterns: false } },
	{ name: "filtered", search: "severities=ERROR&services=checkout&search=declined", answers: LOADED },
	{ name: "patterns", search: "mode=patterns", answers: LOADED },
	{
		name: "empty",
		answers: { list: { logs: [], cursor: null }, volume: [], hasPatterns: true },
	},
	{
		name: "failed",
		answers: { list: FAILURE, facets: FAILURE, volume: FAILURE, patterns: FAILURE, hasPatterns: true },
	},
	{
		name: "sheet",
		answers: LOADED,
		model: {
			...initialLocalLogsModel,
			sheetLog: LOGS[2] ?? null,
			sheetIndex: 2,
			isSheetOpen: true,
			sheetSession: 1,
		},
	},
]

const nativeHtml = (state: State) =>
	componentHtml(
		state.model === undefined ? LocalLogsPageNoDeps : localLogsProbe(state.model),
		fixtureProps(state.search),
		localLogsFixtureLayer(state.answers),
	)

// Highlighted JSON is drawn once the highlighter loaded, as the baselines were.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("local logs parity", () => {
	it.each(STATES)("$name", async (state) => {
		await expect(await nativeHtml(state)).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
