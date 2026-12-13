import { Array as Arr, Effect, Layer, Option, String as Str } from "effect"
import { WarehouseDriverError, WarehouseResponseLimitError } from "@maple/query-engine/execution"
import { WarehouseSqlClientFactory } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { makeLargeTraceSpans, makeTraceLogs } from "./fixtures"
import { FIXTURES } from "./utils"

export type FixtureRule = {
	/** Match against the compiled SQL the WarehouseQueryService would execute. */
	readonly match: (sql: string) => boolean
} & (
	| {
			/** Fixed rows, or rows computed from the SQL (to honor a service filter, say). */
			readonly rows: ReadonlyArray<unknown> | ((sql: string) => ReadonlyArray<unknown>)
	  }
	| {
			/** Fail the statement as ClickHouse would, with this message and error type. */
			readonly failure: { readonly message: string; readonly type: string }
	  }
)

/** The per-span events and sampling read beside `inspect_trace`'s tree (`traceSpanSignalsQuery`). */
export const readsTraceSignals = (sql: string): boolean => Str.includes(" AS exceptionCount")(sql)

/** A read of known traces' spans: `traces` seeked through the `trace_index` subquery. */
export const readsTraceSpans = (sql: string): boolean =>
	/\bFROM traces\b/.test(sql) && Str.includes("FROM trace_index")(sql) && !readsTraceSignals(sql)

/** The one-span point read (`spanDetailQuery`): it seeks `trace_index` too, with a wider row. */
export const readsSpanDetail = (sql: string): boolean => Str.includes(" AS linksTraceId")(sql)

/** Default fixtures for the large-trace `inspect_trace` scenario, routed by table and trace id. */
export const defaultTraceFixtures = (): FixtureRule[] => [
	// No span of the fixture traces recorded events or was sampled.
	{ match: readsTraceSignals, rows: [] },
	// The fixture trace has no detail rows, so a point read of one of its spans finds nothing.
	{ match: (sql) => readsSpanDetail(sql) && Str.includes(FIXTURES.traceId)(sql), rows: [] },
	{
		match: (sql) => readsTraceSpans(sql) && Str.includes(FIXTURES.traceId)(sql),
		rows: makeLargeTraceSpans(),
	},
	// Only the fixture trace's logs: a bare `FROM logs` also matches log search and analytics.
	{
		match: (sql) => /\bfrom\s+logs\b/i.test(sql) && Str.includes(FIXTURES.traceId)(sql),
		rows: makeTraceLogs(),
	},
]

let fakeClient: ReturnType<typeof WarehouseSqlClientFactory.defaultValue> | undefined

/** The eval runtime's warehouse driver: the installed fake, else the real one. Read on every route. */
export const fakeableWarehouseLayer = Layer.succeed(WarehouseSqlClientFactory, (config) =>
	(fakeClient ?? WarehouseSqlClientFactory.defaultValue())(config),
)

/**
 * Replace the warehouse SQL client with a fake that answers from fixtures. The
 * REAL WarehouseQueryService still runs (OrgId enforcement, CH-DSL compile,
 * row parsing); only the wire call is faked. Unmatched SQL
 * throws loudly so missing fixtures never look like an empty result.
 *
 * The client is built once with the layer and cannot be re-installed for a
 * single case, but `rules` is consulted on every call: a test that holds the
 * array can change what one case answers with by changing its contents.
 */
export const installFakeWarehouse = (
	rules: FixtureRule[] = defaultTraceFixtures(),
	/** SQL the warehouse aborts on rather than answering with rows. The client is
	 *  cached for the runtime's lifetime, so a test switches the failure from
	 *  inside this hook rather than by re-installing. */
	failWhen?: (sql: string) => boolean,
	/** What unmatched SQL gets: a loud failure (default), or no rows, for suites that only need tools to run. */
	unmatched: "fail" | "empty" = "fail",
): void => {
	fakeClient = () =>
		Effect.succeed({
			sql: (statement) =>
				Effect.suspend(
					(): Effect.Effect<
						{ data: ReadonlyArray<Record<string, unknown>> },
						WarehouseDriverError | WarehouseResponseLimitError
					> => {
						const sql = statement.text
						if (failWhen?.(sql) === true) {
							return Effect.fail(
								new WarehouseResponseLimitError({
									kind: "bytes",
									message: "response exceeded the byte limit",
								}),
							)
						}
						const found = Arr.findFirst(rules, (r) => r.match(sql))
						if (Option.isNone(found) && unmatched === "empty") return Effect.succeed({ data: [] })
						if (Option.isNone(found)) {
							return Effect.fail(
								new WarehouseDriverError({
									reason: "unknown",
									message: `[eval fake warehouse] no fixture matched SQL:\n${Str.slice(0, 600)(sql)}`,
								}),
							)
						}
						const rule = found.value
						if ("failure" in rule) {
							return Effect.fail(
								new WarehouseDriverError({
									reason: "server",
									status: 400,
									message: rule.failure.message,
									type: rule.failure.type,
								}),
							)
						}
						const rows = typeof rule.rows === "function" ? rule.rows(sql) : rule.rows
						return Effect.succeed({ data: rows as ReadonlyArray<Record<string, unknown>> })
					},
				),
			insert: () => Effect.void,
		})
}

/** Replace the warehouse SQL client with one that answers from a real engine (the chDB world). */
export const installWarehouseClient = (client: NonNullable<typeof fakeClient>): void => {
	fakeClient = client
}

export const restoreWarehouse = (): void => {
	fakeClient = undefined
}
