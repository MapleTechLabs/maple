// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local query console on fixture data, for its tests: no server, no root. */
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer } from "effect"
import type { NativePageProps } from "../../context"
import { Inbox, Navigate, Outbox } from "../../outbox"
import { testContext } from "../../testing/context"
import {
	type LocalTable,
	QueryRunFailed,
	type QueryRunResult,
	ReadIsMac,
	ReadQueryTables,
	type ResultRow,
	RunLocalQuery,
} from "./def"

export const FIXTURE_SQL = "SELECT ServiceName, count() AS n FROM traces GROUP BY ServiceName"

export const FIXTURE_TABLES: ReadonlyArray<LocalTable> = [
	{ name: "logs", totalRows: 1204 },
	{ name: "metrics_sum", totalRows: null },
	{ name: "traces", totalRows: 48_211 },
]

export const FIXTURE_ROWS: ReadonlyArray<ResultRow> = [
	{ ServiceName: "checkout", n: 1200, note: null },
	{
		ServiceName: "api",
		n: 34,
		note: "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
	},
]

export const queryProps = (sql: string): NativePageProps => ({
	context: testContext("/query", sql === "" ? "" : `sql=${encodeURIComponent(sql)}`),
})

/** An answer: a value, a failure, or never (still loading). */
export type Answer<A, E> = Readonly<{ value: A }> | Readonly<{ fail: E }> | "never"

const answer = <A, E>(given: Answer<A, E>): Effect.Effect<A, E> =>
	given === "never"
		? Effect.never
		: "value" in given
			? Effect.succeed(given.value)
			: Effect.fail(given.fail)

export type QueryFixtureAnswers = Readonly<{
	isMac?: boolean
	tables?: Answer<ReadonlyArray<LocalTable>, ReturnType<typeof toLoadFailure>>
	run?: Answer<QueryRunResult, QueryRunFailed>
}>

/** Every read the console makes, answered from `answers`; requests dropped. */
export const localQueryFixtureLayer = (answers: QueryFixtureAnswers = {}) =>
	Layer.mergeAll(
		ReadIsMac.toLayer(Effect.succeed(() => Effect.succeed(answers.isMac ?? false))),
		ReadQueryTables.toLayer(Effect.succeed(() => answer(answers.tables ?? { value: FIXTURE_TABLES }))),
		RunLocalQuery.toLayer(Effect.succeed(() => answer(answers.run ?? "never"))),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
		Inbox.empty,
	)

export const runFailed = (title: string, detail: string) =>
	new QueryRunFailed({ message: detail, title, detail })
