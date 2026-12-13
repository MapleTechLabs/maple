// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local query console on fixture data, for its tests: no server, no root. */
import type { NativePageProps } from "../../context"
import { testContext } from "../../testing/context"
import { type LocalTable, QueryRunFailed } from "./def"

export const FIXTURE_TABLES: ReadonlyArray<LocalTable> = [
	{ name: "logs", totalRows: 1204 },
	{ name: "metrics_sum", totalRows: null },
	{ name: "traces", totalRows: 48_211 },
]

export const queryProps = (sql: string): NativePageProps => ({
	context: testContext("/query", sql === "" ? "" : `sql=${encodeURIComponent(sql)}`),
})

export const runFailed = (title: string, detail: string) =>
	new QueryRunFailed({ message: detail, title, detail })
