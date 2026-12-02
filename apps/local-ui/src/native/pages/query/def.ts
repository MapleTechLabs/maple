// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Local query console's Model, messages and reads (`LocalQueryPage.ts` draws it): read-only
 * SQL over the local chDB tables, the SQL kept in the hash, a sidebar of tables and examples.
 */
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { executeLocalQuery } from "@maple/query-engine/local"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Clock, Duration, Effect, Option, Schema } from "effect"
import { HttpClient } from "effect/http"
import { cachedAs, readCached, recordCached } from "../../../data/cached"
import { localFailure } from "../../../data/local-query"
import { LocalQueryCache } from "../../../data/query-cache"
import { describeQueryError, parseTables, TABLES_SQL, toCsv, toJson } from "../../../lib/query-console"
import { withParams } from "../../../page/contract"
import { queryOf } from "../../../route"
import { NativePageProps } from "../../context"

export const LocalTable = Schema.Struct({ name: Schema.String, totalRows: Schema.NullOr(Schema.Number) })
export type LocalTable = typeof LocalTable.Type

/** One `/local/query` row as the server sent it. */
export const ResultRow = Schema.Record(Schema.String, Schema.Unknown)
export type ResultRow = typeof ResultRow.Type

export const RunTarget = Schema.Struct({ id: Schema.Number, sql: Schema.String })
export type RunTarget = typeof RunTarget.Type

export const LocalQueryModel = Schema.Struct({
	/** The submission on screen (running or answered); `null` before the first and after Cancel. */
	run: Schema.NullOr(RunTarget),
	/** A fresh id per submission, so Run again re-reads the same SQL. */
	nextRunId: Schema.Number,
	isFilterDrawerOpen: Schema.Boolean,
})
export type LocalQueryModel = typeof LocalQueryModel.Type

export const initialLocalQueryModel: LocalQueryModel = { run: null, nextRunId: 0, isFilterDrawerOpen: false }

export const DownloadFormat = Schema.Literals(["Csv", "Json"])
export type DownloadFormat = typeof DownloadFormat.Type

export const LocalQueryMessage = UiSchema.TaggedEnum({
	ChangedSql: { text: Schema.String },
	ClickedPickSql: { sql: Schema.String },
	ClickedRun: {},
	ClickedCancel: {},
	ClickedDownload: { format: DownloadFormat },
	ClickedOpenFilters: {},
	ClosedFilters: {},
})
export type LocalQueryMessage = typeof LocalQueryMessage.Type

/** A run the server refused, as the console shows it. */
export class QueryRunFailed extends Schema.TaggedError<QueryRunFailed>()(
	"@maple/local/query/QueryRunFailed",
	{ message: Schema.String, title: Schema.String, detail: Schema.String },
) {}

export const QueryRunResult = Schema.Struct({ rows: Schema.Array(ResultRow), elapsedMs: Schema.Number })
export type QueryRunResult = typeof QueryRunResult.Type

const TABLES_KEY = ["local", "query-console", "tables"]

/** The sidebar's `system.tables` read (no retry), answered by a fresh cached list first. */
export class ReadQueryTables extends Query.Service<ReadQueryTables>()("local/ReadQueryTables", {
	args: { apiBase: Schema.String },
	success: Schema.Array(LocalTable),
	error: LoadFailure,
	staleTime: Duration.infinity,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const http = yield* HttpClient.HttpClient
			const cache = yield* LocalQueryCache
			return ({ apiBase }: { readonly apiBase: string }) =>
				Effect.gen(function* () {
					const cached = yield* readCached(TABLES_KEY, cachedAs(Schema.Array(LocalTable)))
					if (Option.isSome(cached) && cached.value.isFresh) return cached.value.data
					const rows = yield* executeLocalQuery(TABLES_SQL, apiBase)
					const tables = parseTables(rows)
					const fetchedAtMs = yield* Clock.currentTimeMillis
					yield* recordCached(TABLES_KEY, tables, fetchedAtMs)
					return tables
				}).pipe(
					Effect.mapError((error) => localFailure({ message: describeQueryError(error).detail })),
					Effect.provideService(HttpClient.HttpClient, http),
					Effect.provideService(LocalQueryCache, cache),
				)
		}),
	)
}

/** One submission, timed around the request; Cancel drops its args, which stops it. */
export class RunLocalQuery extends Query.Service<RunLocalQuery>()("local/RunLocalQuery", {
	args: { id: Schema.Number, sql: Schema.String, apiBase: Schema.String },
	success: QueryRunResult,
	error: QueryRunFailed,
	staleTime: Duration.infinity,
	// A submission is never served to a later mount.
	idleTimeToLive: Duration.zero,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			(http) =>
				({ sql, apiBase }: { readonly sql: string; readonly apiBase: string }) =>
					executeLocalQuery(sql, apiBase).pipe(
						Effect.timed,
						Effect.mapBoth({
							onSuccess: ([elapsed, rows]) => ({ rows, elapsedMs: Duration.toMillis(elapsed) }),
							onFailure: (error) => {
								const { title, detail } = describeQueryError(error)
								return new QueryRunFailed({ message: detail, title, detail })
							},
						}),
						Effect.provideService(HttpClient.HttpClient, http),
					),
		),
	)
}

/** `navigator.platform` reads Mac: the shortcut hint shows ⌘, else Ctrl. */
export class ReadIsMac extends Query.Service<ReadIsMac>()("local/ReadIsMac", {
	success: Schema.Boolean,
	staleTime: Duration.infinity,
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(() =>
			Effect.sync(() => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)),
		),
	)
}

/** Save the rows as a file; the object URL is released right after. */
export const DownloadRows = Command.make(
	"local/DownloadQueryRows",
	{ args: { format: DownloadFormat, rows: Schema.Array(ResultRow) } },
	({ format, rows }) =>
		Effect.sync(() => {
			const [filename, text, type] =
				format === "Csv"
					? ["maple-query.csv", toCsv(rows), "text/csv"]
					: ["maple-query.json", toJson(rows), "application/json"]
			const url = URL.createObjectURL(new Blob([text], { type }))
			const anchor = document.createElement("a")
			anchor.href = url
			anchor.download = filename
			anchor.click()
			URL.revokeObjectURL(url)
			return Component.noop
		}),
)

/** The console's SQL, straight from the hash. */
export const sqlOf = (props: NativePageProps): string => queryOf(props.context.location).get("sql") ?? ""

export const sqlHash = (props: NativePageProps, sql: string): string =>
	withParams(props.context.location, { sql })

export const LocalQueryDef = Html.component({
	name: "LocalQueryPage",
	props: NativePageProps,
	model: LocalQueryModel,
	message: LocalQueryMessage,
	queries: {
		isMac: { query: ReadIsMac, args: () => ({}) },
		tables: { query: ReadQueryTables, args: ({ props }) => ({ apiBase: props.context.env.apiBase }) },
		run: {
			query: RunLocalQuery,
			args: ({ props, model }) =>
				model.run === null ? undefined : { ...model.run, apiBase: props.context.env.apiBase },
		},
	},
})

export const localQueryDataLayers = [ReadIsMac.layer, ReadQueryTables.layer, RunLocalQuery.layer] as const
