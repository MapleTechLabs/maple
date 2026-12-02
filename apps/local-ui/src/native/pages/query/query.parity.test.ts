// Baselines: the Foldkit Local query page's HTML per state, written while it still renders.
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { Message } from "../../../page/query/message"
import type { Model, ResultRow } from "../../../page/query/model"
import { init, update } from "../../../page/query/update"
import { view } from "../../../page/query/view"
import { foldkitPageHtml, pageContext, testContext } from "../../testing/context"

const SQL = "SELECT ServiceName, count() AS n FROM traces GROUP BY ServiceName"
const TABLES = [
	{ name: "logs", totalRows: 1204 },
	{ name: "metrics_sum", totalRows: null },
	{ name: "traces", totalRows: 48_211 },
]
const ROWS: ReadonlyArray<ResultRow> = [
	{ ServiceName: "checkout", n: 1200, note: null },
	{
		ServiceName: "api",
		n: 34,
		note: "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
	},
]

const contextAt = (sql: string) => testContext("/query", sql === "" ? "" : `sql=${encodeURIComponent(sql)}`)

const steps = (sql: string, messages: ReadonlyArray<Message>): Model => {
	const context = pageContext(contextAt(sql))
	return Arr.reduce(
		messages,
		init(context).model,
		(model, message) => update(model, message, context).model,
	)
}

const tablesKey = (sql: string) => init(pageContext(contextAt(sql))).model.tables.key ?? ""
const tablesLoaded = (sql: string) =>
	Message.SucceededFetchTables({ key: tablesKey(sql), tables: TABLES, fetchedAtMs: 0 })

export type QueryState = Readonly<{ name: string; sql: string; messages: ReadonlyArray<Message> }>

export const QUERY_STATES: ReadonlyArray<QueryState> = [
	{ name: "loading-tables", sql: "", messages: [] },
	{
		name: "tables-failed",
		sql: "",
		messages: [
			Message.FailedFetchTables({
				key: tablesKey(""),
				failure: toLoadFailure(new Error("Maple Local is not reachable")),
			}),
		],
	},
	{ name: "idle", sql: "", messages: [tablesLoaded(""), Message.CompletedReadPlatform({ isMac: true })] },
	{ name: "running", sql: SQL, messages: [tablesLoaded(SQL), Message.ClickedRun()] },
	{
		name: "succeeded",
		sql: SQL,
		messages: [
			tablesLoaded(SQL),
			Message.ClickedRun(),
			Message.SucceededRunQuery({ id: 0, rows: ROWS, elapsedMs: 42.5 }),
		],
	},
	{
		name: "no-rows",
		sql: SQL,
		messages: [
			tablesLoaded(SQL),
			Message.ClickedRun(),
			Message.SucceededRunQuery({ id: 0, rows: [], elapsedMs: 3 }),
		],
	},
	{
		name: "failed",
		sql: "SELEC 1",
		messages: [
			tablesLoaded("SELEC 1"),
			Message.ClickedRun(),
			Message.FailedRunQuery({
				id: 0,
				title: "Syntax error",
				detail: "Code: 62. Syntax error at 'SELEC'",
			}),
		],
	},
]

describe("local query baselines", () => {
	it.each(QUERY_STATES)("$name", async (state) => {
		const html = await foldkitPageHtml(view, steps(state.sql, state.messages), contextAt(state.sql))
		await expect(html).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
