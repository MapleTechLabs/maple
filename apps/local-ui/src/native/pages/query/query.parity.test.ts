// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each Local `/query` state's HTML is held to the baseline the Foldkit page drew before it was
// removed (`__parity__/<state>.html`, written while it still rendered).
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { initialLocalQueryModel, type LocalQueryModel } from "./def"
import {
	FIXTURE_ROWS,
	FIXTURE_SQL,
	localQueryFixtureLayer,
	type QueryFixtureAnswers,
	queryProps,
	runFailed,
} from "./fixtures"
import { localQueryProbe } from "./LocalQueryPage"

type State = Readonly<{ name: string; sql: string; answers: QueryFixtureAnswers; model?: LocalQueryModel }>

const ran = (sql: string): LocalQueryModel => ({
	...initialLocalQueryModel,
	run: { id: 0, sql },
	nextRunId: 1,
})

const STATES: ReadonlyArray<State> = [
	{ name: "loading-tables", sql: "", answers: { tables: "never" } },
	{
		name: "tables-failed",
		sql: "",
		answers: { tables: { fail: toLoadFailure(new Error("Maple Local is not reachable")) } },
	},
	{ name: "idle", sql: "", answers: { isMac: true } },
	{ name: "running", sql: FIXTURE_SQL, answers: {}, model: ran(FIXTURE_SQL) },
	{
		name: "succeeded",
		sql: FIXTURE_SQL,
		answers: { run: { value: { rows: FIXTURE_ROWS, elapsedMs: 42.5 } } },
		model: ran(FIXTURE_SQL),
	},
	{
		name: "no-rows",
		sql: FIXTURE_SQL,
		answers: { run: { value: { rows: [], elapsedMs: 3 } } },
		model: ran(FIXTURE_SQL),
	},
	{
		name: "failed",
		sql: "SELEC 1",
		answers: { run: { fail: runFailed("Syntax error", "Code: 62. Syntax error at 'SELEC'") } },
		model: ran("SELEC 1"),
	},
]

describe("local query parity", () => {
	it.each(STATES)("$name", async (state) => {
		const html = await componentHtml(
			localQueryProbe(state.model ?? initialLocalQueryModel),
			queryProps(state.sql),
			localQueryFixtureLayer(state.answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
